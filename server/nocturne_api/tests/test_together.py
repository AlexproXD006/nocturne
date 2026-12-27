"""Listening together: rooms, who gets in, what each one hears, and how they end."""
from __future__ import annotations

import asyncio
import json
import time

import pytest

from nocturne_api import lifecycle, routes_together as routes, together
from nocturne_api.auth import create_account
from nocturne_api.db import connect

from .test_social import PASSWORD, befriend, people  # noqa: F401  (fixture)


@pytest.fixture(autouse=True)
def no_rooms():
    together._rooms.clear()
    yield
    together._rooms.clear()


class _Request:
    cookies: dict = {}

    def __init__(self, person):
        self.headers = person.headers

    async def is_disconnected(self):
        return False


class Stream:
    """What an app receives."""

    def __init__(self, body):
        self.body = body

    async def next(self):
        while True:
            chunk = await asyncio.wait_for(anext(self.body), 2)
            if chunk.startswith("data: "):
                return json.loads(chunk[6:])

    async def until(self, kind):
        while (event := await self.next())["type"] != kind:
            pass
        return event

    async def ended(self):
        with pytest.raises(StopAsyncIteration):
            while True:
                await self.next()

    async def close(self):
        await self.body.aclose()


async def listen(person, code):
    stream = Stream((await routes.events(_Request(person), code, None)).body_iterator)
    assert (await stream.next())["type"] == "room"
    return stream


async def play(host, code, track="track001", position=1000, playing=True, **kw):
    await host("PUT", f"/together/{code}/state", 204, json={"trackId": track, "positionMs": position, "playing": playing, **kw})


def names(room):
    return [p["name"] for p in room["people"]]


# ── Rooms ────────────────────────────────────────────────────────────────────

async def test_one_room_per_host(people):
    ana, bruno, _ = people
    room = await ana("POST", "/together", 201)
    assert room["me"] == "host" and room["state"] is None and names(room) == ["Ana"]
    assert room["url"].endswith(f"/app/?juntos={room['code']}") and len(room["code"]) >= 20
    assert abs(room["now"] - time.time() * 1000) < 5000
    assert (await ana("POST", "/together", 201))["code"] == room["code"]
    assert (await ana("GET", "/together"))["room"]["code"] == room["code"]
    assert (await bruno("GET", "/together"))["room"] is None


async def test_friends_are_invited_and_nobody_else(people):
    ana, bruno, carla = people
    await befriend(ana, bruno)
    code = (await ana("POST", "/together", 201))["code"]
    await ana("POST", f"/together/{code}/invite", 204, json={"userId": bruno.id})
    await ana("POST", f"/together/{code}/invite", 404, json={"userId": carla.id})
    invites = (await bruno("GET", "/together"))["invites"]
    assert [(i["code"], i["host"]["name"], i["listeners"]) for i in invites] == [(code, "Ana", 1)]
    assert (await carla("GET", "/together"))["invites"] == []

    room = await bruno("POST", f"/together/{code}/join")
    assert room["me"] == "guest" and names(room) == ["Ana", "Bruno"]
    assert (await bruno("GET", "/together"))["invites"] == []
    # Only the host invites, and says what plays.
    await bruno("POST", f"/together/{code}/invite", 403, json={"userId": ana.id})
    await bruno("PUT", f"/together/{code}/state", 403, json={"trackId": "track001"})

    # The invitation goes away with the friendship.
    await bruno("POST", f"/together/{code}/leave", 204)
    await bruno("DELETE", f"/friends/{ana.id}", 204)
    assert (await bruno("GET", "/together"))["invites"] == []


async def test_whoever_has_the_code_joins_unless_blocked(people):
    ana, bruno, carla = people
    code = (await ana("POST", "/together", 201))["code"]
    seen = await carla("GET", f"/together/{code}")
    assert (seen["host"]["name"], seen["listeners"]) == ("Ana", 1)
    joined = await carla("POST", f"/together/{code}/join")
    assert "carla@example.com" not in json.dumps(joined)
    await carla("POST", f"/together/{code}/leave", 204)

    await ana("PUT", f"/friends/{bruno.id}/block", 204)
    for method, path in (("GET", ""), ("POST", "/join"), ("POST", "/leave")):
        await bruno(method, f"/together/{code}{path}", 404)
    await ana("DELETE", f"/friends/{bruno.id}/block", 204)
    await bruno("PUT", f"/friends/{ana.id}/block", 204)
    await bruno("POST", f"/together/{code}/join", 404)
    await bruno("POST", "/together/not-a-real-code/join", 404)


async def test_from_outside_a_room_does_not_exist(people):
    ana, bruno, _ = people
    code = (await ana("POST", "/together", 201))["code"]
    await bruno("PUT", f"/together/{code}/suggest", 404, json={"trackId": "track001"})
    await bruno("PUT", f"/together/{code}/state", 404, json={"trackId": "track001"})
    await bruno("GET", f"/together/{code}/events", 404)


