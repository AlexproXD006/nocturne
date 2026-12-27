"""Friends and profiles: above all, who does NOT see what."""
from __future__ import annotations

import json
from datetime import datetime, timedelta, timezone

import pytest

from nocturne_api import social
from nocturne_api.auth import create_account
from nocturne_api.db import connect

PASSWORD = "a-long-password-1"
TABLES = ("v1_profiles", "v1_friendships", "v1_friend_asks", "v1_blocks", "v1_private_sessions", "v1_profile_playlists",
          "v1_playlist_follows", "v1_song_messages", "v1_plays", "v1_likes", "v1_connect_sessions")
PEOPLE = {"ana": "Ana", "bruno": "Bruno", "carla@example.com": ""}


class Person:
    def __init__(self, client, uid: str, token: str):
        self.client, self.id, self.headers = client, uid, {"Authorization": f"Bearer {token}"}

    async def __call__(self, method: str, path: str, status: int = 200, **kw):
        r = await self.client.request(method, path, headers=self.headers, **kw)
        assert r.status_code == status, (path, r.status_code, r.text)
        return r.json() if r.content else None

    async def names(self, what="friends"):
        return [p["name"] for p in (await self("GET", "/friends"))[what]]


def iso(**ago):
    return (datetime.now(timezone.utc) - timedelta(**ago)).isoformat()


def played(person, track, times=1, **ago):
    with connect() as conn:
        conn.executemany("INSERT INTO v1_plays(user_id, track_id, played_at, seconds) VALUES (?,?,?,100)",
                         [(person.id, track, iso(**(ago or {"hours": 1})))] * times)


def listening(person, state, **ago):
    with connect() as conn:
        conn.execute("INSERT INTO v1_connect_sessions(id, user_id, name, platform, controllable, state, last_seen, created_at)"
                     " VALUES (?,?,?,?,1,?,?,?)", (f"s-{person.id}-{iso()}", person.id, "PC", "web", json.dumps(state), iso(**ago), iso()))


@pytest.fixture
async def people(app, client):
    with connect() as conn:
        for t in TABLES:
            conn.execute(f"DELETE FROM {t}")
    out = []
    for username, name in PEOPLE.items():
        with connect() as conn:
            row = conn.execute("SELECT id FROM v1_accounts WHERE username=?", (username,)).fetchone()
        if not row:
            create_account(username, PASSWORD, role="user")
            with connect() as conn:
                conn.execute("UPDATE v1_accounts SET display_name=? WHERE username=?", (name or username, username))
        r = await client.post("/auth/login", json={"username": username, "password": PASSWORD})
        out.append(Person(client, r.json()["user"]["id"], r.json()["accessToken"]))
    return out


async def befriend(a, b):
    token = (await b("POST", "/me/social/invite", json={}))["token"]
    await a("POST", "/friends/requests", 202, json={"invite": token})
    await b("POST", f"/friends/{a.id}/accept", 204)


ALL_ON = {"showProfile": True, "showNow": True, "showTop": True, "showActivity": True}


# ── Requests ─────────────────────────────────────────────────────────────────

async def test_asking_never_tells_who_exists(people):
    ana, bruno, _ = people
    real = await ana("POST", "/friends/requests", 202, json={"username": "BRUNO"})
    nobody = await ana("POST", "/friends/requests", 202, json={"username": "nobody-here"})
    assert real == nobody
    sent = (await ana("GET", "/friends"))["sent"]
    assert sorted(s["name"] for s in sent) == ["BRUNO", "nobody-here"]
    assert all(set(s) == {"id", "name", "at"} for s in sent)
    # Said no: whoever asked still sees it waiting.
    await bruno("DELETE", f"/friends/{ana.id}", 204)
    assert len((await ana("GET", "/friends"))["sent"]) == 2
    assert await bruno.names("received") == []


async def test_accept_and_remove(people):
    ana, bruno, carla = people
    await ana("POST", "/friends/requests", 202, json={"username": "bruno"})
    await bruno("GET", f"/profiles/{ana.id}", 404)          # a request opens nothing
    await ana("POST", f"/friends/{bruno.id}/accept", 404)     # nor can it be accepted by who sent it
    await carla("POST", f"/friends/{ana.id}/accept", 404)
    assert await bruno.names("received") == ["Ana"]
    await bruno("POST", f"/friends/{ana.id}/accept", 204)
    assert await ana.names() == ["Bruno"] and await bruno.names() == ["Ana"]
    assert (await ana("GET", "/friends"))["sent"] == []
    await ana("DELETE", f"/friends/{bruno.id}", 204)
    assert await bruno.names() == []


