"""
Listening together (see together.py for how rooms work):

  POST   /v1/together                       my room, a new one if I have none
  GET    /v1/together                       {room, invites, now}
  GET    /v1/together/{code}                whose it is, before joining
  POST   /v1/together/{code}/invite         {userId}   the host, friends only
  POST   /v1/together/{code}/join
  POST   /v1/together/{code}/leave          the host leaving ends it
  PUT    /v1/together/{code}/state          {trackId, positionMs, playing, at}   the host
  PUT    /v1/together/{code}/suggest        {trackId}   a guest asks for a song
  GET    /v1/together/{code}/events         SSE: room, state, suggest, end

`at` and `now` are milliseconds of the server's clock: when a state was true, and when the answer was sent.
"""
from __future__ import annotations

import asyncio
import json
import time
from typing import Optional

import database as nova_db
from fastapi import APIRouter, Depends, HTTPException, Path, Request, Response
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from . import lifecycle, social, together, uploads
from .auth import get_account_by_id, require_user
from .db import connect
from .mapping import tracks_to_wire
from .ratelimit import _check
from .registration import require_trusted
from .routes_connect import _authenticate_sse, _sse_token, push_to_user
from .routes_social import _http, _run
from .tokens import decode_access_token, is_family_revoked

router = APIRouter(prefix="/together", tags=["together"])

# How often an open stream makes sure that its account may still have it (also how often it gives signs of life).
CHECK_S = 15
Code = Path(min_length=8, max_length=64)


class InviteBody(BaseModel):
    userId: str = Field(min_length=1, max_length=64)


class StateBody(BaseModel):
    trackId: Optional[str] = Field(default=None, min_length=1, max_length=128)
    positionMs: int = Field(default=0, ge=0, le=86_400_000)
    playing: bool = False
    at: Optional[int] = None
    # The Connect session of the device that plays: it goes on telling the group while its app sleeps.
    session: Optional[str] = Field(default=None, max_length=64)


class SuggestBody(BaseModel):
    trackId: str = Field(min_length=1, max_length=128)


def _limit(what: str, user_id: str, times: int, seconds: int) -> None:
    wait = _check((what, user_id), times, seconds)
    if wait:
        raise HTTPException(429, detail={"message": "Too many requests.", "code": "rate_limited"}, headers={"Retry-After": str(wait)})


def _call(fn, *args):
    try:
        return fn(*args)
    except social.SocialError as e:
        raise _http(e) from None


def _song(track_id: str, account: dict) -> tuple[Optional[dict], list[str]]:
    """The song and who likes it. None for one streamed from YouTube: the apps find it by its id."""
    if track_id.startswith("yt:"):
        return None, []
    row = nova_db.get_track(track_id)
    if not row:
        raise social.SocialError(404, "track_not_found", "Track not found.")
    if uploads.is_closed(track_id):
        raise social.SocialError(409, "private_upload", uploads.message("private_upload", account))
    with connect() as conn:
        likers = [r[0] for r in conn.execute("SELECT user_id FROM v1_likes WHERE track_id=?", (track_id,))]
    return tracks_to_wire([row])[0], likers


def _person(user_id: str) -> dict:
    person = social._people([user_id]).get(user_id)
    if person is None:
        raise social.SocialError(404, "not_found", "There is nobody here.")
    return person


def _blocked(a: str, b: str) -> bool:
    with connect() as conn:
        return social._blocked_between(conn, a, b)


async def _welcome(code: str, user_id: str) -> together.Room:
    """The room, unless it is of somebody blocked by either: then it does not exist."""
    room = _call(together.get, code)
    if room.host != user_id and await asyncio.to_thread(_blocked, room.host, user_id):
        raise _http(together._gone())
    return room


# ── Rooms ────────────────────────────────────────────────────────────────────

@router.post("", status_code=201)
async def create(account: dict = Depends(require_trusted)):
    _limit("together-create", account["id"], 60, 3600)
    return together.to_wire(together.create(await _run(_person, account["id"])), account["id"])


@router.get("")
async def mine(account: dict = Depends(require_user)):
    room = together.room_of(account["id"])
    friends = {r.host for r in together.inviting(account["id"])}
    if friends:
        friends &= set(await asyncio.to_thread(social.friend_ids, account["id"]))
    return {
        "room": together.to_wire(room, account["id"]) if room else None,
        "invites": [together.card(r) for r in together.inviting(account["id"]) if r.host in friends],
        "now": together.now_ms(),
    }