async def test_a_full_room(people, monkeypatch):
    ana, bruno, carla = people
    monkeypatch.setattr(together, "MAX_PEOPLE", 2)
    code = (await ana("POST", "/together", 201))["code"]
    await bruno("POST", f"/together/{code}/join")
    await carla("POST", f"/together/{code}/join", 409)
    await bruno("POST", f"/together/{code}/join")


async def test_nobody_is_in_two_rooms(people):
    ana, bruno, carla = people
    one = (await ana("POST", "/together", 201))["code"]
    two = (await bruno("POST", "/together", 201))["code"]
    await carla("POST", f"/together/{one}/join")
    await carla("POST", f"/together/{two}/join")
    assert names((await ana("GET", "/together"))["room"]) == ["Ana"]
    # A host that joins another ends their own.
    await bruno("POST", f"/together/{one}/join")
    assert (await carla("GET", "/together"))["room"] is None


# ── What plays ───────────────────────────────────────────────────────────────

async def test_guests_hear_what_the_host_plays(people):
    ana, bruno, _ = people
    code = (await ana("POST", "/together", 201))["code"]
    with connect() as conn:
        conn.execute("INSERT OR IGNORE INTO v1_likes(user_id, track_id, liked_at) VALUES (?,?,?)", (bruno.id, "track001", "2026-01-01"))
    await bruno("POST", f"/together/{code}/join")
    guest = await listen(bruno, code)
    at = int(time.time() * 1000) - 400
    await play(ana, code, position=5000, at=at)
    event = await guest.until("state")
    state = event["state"]
    assert (state["trackId"], state["positionMs"], state["playing"], state["at"]) == ("track001", 5000, True, at)
    assert state["track"]["title"] == "Test Track" and state["track"]["liked"] is True
    assert event["now"] >= at
    # Whoever joins later gets it at once.
    assert (await ana("GET", "/together"))["room"]["state"]["track"]["liked"] is False

    # A clock that makes no sense is not believed.
    await play(ana, code, at=at + 3_600_000)
    assert abs((await guest.until("state"))["state"]["at"] - time.time() * 1000) < 2000
    # Nothing on.
    await play(ana, code, track=None)
    assert (await guest.until("state"))["state"] is None
    await ana("PUT", f"/together/{code}/state", 404, json={"trackId": "no-such-song"})
    await guest.close()


async def test_a_streamed_song_goes_by_its_id(people):
    ana, bruno, _ = people
    code = (await ana("POST", "/together", 201))["code"]
    await play(ana, code, track="yt:abcdefghijk")
    state = (await bruno("POST", f"/together/{code}/join"))["state"]
    assert state["trackId"] == "yt:abcdefghijk" and state["track"] is None


async def test_suggestions_reach_the_host_also_after_a_cut(people):
    ana, bruno, _ = people
    code = (await ana("POST", "/together", 201))["code"]
    await bruno("POST", f"/together/{code}/join")
    host = await listen(ana, code)
    await bruno("PUT", f"/together/{code}/suggest", 204, json={"trackId": "track002"})
    event = await host.until("suggest")
    assert event["track"]["title"] == "Another Track" and event["person"]["name"] == "Bruno"
    await bruno("PUT", f"/together/{code}/suggest", 404, json={"trackId": "no-such-song"})

    await host.close()
    await bruno("PUT", f"/together/{code}/suggest", 204, json={"trackId": "track001"})
    host = await listen(ana, code)
    assert (await host.until("suggest"))["trackId"] == "track001"
    await host.close()


async def test_a_phone_that_sleeps_goes_on_through_connect(people):
    ana, bruno, _ = people
    code = (await ana("POST", "/together", 201))["code"]
    await bruno("POST", f"/together/{code}/join")
    session = (await ana("POST", "/connect/sessions", 201, json={"name": "Phone", "platform": "android"}))["id"]
    await play(ana, code, session=session)

    async def report(**state):
        await ana("PUT", f"/connect/sessions/{session}/state", 204, json={"state": {"status": "playing", **state}})
        return (await bruno("GET", "/together"))["room"]["state"]

    # The app has just spoken: it knows better.
    assert (await report(track={"id": "track002"}, position=0))["trackId"] == "track001"
    together._rooms[code].told_at -= 60
    assert (await report(track={"id": "track001"}, position=1))["positionMs"] == 1000
    after = await report(track={"id": "track002"}, position=7)
    assert (after["trackId"], after["positionMs"], after["track"]["title"]) == ("track002", 7000, "Another Track")
    # What makes no sense changes nothing, nor breaks Connect.
    for wrong in ({"track": {"id": "gone"}, "position": 1}, {"track": "x"}, {"track": {"id": "track001"}, "position": "1"}):
        assert (await report(**wrong))["trackId"] == "track002"
    # Another device of the same person is not the one that plays.
    other = (await ana("POST", "/connect/sessions", 201, json={"name": "PC", "platform": "web"}))["id"]
    await ana("PUT", f"/connect/sessions/{other}/state", 204, json={"state": {"status": "playing", "track": {"id": "track001"}, "position": 3}})
    assert (await bruno("GET", "/together"))["room"]["state"]["trackId"] == "track002"


