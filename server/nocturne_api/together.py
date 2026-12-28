"""
Listening together: the rooms where several people hear what one of them (the host) plays.

They live in memory, in the only process of the server, and are only touched from its event loop: every
function here is synchronous, and whoever needs the database asks for it before calling. Nothing of a room
outlives a restart; the apps then hear that it ended.
"""
from __future__ import annotations

import asyncio
import secrets
import time
from collections import deque
from dataclasses import dataclass, field
from typing import Iterable, Optional

from . import config, lifecycle
from .social import SocialError

# The host counts too.
MAX_PEOPLE = 20
# Somebody whose stream ended less than this ago is expected back (as in Connect).
GRACE_S = 10
# How long somebody who has just joined may take to open the stream.
OPENING_S = 30
# A room whose host has no stream and has said nothing for this long is over.
IDLE_S = 300
# Suggestions kept for a host who is about to come back.
WAITING_MAX = 20
QUEUE_MAX = 64
# A report of the host's phone (see `from_device`) is only news this long after the app's own.
DEVICE_AFTER_S = 3
DEVICE_DRIFT_MS = 1500
ACTIVE = {"playing", "buffering", "loading"}


def now_ms() -> int:
    return int(time.time() * 1000)


@dataclass(eq=False)
class Member:
    person: dict
    queue: Optional[asyncio.Queue] = None
    # Changes each time the person comes or goes: a timer set for an earlier absence does nothing.
    absence: object = None


@dataclass(eq=False)
class Room:
    code: str
    host: str
    people: dict[str, Member]
    invited: set[str] = field(default_factory=set)
    state: Optional[dict] = None
    # Who likes the song that is on: the heart is each one's own.
    likers: set[str] = field(default_factory=set)
    # The Connect session of the device that plays.
    device: Optional[str] = None
    # When the host was last heard of, and when the app itself last told what plays (monotonic).
    heard_at: float = field(default_factory=time.monotonic)
    told_at: float = 0.0
    waiting: deque = field(default_factory=lambda: deque(maxlen=WAITING_MAX))


_rooms: dict[str, Room] = {}


def _gone() -> SocialError:
    return SocialError(404, "together_ended", "This group is no longer open.")


# ── Finding rooms ────────────────────────────────────────────────────────────

def _sweep() -> None:
    since = time.monotonic() - IDLE_S
    for room in list(_rooms.values()):
        if room.people[room.host].queue is None and room.heard_at < since:
            _end(room, "idle")


def get(code: str) -> Room:
    _sweep()
    room = _rooms.get(code)
    if room is None:
        raise _gone()
    return room


def with_me(code: str, user_id: str) -> Room:
    """The room, for somebody who is in it: to anybody else it does not exist."""
    room = get(code)
    if user_id not in room.people:
        raise _gone()
    return room


def hosted(code: str, user_id: str) -> Room:
    room = with_me(code, user_id)
    if room.host != user_id:
        raise SocialError(403, "forbidden", "Only the host can do this.")
    return room


def room_of(user_id: str) -> Optional[Room]:
    _sweep()
    return next((r for r in _rooms.values() if user_id in r.people), None)


def inviting(user_id: str) -> list[Room]:
    _sweep()
    return [r for r in _rooms.values() if user_id in r.invited and user_id not in r.people]


# ── What the apps see ────────────────────────────────────────────────────────

def _state_for(room: Room, user_id: str) -> Optional[dict]:
    state = room.state
    if state is None or state["track"] is None:
        return state
    return {**state, "track": {**state["track"], "liked": user_id in room.likers}}


def to_wire(room: Room, user_id: str) -> dict:
    return {
        "code": room.code,
        "host": room.people[room.host].person,
        "people": [m.person for m in room.people.values()],
        "state": _state_for(room, user_id),
        "me": "host" if user_id == room.host else "guest",
        "url": f"{config.PUBLIC_URL}/app/?juntos={room.code}",
        "now": now_ms(),
    }


def card(room: Room) -> dict:
    """What is told of a room to somebody who is not in it."""
    return {"code": room.code, "host": room.people[room.host].person, "listeners": len(room.people)}


# ── Telling them ─────────────────────────────────────────────────────────────

def _put(member: Member, event: Optional[dict]) -> None:
    """None closes the stream. So does falling too far behind: coming back brings everything up to date."""
    queue = member.queue
    if queue is None:
        return
    if queue.full():
        while not queue.empty():
            queue.get_nowait()
        event = None
    queue.put_nowait(event)


def _tell_room(room: Room) -> None:
    for user_id, member in room.people.items():
        _put(member, {"type": "room", "room": to_wire(room, user_id)})


def _tell_state(room: Room) -> None:
    for user_id, member in room.people.items():
        if user_id != room.host:
            _put(member, {"type": "state", "state": _state_for(room, user_id)})


def _dismiss(member: Member, reason: str) -> None:
    _put(member, {"type": "end", "reason": reason})
    _put(member, None)
    member.queue = None


def _wake_all() -> None:
    for room in _rooms.values():
        for member in room.people.values():
            _put(member, None)


lifecycle.on_stop(_wake_all)


# ── Coming and going ─────────────────────────────────────────────────────────

def _end(room: Room, reason: str) -> None:
    _rooms.pop(room.code, None)
    for member in room.people.values():
        _dismiss(member, reason)


