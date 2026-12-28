"""What became of a song sent to a friend: that it happened, told only to who sent it, and nothing of a private session."""
from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone

import pytest

from nocturne_api import ratelimit, routes_connect, sent_songs, social
from nocturne_api.db import connect

from .test_social import befriend, people  # noqa: F401 - fixture
from .test_subsonic import User, _ok, rest  # noqa: F401 - fixture

SONG, OTHER = "track001", "track002"
NOTHING = {"heard": False, "kept": False, "forwarded": False}


@pytest.fixture(autouse=True)
def told(monkeypatch):
    ratelimit._windows.clear()
    out = []
    monkeypatch.setattr(routes_connect, "push_soon", lambda user_id, event: out.append((user_id, event)))
    yield out
    ratelimit._windows.clear()


def ago(**kw):
    return (datetime.now(timezone.utc) - timedelta(**kw)).isoformat()


def received(**kw):
    """As if every message had been sent that long ago."""
    with connect() as conn:
        conn.execute("UPDATE v1_song_messages SET created_at=?", (ago(**kw),))


def private(person, began, ended):
    with connect() as conn:
        conn.execute("INSERT INTO v1_private_sessions(user_id, started_at, ends_at) VALUES (?,?,?)", (person.id, began, ended))


async def send(who, to, song=SONG):
    return await who("POST", f"/friends/{to.id}/messages", 201, json={"trackId": song})


async def became(who, other):
    """What `who` sees under each song they sent."""
    items = (await who("GET", f"/friends/{other.id}/messages"))["items"]
    return [{k: m[k] for k in NOTHING} for m in items if m["mine"] and "track" in m]


async def play(who, song=SONG, status=204, **body):
    return await who("POST", f"/tracks/{song}/played", status, json={"playedSeconds": 40, **body})


@pytest.fixture
async def sent(people):  # noqa: F811
    """Ana has sent Bruno a song, a day ago."""
    ana, bruno, carla = people
    for a, b in ((ana, bruno), (bruno, carla), (ana, carla)):
        await befriend(a, b)
    await send(ana, bruno)
    received(days=1)
    return ana, bruno, carla


# ── Heard ────────────────────────────────────────────────────────────────────

async def test_heard(sent, told):
    ana, bruno, carla = sent
    assert await became(ana, bruno) == [NOTHING]
    await play(ana)
    await play(carla)
    await play(bruno, OTHER)
    assert await became(ana, bruno) == [NOTHING] and told == [], "somebody else, or another song"
    await play(bruno)
    assert await became(ana, bruno) == [{**NOTHING, "heard": True}]
    assert told == [(ana.id, {"type": "social", "what": "chat"})]
    await play(bruno)
    assert len(told) == 1, "only when something changes"


async def test_every_message_with_that_song_counts(sent, told):
    ana, bruno, carla = sent
    await send(ana, bruno)
    await send(carla, bruno)
    await play(bruno)
    assert await became(ana, bruno) == [{**NOTHING, "heard": True}] * 2 and await became(carla, bruno) == [{**NOTHING, "heard": True}]
    assert sorted(u for u, _ in told) == sorted([ana.id, carla.id])


async def test_what_was_heard_before_getting_it_does_not_count(sent, told):
    ana, bruno, _ = sent
    await play(bruno, at=ago(days=2))
    assert await became(ana, bruno) == [NOTHING] and told == []
    await play(bruno, at=ago(hours=3), playId="offline-1")         # without connection then: it arrives now
    assert await became(ana, bruno) == [{**NOTHING, "heard": True}]


async def by_subsonic(client, person) -> User:
    name = (await client.get("/me", headers=person.headers)).json()["username"]
    made = await client.post("/me/app-passwords", json={"name": "Test app"}, headers=person.headers)
    return User(person.id, name, person.headers, made.json()["password"])


async def test_heard_from_an_app_that_speaks_subsonic(sent, client, rest):  # noqa: F811
    ana, bruno, _ = sent
    user = await by_subsonic(client, bruno)
    await _ok(rest, user, "scrobble", id=SONG, submission="false")
    assert await became(ana, bruno) == [NOTHING], "only that it began"
    await _ok(rest, user, "scrobble", id=SONG)
    assert await became(ana, bruno) == [{**NOTHING, "heard": True}]


# ── A private session ────────────────────────────────────────────────────────

async def test_a_private_session_leaves_no_trace(sent, told):
    ana, bruno, carla = sent
    await bruno("PUT", "/me/social/private", json={"on": True})
    began = ago()
    await play(bruno)
    pid = (await bruno("POST", "/playlists", 201, json={"name": "Mine", "trackIds": [SONG]}))["id"]
    await send(bruno, carla)
    assert await became(ana, bruno) == [NOTHING]
    await bruno("PUT", "/me/social/private", json={"on": False})
    await play(bruno, at=began, playId="arrives-later")
    assert await became(ana, bruno) == [NOTHING] and told == [], "nor afterwards"
    await bruno("POST", f"/playlists/{pid}/tracks", json={"trackIds": [SONG]})      # it was there already
    assert await became(ana, bruno) == [NOTHING]
    await play(bruno, at=ago(), playId="out-of-it")
    assert await became(ana, bruno) == [{**NOTHING, "heard": True}]