# ── How it ends ──────────────────────────────────────────────────────────────

async def test_the_host_leaving_ends_it(people):
    ana, bruno, _ = people
    code = (await ana("POST", "/together", 201))["code"]
    await bruno("POST", f"/together/{code}/join")
    guest = await listen(bruno, code)
    await ana("POST", f"/together/{code}/leave", 204)
    assert (await guest.until("end"))["reason"] == "host"
    await guest.ended()
    await bruno("POST", f"/together/{code}/join", 404)


async def test_a_guest_who_leaves_is_told_to_the_others(people):
    ana, bruno, _ = people
    code = (await ana("POST", "/together", 201))["code"]
    host = await listen(ana, code)
    await bruno("POST", f"/together/{code}/join")
    assert names((await host.until("room"))["room"]) == ["Ana", "Bruno"]
    await bruno("POST", f"/together/{code}/leave", 204)
    assert names((await host.until("room"))["room"]) == ["Ana"]
    await host.close()


async def test_guests_without_a_stream_drop_out_and_may_come_back_in_time(people, monkeypatch):
    ana, bruno, _ = people
    monkeypatch.setattr(together, "GRACE_S", 0.15)
    code = (await ana("POST", "/together", 201))["code"]
    await bruno("POST", f"/together/{code}/join")
    first = await listen(bruno, code)
    await first.close()
    again = await listen(bruno, code)
    await asyncio.sleep(0.25)
    assert bruno.id in together._rooms[code].people
    await again.close()
    await asyncio.sleep(0.25)
    assert bruno.id not in together._rooms[code].people


async def test_a_guest_who_never_listens_drops_out(people, monkeypatch):
    ana, bruno, _ = people
    monkeypatch.setattr(together, "OPENING_S", 0.05)
    code = (await ana("POST", "/together", 201))["code"]
    await bruno("POST", f"/together/{code}/join")
    await asyncio.sleep(0.15)
    assert names((await ana("GET", "/together"))["room"]) == ["Ana"]


async def test_a_silent_host_without_a_stream_ends_it(people):
    ana, bruno, _ = people
    code = (await ana("POST", "/together", 201))["code"]
    host = await listen(ana, code)
    together._rooms[code].heard_at -= together.IDLE_S + 1
    assert (await ana("GET", "/together"))["room"]          # quiet, but there
    await host.close()
    assert (await ana("GET", "/together"))["room"]          # just gone
    together._rooms[code].heard_at -= together.IDLE_S + 1
    await bruno("POST", f"/together/{code}/join", 404)
    assert not together._rooms


async def test_the_last_device_takes_the_place_of_the_other(people):
    ana, _, _ = people
    code = (await ana("POST", "/together", 201))["code"]
    first, second = await listen(ana, code), await listen(ana, code)
    assert (await first.until("end"))["reason"] == "moved"
    await first.ended()
    assert together._rooms[code].people[ana.id].queue is not None
    await second.close()


@pytest.mark.parametrize("what", ["disabled", "revoked", "deleted", "blocked"])
async def test_streams_end_with_the_right_to_them(people, monkeypatch, what):
    ana, _, _ = people
    monkeypatch.setattr(routes, "CHECK_S", 0.05)
    name = f"guest-{what}"
    uid = create_account(name, PASSWORD, role="user")
    token = (await ana.client.post("/auth/login", json={"username": name, "password": PASSWORD})).json()["accessToken"]
    guest = type(ana)(ana.client, uid, token)
    code = (await ana("POST", "/together", 201))["code"]
    await guest("POST", f"/together/{code}/join")
    stream = await listen(guest, code)
    with connect() as conn:
        if what == "disabled":
            conn.execute("UPDATE v1_accounts SET disabled=1 WHERE id=?", (uid,))
        elif what == "revoked":
            conn.execute("UPDATE v1_token_families SET revoked_at='2026-01-01' WHERE user_id=?", (uid,))
        elif what == "deleted":
            conn.execute("DELETE FROM v1_accounts WHERE id=?", (uid,))
    if what == "blocked":
        await ana("PUT", f"/friends/{uid}/block", 204)
    await stream.ended()
    assert list(together._rooms[code].people) == [ana.id]


async def test_streams_end_when_the_server_stops(people, monkeypatch):
    ana, _, _ = people
    code = (await ana("POST", "/together", 201))["code"]
    stream = await listen(ana, code)
    waiting = asyncio.create_task(stream.ended())
    await asyncio.sleep(0.02)
    assert together._wake_all in lifecycle._callbacks
    together._wake_all()
    await waiting


async def test_an_app_that_does_not_read_is_sent_back_to_the_start(people):
    ana, bruno, _ = people
    code = (await ana("POST", "/together", 201))["code"]
    await bruno("POST", f"/together/{code}/join")
    stream = await listen(bruno, code)
    for i in range(together.QUEUE_MAX + 1):
        await play(ana, code, position=i)
    await stream.ended()
    assert bruno.id in together._rooms[code].people