async def test_asking_each_other_makes_friends(people):
    ana, bruno, _ = people
    await ana("POST", "/friends/requests", 202, json={"username": "bruno"})
    await bruno("POST", "/friends/requests", 202, json={"username": "ana"})
    assert await ana.names() == ["Bruno"]
    assert (await bruno("GET", "/friends"))["sent"] == []


async def test_taking_a_request_back(people):
    ana, bruno, _ = people
    await ana("POST", "/friends/requests", 202, json={"username": "bruno"})
    ask = (await ana("GET", "/friends"))["sent"][0]["id"]
    await bruno("DELETE", f"/friends/requests/{ask}", 204)    # not theirs: nothing happens
    assert await bruno.names("received") == ["Ana"]
    await ana("DELETE", f"/friends/requests/{ask}", 204)
    assert await bruno.names("received") == []


async def test_invite_link(people):
    ana, bruno, _ = people
    first = await ana("POST", "/me/social/invite", json={})
    assert first["url"].endswith(f"/app/?amigo={first['token']}")
    assert (await bruno("GET", f"/friends/invites/{first['token']}"))["name"] == "Ana"
    await ana("POST", "/friends/requests", 400, json={"invite": first["token"]})
    second = await ana("POST", "/me/social/invite", json={"renew": True})
    assert second["token"] != first["token"]
    await bruno("POST", "/friends/requests", 404, json={"invite": first["token"]})


async def test_block(people):
    ana, bruno, _ = people
    await befriend(ana, bruno)
    token = (await ana("POST", "/me/social/invite", json={}))["token"]
    await ana("PUT", f"/friends/{bruno.id}/block", 204)
    assert await bruno.names() == []
    assert await bruno("POST", "/friends/requests", 202, json={"username": "ana"}) == {"ok": True}
    assert await ana.names("received") == []
    await bruno("GET", f"/friends/invites/{token}", 404)
    assert await ana.names("blocked") == ["Bruno"] and await bruno.names("blocked") == []
    await ana("DELETE", f"/friends/{bruno.id}/block", 204)
    assert await ana.names("blocked") == []


async def test_email_is_never_a_name(people):
    ana, _, carla = people
    await befriend(ana, carla)
    assert "example.com" not in json.dumps(await ana("GET", "/friends"))
    assert "example.com" not in json.dumps(await ana("GET", f"/profiles/{carla.id}"))


async def test_limited_accounts_cannot_ask(people):
    ana, _, _ = people
    with connect() as conn:
        conn.execute("UPDATE v1_accounts SET trusted=0 WHERE id=?", (ana.id,))
    try:
        await ana("POST", "/friends/requests", 403, json={"username": "bruno"})
    finally:
        with connect() as conn:
            conn.execute("UPDATE v1_accounts SET trusted=1 WHERE id=?", (ana.id,))


# ── What is seen ─────────────────────────────────────────────────────────────

async def test_everything_is_off_at_first(people):
    ana, bruno, _ = people
    s = await ana("GET", "/me/social")
    assert not any(s[k] for k in ALL_ON) and s["privateUntil"] is None
    await befriend(ana, bruno)
    playlist = await ana("POST", "/playlists", 201, json={"name": "Mine", "trackIds": ["track001"]})
    await ana("PUT", f"/playlists/{playlist['id']}/profile", json={"on": True})
    await ana("PATCH", "/me/social", json={"bio": "hello"})
    played(ana, "track001", 3)
    listening(ana, {"status": "playing", "track": {"id": "track001"}})
    seen = await bruno("GET", f"/profiles/{ana.id}")
    assert seen == {"id": ana.id, "name": "Ana", "avatar": [], "me": False, "bio": "", "playlists": []}
    assert "now" not in (await bruno("GET", "/friends"))["friends"][0]
    await bruno("GET", f"/playlists/{playlist['id']}", 404)
    assert (await bruno("GET", "/friends/activity"))["items"] == []


async def test_strangers_and_admins_see_nothing(people, client, admin_token):
    ana, bruno, _ = people
    await ana("PATCH", "/me/social", json=ALL_ON)
    await bruno("GET", f"/profiles/{ana.id}", 404)
    r = await client.get(f"/profiles/{ana.id}", headers={"Authorization": f"Bearer {admin_token}"})
    assert r.status_code == 404