@pytest.mark.parametrize("start, session, counts", [
    (60, (50, 40), False),      # it began before the session: paused, and on again inside it
    (45, (50, 40), False),
    (30, (50, 40), True),
    (60, (70, 65), True),
    (60, (50, -300), False),    # the session still goes on
])
async def test_the_edges_of_a_private_session(sent, start, session, counts):
    ana, bruno, _ = sent
    private(bruno, ago(minutes=session[0]), ago(minutes=session[1]))
    await play(bruno, at=ago(minutes=start), playId="a-late-one")
    assert (await became(ana, bruno))[0]["heard"] is counts


async def test_a_play_told_when_it_ended_may_have_begun_in_private(sent):
    ana, bruno, _ = sent
    private(bruno, ago(minutes=10), ago(seconds=20))
    sent_songs.heard(bruno.id, SONG, ago(), before=180)
    assert await became(ana, bruno) == [NOTHING]
    sent_songs.heard(bruno.id, SONG, ago(), before=5)
    assert await became(ana, bruno) == [{**NOTHING, "heard": True}]


async def test_an_app_that_speaks_subsonic_tells_it_when_it_ends(sent, client, rest):  # noqa: F811
    ana, bruno, _ = sent
    user = await by_subsonic(client, bruno)
    private(bruno, ago(minutes=30), ago(seconds=5))     # the song lasts longer than that
    await _ok(rest, user, "scrobble", id=SONG)
    assert await became(ana, bruno) == [NOTHING]


async def test_the_private_session_of_somebody_else_changes_nothing(sent):
    ana, bruno, carla = sent
    private(carla, ago(hours=2), ago(hours=-2))
    private(ana, ago(hours=2), ago(hours=-2))
    await play(bruno)
    assert await became(ana, bruno) == [{**NOTHING, "heard": True}]


# ── Kept ─────────────────────────────────────────────────────────────────────

KEPT = {**NOTHING, "kept": True}


async def test_kept_in_a_new_playlist(sent, told):
    ana, bruno, _ = sent
    await bruno("POST", "/playlists", 201, json={"name": "Others", "trackIds": [OTHER]})
    assert await became(ana, bruno) == [NOTHING]
    pid = (await bruno("POST", "/playlists", 201, json={"name": "Mine", "trackIds": [OTHER, SONG]}))["id"]
    assert await became(ana, bruno) == [KEPT] and [u for u, _ in told] == [ana.id]
    await bruno("DELETE", f"/playlists/{pid}/tracks/{SONG}", 204)
    assert await became(ana, bruno) == [KEPT], "taking it out does not undo it"


async def test_kept_in_one_that_was_there(sent):
    ana, bruno, _ = sent
    pid = (await bruno("POST", "/playlists", 201, json={"name": "Mine"}))["id"]
    await bruno("POST", f"/playlists/{pid}/tracks", json={"trackIds": [OTHER]})
    assert await became(ana, bruno) == [NOTHING]
    await bruno("POST", f"/playlists/{pid}/tracks", json={"trackIds": [SONG]})
    assert await became(ana, bruno) == [KEPT]


async def test_kept_in_a_playlist_of_somebody_else_they_fill(sent, told):
    ana, bruno, carla = sent
    pid = (await carla("POST", "/playlists", 201, json={"name": "Ours"}))["id"]
    await carla("PUT", f"/playlists/{pid}/editors/{bruno.id}", 204)
    await carla("POST", f"/playlists/{pid}/tracks", json={"trackIds": [SONG]})
    assert await became(ana, bruno) == [NOTHING], "it was not Bruno"
    await bruno("POST", f"/playlists/{pid}/tracks", json={"trackIds": [SONG], "allowDuplicates": True})
    assert await became(ana, bruno) == [KEPT]


async def test_kept_from_an_app_that_speaks_subsonic(sent, client, rest):  # noqa: F811
    ana, bruno, _ = sent
    user = await by_subsonic(client, bruno)
    pid = (await _ok(rest, user, "createPlaylist", name="Mine", songId=[OTHER]))["playlist"]["id"]
    assert await became(ana, bruno) == [NOTHING]
    await _ok(rest, user, "updatePlaylist", playlistId=pid, songIdToAdd=[SONG])
    assert await became(ana, bruno) == [KEPT]
    await send(ana, bruno)
    await _ok(rest, user, "createPlaylist", playlistId=pid, songId=[SONG, OTHER])
    assert await became(ana, bruno) == [KEPT, NOTHING], "putting the same songs in another order adds none"
    await _ok(rest, user, "createPlaylist", playlistId=pid, songId=[OTHER])
    await _ok(rest, user, "createPlaylist", playlistId=pid, songId=[OTHER, SONG])
    assert await became(ana, bruno) == [KEPT, KEPT]