@router.get("/{code}")
async def see(code: str = Code, account: dict = Depends(require_user)):
    _limit("together-join", account["id"], 60, 600)
    return together.card(await _welcome(code, account["id"]))


@router.post("/{code}/invite", status_code=204)
async def invite(body: InviteBody, code: str = Code, account: dict = Depends(require_user)):
    _call(together.hosted, code, account["id"])
    _limit("together-invite", account["id"], 60, 3600)
    if not await asyncio.to_thread(social.are_friends, account["id"], body.userId):
        raise _http(social.SocialError(404, "not_found", "There is nobody here."))
    _call(together.hosted, code, account["id"]).invited.add(body.userId)
    await push_to_user(body.userId, {"type": "social", "what": "together"})
    return Response(status_code=204)


@router.post("/{code}/join")
async def join(code: str = Code, account: dict = Depends(require_user)):
    _limit("together-join", account["id"], 60, 600)
    await _welcome(code, account["id"])
    person = await _run(_person, account["id"])
    return together.to_wire(_call(together.join, code, person), account["id"])


@router.post("/{code}/leave", status_code=204)
async def leave(code: str = Code, account: dict = Depends(require_user)):
    together.leave(_call(together.with_me, code, account["id"]), account["id"])
    return Response(status_code=204)


# ── What plays ───────────────────────────────────────────────────────────────

async def _play(room: together.Room, track_id: Optional[str], position_ms: int, playing: bool, at: Optional[int] = None) -> None:
    known = room.state
    if known and known["trackId"] == track_id:
        track, likers = known["track"], room.likers
    else:
        try:
            track, likers = await _run(_song, track_id, get_account_by_id(room.host)) if track_id else (None, [])
        except HTTPException as error:
            if error.status_code == 409:    # only the host can hear it: the others are not left with the one before
                together.set_state(room, None, None, [], 0, False)
            raise
    together.set_state(room, track_id, track, likers, position_ms, playing, at)


@router.put("/{code}/state", status_code=204)
async def set_state(body: StateBody, code: str = Code, account: dict = Depends(require_user)):
    room = _call(together.hosted, code, account["id"])
    _limit("together-state", account["id"], 240, 60)
    together.told_by_app(room, body.session)
    await _play(room, body.trackId, body.positionMs, body.playing, body.at)
    return Response(status_code=204)


async def device_state(user_id: str, session_id: str, state: dict) -> None:
    """Called with every report to Connect (see `together.from_device`)."""
    news = together.from_device(user_id, session_id, state)
    if news is None:
        return
    try:
        await _play(*news)
    except HTTPException:
        pass      # a song that is gone, or of its own: the report to Connect is good all the same


@router.put("/{code}/suggest", status_code=204)
async def suggest(body: SuggestBody, code: str = Code, account: dict = Depends(require_user)):
    _call(together.with_me, code, account["id"])
    _limit("together-suggest", account["id"], 30, 600)
    track, _ = await _run(_song, body.trackId, account)
    together.suggest(_call(together.with_me, code, account["id"]), account["id"], body.trackId, track)
    return Response(status_code=204)


# ── Events ───────────────────────────────────────────────────────────────────

def _may_stay(user_id: str, family: Optional[str], host: str) -> bool:
    account = get_account_by_id(user_id)
    return bool(account) and not account.get("disabled") and not (family and is_family_revoked(family)) and not _blocked(user_id, host)


@router.get("/{code}/events")
async def events(request: Request, code: str = Code, access_token: Optional[str] = None):
    account = await _authenticate_sse(request, access_token)
    user_id = account["id"]
    family = (decode_access_token(_sse_token(request, access_token)) or {}).get("fid")
    room = _call(together.with_me, code, user_id)

    async def event_stream():
        if user_id not in room.people:
            return
        queue = together.open_stream(room, user_id)
        checked = time.monotonic()
        try:
            yield ": connected\n\n"
            while not lifecycle.is_stopping():
                if await request.is_disconnected():
                    break
                try:
                    event = await asyncio.wait_for(queue.get(), timeout=CHECK_S)
                    if event is None:
                        break
                    yield f"data: {json.dumps({**event, 'now': together.now_ms()})}\n\n"
                except asyncio.TimeoutError:
                    yield ": ping\n\n"
                if time.monotonic() - checked >= CHECK_S:
                    checked = time.monotonic()
                    if not await asyncio.to_thread(_may_stay, user_id, family, room.host):
                        together.leave(room, user_id)
                        break
        finally:
            together.close_stream(room, user_id, queue)

    return StreamingResponse(
        event_stream(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no", "Connection": "keep-alive"},
    )