async def test_friends_see_what_is_on(people):
    ana, bruno, _ = people
    await befriend(ana, bruno)
    await ana("PATCH", "/me/social", json={**ALL_ON, "bio": "  hello   there "})
    played(ana, "track002", 3)
    listening(ana, {"status": "playing", "track": {"id": "track001", "title": "a lie"}})
    seen = await bruno("GET", f"/profiles/{ana.id}")
    assert seen["bio"] == "hello there"
    assert [t["id"] for t in seen["topTracks"]] == ["track002"] and seen["topArtists"] == ["Other Artist"]
    assert seen["now"]["title"] == "Test Track"               # from the library, not from what the app says
    assert (await bruno("GET", "/friends"))["friends"][0]["now"]["id"] == "track001"
    assert "match" not in seen                                 # Bruno does not show his


@pytest.mark.parametrize("state,ago", [
    ({"status": "paused", "track": {"id": "track001"}}, {}),
    ({"status": "playing", "track": {"id": "track001"}}, {"minutes": 5}),
    ({"status": "playing", "track": {"id": "gone"}}, {}),
    ({"status": "playing", "track": "x"}, {}),
])
async def test_not_listening(people, state, ago):
    ana, bruno, _ = people
    await befriend(ana, bruno)
    await ana("PATCH", "/me/social", json=ALL_ON)
    listening(ana, state, **ago)
    assert "now" not in (await bruno("GET", "/friends"))["friends"][0]


async def test_private_session_hides_then_and_later(people):
    ana, bruno, _ = people
    await befriend(ana, bruno)
    await ana("PATCH", "/me/social", json=ALL_ON)
    listening(ana, {"status": "playing", "track": {"id": "track001"}})
    assert (await ana("PUT", "/me/social/private", json={"on": True}))["privateUntil"]
    played(ana, "track001", 5, seconds=0)
    await ana("PUT", "/tracks/track001/liked", 204)
    assert "now" not in (await bruno("GET", "/friends"))["friends"][0]
    assert (await ana("PUT", "/me/social/private", json={"on": False}))["privateUntil"] is None
    await ana("PUT", "/tracks/track002/liked", 204)
    seen = await bruno("GET", f"/profiles/{ana.id}")
    assert seen["now"]["id"] == "track001" and seen["topTracks"] == []
    assert [e["track"]["id"] for e in (await bruno("GET", "/friends/activity"))["items"]] == ["track002"]


# ── Playlists on the profile ─────────────────────────────────────────────────

async def test_published_playlists(people):
    ana, bruno, carla = people
    await befriend(ana, bruno)
    await ana("PATCH", "/me/social", json=ALL_ON)
    pid = (await ana("POST", "/playlists", 201, json={"name": "Mine", "trackIds": ["track001"]}))["id"]
    await bruno("PUT", f"/playlists/{pid}/profile", 404, json={"on": True})
    await bruno("PUT", f"/playlists/{pid}/follow", 404, json={"on": True})
    assert (await ana("PUT", f"/playlists/{pid}/profile", json={"on": True}))["onProfile"] is True
    shown = (await bruno("GET", f"/profiles/{ana.id}"))["playlists"]
    assert [(p["id"], p["editable"], p["followed"]) for p in shown] == [(pid, False, False)]
    seen = await bruno("GET", f"/playlists/{pid}")
    assert (seen["trackCount"], seen["followed"]) == (1, False)
    assert "followed" not in await ana("GET", f"/playlists/{pid}")
    await bruno("DELETE", f"/playlists/{pid}", 403)
    await carla("GET", f"/playlists/{pid}", 404)
    assert "playlist" in [e["kind"] for e in (await bruno("GET", "/friends/activity"))["items"]]

    async def library(p):
        return [x["id"] for x in (await p("GET", "/library/playlists"))["items"]]
    assert pid not in await library(bruno)
    await bruno("PUT", f"/playlists/{pid}/follow", 204, json={"on": True})
    assert pid in await library(bruno)
    assert (await bruno("GET", f"/playlists/{pid}"))["followed"] is True
    await ana("PATCH", "/me/social", json={"showProfile": False})
    assert pid not in await library(bruno)
    await ana("PATCH", "/me/social", json={"showProfile": True})
    await ana("DELETE", f"/friends/{bruno.id}", 204)
    assert pid not in await library(bruno)
    await bruno("GET", f"/playlists/{pid}", 404)


# ── Taste and songs ──────────────────────────────────────────────────────────

async def test_match_and_blend_need_both(people):
    ana, bruno, _ = people
    await befriend(ana, bruno)
    played(ana, "track001", 3)
    played(bruno, "track001", 2)
    played(bruno, "track002", 2)
    await ana("PATCH", "/me/social", json={"showTop": True})
    await ana("GET", f"/friends/{bruno.id}/blend", 403)
    assert "match" not in await bruno("GET", f"/profiles/{ana.id}")
    await bruno("PATCH", "/me/social", json={"showTop": True})
    m = (await bruno("GET", f"/profiles/{ana.id}"))["match"]
    assert 0 < m["percent"] < 100 and m["artists"] == ["Test Artist"]
    assert [t["id"] for t in (await ana("GET", f"/friends/{bruno.id}/blend"))["items"]] == ["track001", "track002"]