# ── Forwarded ────────────────────────────────────────────────────────────────

async def test_forwarded(sent, told):
    ana, bruno, carla = sent
    await send(bruno, carla, OTHER)
    await send(bruno, ana)
    assert await became(ana, bruno) == [NOTHING] and told == [], "back to who sent it is not on to somebody"
    await send(bruno, carla)
    assert await became(ana, bruno) == [{**NOTHING, "forwarded": True}] and told == [(ana.id, {"type": "social", "what": "chat"})]


async def test_forwarded_from_the_menu_of_the_song(sent):
    ana, bruno, carla = sent
    await send(carla, bruno)
    await bruno("POST", f"/friends/{carla.id}/songs", 201, json={"trackId": SONG})
    assert await became(ana, bruno) == [{**NOTHING, "forwarded": True}]
    assert await became(carla, bruno) == [NOTHING], "Carla sent it too: for her it only came back"


# ── Who sees it, and when things go wrong ────────────────────────────────────

async def test_only_who_sent_it_sees_it(sent):
    ana, bruno, carla = sent
    await play(bruno)
    [message] = (await bruno("GET", f"/friends/{ana.id}/messages"))["items"]
    assert set(message) == {"id", "mine", "text", "at", "track"}
    [message] = (await ana("GET", f"/friends/{bruno.id}/messages"))["items"]
    assert set(message) == {"id", "mine", "text", "at", "track", "read", *NOTHING}
    assert all(isinstance(message[k], bool) for k in ("read", *NOTHING)), "that it happened, and no more"
    [word] = [await ana("POST", f"/friends/{bruno.id}/messages", 201, json={"text": "hola"})]
    assert not NOTHING.keys() & word.keys() and word["read"] is False


async def test_nothing_new_while_they_are_not_friends(sent, told):
    ana, bruno, carla = sent
    await play(bruno)
    await bruno("DELETE", f"/friends/{ana.id}", 204)
    told.clear()
    await bruno("POST", "/playlists", 201, json={"name": "Mine", "trackIds": [SONG]})
    await send(bruno, carla)
    await play(bruno)
    assert told == []
    [message] = (await ana("GET", f"/friends/{bruno.id}/messages"))["items"]
    assert not {"read", *NOTHING} & message.keys()
    await befriend(ana, bruno)
    assert await became(ana, bruno) == [{**NOTHING, "heard": True}]


@pytest.mark.parametrize("breaks", ["_mark", "_in_private"])
async def test_a_failure_here_breaks_nothing(sent, monkeypatch, breaks):
    ana, bruno, carla = sent

    def fail(*_, **__):
        raise RuntimeError("no")
    monkeypatch.setattr(sent_songs, breaks, fail)
    await play(bruno)
    pid = (await bruno("POST", "/playlists", 201, json={"name": "Mine", "trackIds": [SONG]}))["id"]
    assert [e["track"]["id"] if "track" in e else e["id"] for e in (await bruno("GET", f"/playlists/{pid}"))["tracks"]] == [SONG]
    await bruno("POST", f"/playlists/{pid}/tracks", json={"trackIds": [SONG], "allowDuplicates": True})
    await send(bruno, carla)
    with connect() as conn:
        assert conn.execute("SELECT COUNT(*) FROM v1_plays WHERE user_id=?", (bruno.id,)).fetchone()[0] == 1
    assert await became(ana, bruno) == [NOTHING]


async def test_an_event_from_another_thread_reaches_the_app(people, monkeypatch):  # noqa: F811
    monkeypatch.undo()
    ana, *_ = people
    with connect() as conn:
        conn.execute("INSERT INTO v1_connect_sessions(id, user_id, name, platform, controllable, state, last_seen, created_at)"
                     " VALUES ('s-1',?,'PC','web',1,'{}',?,?)", (ana.id, social._iso(), social._iso()))
    queue: asyncio.Queue = asyncio.Queue()
    monkeypatch.setitem(routes_connect._listeners, "s-1", {queue})
    monkeypatch.setattr(routes_connect, "_loop", None)
    routes_connect.push_soon(ana.id, sent_songs.CHANGED)        # nobody has ever opened the stream
    monkeypatch.setattr(routes_connect, "_loop", asyncio.get_running_loop())
    await asyncio.to_thread(routes_connect.push_soon, ana.id, sent_songs.CHANGED)
    assert await asyncio.wait_for(queue.get(), 2) == sent_songs.CHANGED and queue.empty()