def leave(room: Room, user_id: str, reason: str = "left") -> None:
    """The host leaving ends it for everybody."""
    if _rooms.get(room.code) is not room or user_id not in room.people:
        return
    if user_id == room.host:
        _end(room, "host")
        return
    _dismiss(room.people.pop(user_id), reason)
    _tell_room(room)


def _expect(room: Room, user_id: str, seconds: float) -> None:
    """A guest without a stream drops out after `seconds`."""
    member = room.people[user_id]
    member.absence = absence = object()

    def check() -> None:
        if member.queue is None and member.absence is absence and room.people.get(user_id) is member:
            leave(room, user_id)

    asyncio.get_running_loop().call_later(seconds, check)


def _leave_other(user_id: str, code: Optional[str] = None) -> None:
    other = room_of(user_id)
    if other is not None and other.code != code:
        leave(other, user_id, "moved")


def create(person: dict) -> Room:
    """One room per person: asking again gives the one they have."""
    _sweep()
    room = next((r for r in _rooms.values() if r.host == person["id"]), None)
    if room is None:
        _leave_other(person["id"])
        room = Room(code=secrets.token_urlsafe(16), host=person["id"], people={person["id"]: Member(person)})
        _rooms[room.code] = room
    room.heard_at = time.monotonic()
    return room


def join(code: str, person: dict) -> Room:
    room = get(code)
    if person["id"] in room.people:
        return room
    if len(room.people) >= MAX_PEOPLE:
        raise SocialError(409, "together_full", "This group is full.")
    _leave_other(person["id"], code)
    room.people[person["id"]] = Member(person)
    _expect(room, person["id"], OPENING_S)
    _tell_room(room)
    return room


def open_stream(room: Room, user_id: str) -> asyncio.Queue:
    """One device per person: the last one to open it takes the place of the one before."""
    member = room.people[user_id]
    if member.queue is not None:
        _dismiss(member, "moved")
    queue = member.queue = asyncio.Queue(maxsize=QUEUE_MAX)
    member.absence = None
    queue.put_nowait({"type": "room", "room": to_wire(room, user_id)})
    if user_id == room.host:
        while room.waiting:
            queue.put_nowait(room.waiting.popleft())
    return queue


def close_stream(room: Room, user_id: str, queue: asyncio.Queue) -> None:
    member = room.people.get(user_id)
    if member is None or member.queue is not queue:
        return
    member.queue = None
    if user_id == room.host:
        room.heard_at = time.monotonic()
    elif not lifecycle.is_stopping():
        _expect(room, user_id, GRACE_S)


# ── What plays ───────────────────────────────────────────────────────────────

def _true_since(at: Optional[int]) -> int:
    """The host's idea of the server's clock, unless it makes no sense."""
    now = now_ms()
    return at if at is not None and now - 10_000 <= at <= now else now


def _expected_ms(state: dict, at: int) -> int:
    return state["positionMs"] + (max(0, at - state["at"]) if state["playing"] else 0)


def set_state(room: Room, track_id: Optional[str], track: Optional[dict], likers: Iterable[str], position_ms: int,
              playing: bool, at: Optional[int] = None) -> None:
    room.heard_at = time.monotonic()
    room.likers = set(likers)
    room.state = {"trackId": track_id, "track": track, "positionMs": position_ms, "playing": playing,
                  "at": _true_since(at)} if track_id else None
    _tell_state(room)


def withdraw(track_id: str) -> None:
    """The song is nobody's to share any more: no room goes on with it, nor has it waiting."""
    for room in _rooms.values():
        room.waiting = deque((e for e in room.waiting if e["trackId"] != track_id), maxlen=WAITING_MAX)
        if room.state and room.state["trackId"] == track_id:
            room.likers, room.state = set(), None
            _tell_state(room)


def told_by_app(room: Room, device: Optional[str]) -> None:
    room.told_at = time.monotonic()
    room.device = device


def from_device(user_id: str, session_id: str, state: dict) -> Optional[tuple[Room, str, int, bool]]:
    """
    A phone with the screen off: Android freezes the app, but the player goes on and still tells Connect what it
    plays. Returns what that changes in the room, None when nothing.
    """
    room = next((r for r in _rooms.values() if r.host == user_id and r.device == session_id), None)
    if room is None:
        return None
    track = state.get("track")
    track_id = track.get("id") if isinstance(track, dict) else None
    seconds = state.get("position")
    if not isinstance(track_id, str) or not track_id or len(track_id) > 128 or type(seconds) not in (int, float) or not 0 <= seconds < 86_400:
        return None
    room.heard_at = time.monotonic()
    if room.heard_at - room.told_at < DEVICE_AFTER_S:
        return None
    position, playing, known = int(seconds * 1000), state.get("status") in ACTIVE, room.state
    if known and known["trackId"] == track_id and known["playing"] == playing \
            and abs(_expected_ms(known, now_ms()) - position) < DEVICE_DRIFT_MS:
        return None
    return room, track_id, position, playing


def suggest(room: Room, user_id: str, track_id: str, track: Optional[dict]) -> None:
    event = {"type": "suggest", "trackId": track_id, "track": track, "person": room.people[user_id].person}
    host = room.people[room.host]
    if host.queue is None:
        room.waiting.append(event)
    else:
        _put(host, event)