def test_same_taste_is_a_hundred():
    from collections import Counter
    assert social._alike(Counter(a=4, b=1), Counter(a=8, b=2)) == 100
    assert social._alike(Counter(a=4), Counter(b=4)) == 0 and social._alike(Counter(), Counter(a=1)) == 0


async def test_sending_a_song(people):
    ana, bruno, _ = people
    await ana("POST", f"/friends/{bruno.id}/songs", 404, json={"trackId": "track001"})
    await befriend(ana, bruno)
    await ana("POST", f"/friends/{bruno.id}/songs", 404, json={"trackId": "gone"})
    await ana("POST", f"/friends/{bruno.id}/songs", 201, json={"trackId": "track001", "note": " listen  to this "})
    assert (await bruno("GET", "/friends"))["unreadSongs"] == 1
    song, = (await bruno("GET", "/me/songs"))["items"]
    assert (song["person"]["name"], song["track"]["id"], song["note"], song["read"]) == ("Ana", "track001", "listen to this", False)
    await bruno("POST", "/me/songs/read", 204)
    assert (await bruno("GET", "/friends"))["unreadSongs"] == 0
    await ana("DELETE", f"/me/songs/{song['id']}", 204)       # only who received it can delete it
    assert len((await bruno("GET", "/me/songs"))["items"]) == 1
    await bruno("DELETE", f"/me/songs/{song['id']}", 204)
    assert (await bruno("GET", "/me/songs"))["items"] == []


async def test_deleting_an_account_leaves_nothing(people):
    ana, bruno, _ = people
    await befriend(ana, bruno)
    await ana("PATCH", "/me/social", json=ALL_ON)
    await ana("POST", f"/friends/{bruno.id}/songs", 201, json={"trackId": "track001"})
    social.forget_account(ana.id)
    assert await bruno.names() == [] and (await bruno("GET", "/me/songs"))["items"] == []
    with connect() as conn:
        assert conn.execute("SELECT COUNT(*) FROM v1_profiles WHERE user_id=?", (ana.id,)).fetchone()[0] == 0


async def test_turning_private_on_again_makes_it_longer(people):
    ana, *_ = people
    for _ in range(5):
        assert (await ana("PUT", "/me/social/private", json={"on": True}))["privateUntil"]
    with connect() as conn:
        assert conn.execute("SELECT COUNT(*) FROM v1_private_sessions WHERE user_id=?", (ana.id,)).fetchone()[0] == 1


async def test_a_disabled_account_is_not_a_friend_meanwhile(people):
    ana, bruno, _ = people
    await befriend(ana, bruno)
    await ana("PATCH", "/me/social", json=ALL_ON)
    await bruno("PATCH", "/me/social", json=ALL_ON)
    pid = (await ana("POST", "/playlists", 201, json={"name": "Mine", "trackIds": ["track001"]}))["id"]
    await ana("PUT", f"/playlists/{pid}/profile", json={"on": True})
    await bruno("GET", f"/playlists/{pid}")
    for disabled, status in ((1, 404), (0, 200)):
        with connect() as conn:
            conn.execute("UPDATE v1_accounts SET disabled=? WHERE id=?", (disabled, ana.id))
        await bruno("GET", f"/playlists/{pid}", status)
        assert social.are_friends(ana.id, bruno.id) is not bool(disabled)
        if disabled:
            await bruno("GET", f"/friends/{ana.id}/blend", 404)
            await bruno("POST", f"/friends/{ana.id}/songs", 404, json={"trackId": "track001"})


async def test_two_people_with_one_name_can_both_be_taken_back(people):
    ana, bruno, carla = people
    with connect() as conn:
        conn.execute("UPDATE v1_accounts SET display_name='Ana' WHERE id=?", (carla.id,))
    for who in (ana, carla):
        token = (await who("POST", "/me/social/invite", json={}))["token"]
        await bruno("POST", "/friends/requests", 202, json={"invite": token})
    sent = (await bruno("GET", "/friends"))["sent"]
    assert sorted(a["name"] for a in sent) == ["Ana", "Ana (2)"]
    for a in sent:
        await bruno("DELETE", f"/friends/requests/{a['id']}", 204)
    assert await ana.names("received") == [] and await carla.names("received") == []
