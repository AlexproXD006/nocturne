"""YouTube through /rest: what Amperfy and the like can do with songs that are not in the library yet."""
from __future__ import annotations

import asyncio

import pytest

import database as nova_db
from nocturne_api import config, settings_store, spotify_import as si, youtube as yt
from nocturne_api.db import connect
from nocturne_api.subsonic import online

from .test_subsonic import _call, _ok, _user, files, library, library_path, rest  # noqa: F401 (fixtures)
from .test_youtube import DATA, FakeDM, entry, upstream, yt_env  # noqa: F401 (fixtures)

pytestmark = pytest.mark.asyncio

VID = "nnnnnnnnnn1"
SONG = "yt-" + VID


@pytest.fixture(autouse=True)
def quick(yt_env, monkeypatch):  # noqa: F811
    monkeypatch.setattr(online, "TYPING_S", 0.05)
    monkeypatch.setattr(yt, "_search_raw", lambda q, n: [entry(VID, "Nobody - Unique Song", "Nobody", dur=222)])
    settings_store.put_bool(settings_store.YOUTUBE_STREAMING, True)
    with nova_db.connect() as conn:
        conn.execute("DELETE FROM tracks WHERE id='new1'")


@pytest.fixture
def dm(monkeypatch):
    manager = FakeDM("new1")
    monkeypatch.setattr(si, "get_download_manager", lambda: manager)
    return manager


@pytest.fixture
async def listener(client, yt_env):  # noqa: F811
    return await _user(client, can_stream_youtube=1)


async def _found(rest, user, query="unique song", **params) -> list[dict]:  # noqa: F811
    return (await _ok(rest, user, "search3", query=query, **params))["searchResult3"].get("song", [])


async def _playlist(rest, user, **params) -> str:  # noqa: F811
    return (await _ok(rest, user, "createPlaylist", name="Mine", **params))["playlist"]["id"]


async def _entries(rest, user, playlist_id) -> list[str]:  # noqa: F811
    return [s["id"] for s in (await _ok(rest, user, "getPlaylist", id=playlist_id))["playlist"].get("entry", [])]


async def test_the_search_adds_the_songs_of_youtube(rest, listener):  # noqa: F811
    [song] = await _found(rest, listener)
    assert (song["id"], song["title"], song["artist"], song["album"]) == (SONG, "Unique Song", "Nobody", "YouTube")
    assert song["duration"] == 222 and song["size"] > 0 and song["coverArt"] == SONG
    legacy = await _ok(rest, listener, "search2", query="unique song")
    assert [s["id"] for s in legacy["searchResult2"]["song"]] == [SONG]


async def test_the_library_goes_first_and_nothing_is_repeated(rest, listener, monkeypatch):  # noqa: F811
    monkeypatch.setattr(yt, "_search_raw", lambda q, n: [
        entry(VID, "Mara Vell - Gamma (Live)", "Mara Vell", dur=300),
        entry("nnnnnnnnnn2", "Mara Vell - Gamma", "Mara Vell", dur=100)])
    songs = [s["id"] for s in await _found(rest, listener, "gamma")]
    assert songs[0] == "sub03" and songs.count("sub03") == 1 and "yt-nnnnnnnnnn2" not in songs


async def test_searches_that_do_not_go_out(client, rest, listener, monkeypatch):  # noqa: F811
    asked = []
    monkeypatch.setattr(yt, "_search_raw", lambda q, n: asked.append(q) or [])
    for params in ({"query": '""'}, {"query": "un"}, {"query": "unique", "songCount": 0},
                   {"query": "unique", "songOffset": 20}):
        await _ok(rest, listener, "search3", **params)
    await _found(rest, await _user(client))  # has no permission
    settings_store.put_bool(settings_store.YOUTUBE_STREAMING, False)
    await _found(rest, listener)
    assert asked == []


async def test_only_the_last_words_typed_are_searched(rest, listener, monkeypatch):  # noqa: F811
    monkeypatch.setattr(online, "TYPING_S", 0.4)
    asked = []
    monkeypatch.setattr(yt, "_search_raw", lambda q, n: asked.append(q) or [])
    typed = []
    for words in ("uniq", "unique", "unique song"):
        typed.append(asyncio.create_task(_found(rest, listener, words)))
        await asyncio.sleep(0.1)
    await asyncio.gather(*typed)
    assert sorted(asked) == ["unique song", "unique song topic"]


async def test_youtube_failing_slow_or_used_up_leaves_the_library(rest, listener, monkeypatch):  # noqa: F811
    def broken(q, n):
        raise RuntimeError("net")
    monkeypatch.setattr(yt, "_search_raw", broken)
    assert [s["id"] for s in await _found(rest, listener, "gamma")] == ["sub03"]
    monkeypatch.setattr(online, "SEARCH_S", 0)
    assert [s["id"] for s in await _found(rest, listener, "gamma")] == ["sub03"]
    monkeypatch.setattr(config, "YT_SEARCHES_PER_HOUR", 0)
    assert [s["id"] for s in await _found(rest, listener, "gamma")] == ["sub03"]


async def test_it_plays_before_being_saved(client, rest, listener, upstream):  # noqa: F811
    for name in ("stream", "download"):
        r = await rest.get(f"/rest/{name}", params=listener.auth(id=SONG))
        assert r.status_code == 200 and r.content == DATA and r.headers["content-type"] == "audio/mp4"
    r = await rest.get("/rest/stream", params=listener.auth(id=SONG), headers={"Range": "bytes=2-5"})
    assert r.status_code == 206 and r.content == DATA[2:6]
    with connect() as conn:
        plays = conn.execute("SELECT COUNT(*) FROM v1_yt_usage WHERE user_id=? AND kind='play'", (listener.id,))
        assert plays.fetchone()[0] == 1
    assert (await _ok(rest, listener, "getSong", id=SONG))["song"]["id"] == SONG
    assert (await _call(rest, await _user(client), "stream", id=SONG))["error"]["code"] == 50


async def test_adding_it_to_a_playlist_saves_it_first(rest, listener, dm):  # noqa: F811
    await _found(rest, listener)
    playlist = await _playlist(rest, listener, songId="sub01")
    await _ok(rest, listener, "updatePlaylist", playlistId=playlist, songIdToAdd=[SONG, "sub02"])
    assert await _entries(rest, listener, playlist) == ["sub01", "new1", "sub02"]
    # The app goes on using the first id until it refreshes: it is the same song, already saved.
    await _ok(rest, listener, "updatePlaylist", playlistId=playlist, songIdToAdd=SONG)
    assert len(dm.urls) == 1
    # Changing the order is taking all out and putting all back.
    await _ok(rest, listener, "updatePlaylist", playlistId=playlist, songIndexToRemove=[0, 1, 2, 3],
              songIdToAdd=[SONG, "sub02", "sub01"])
    assert await _entries(rest, listener, playlist) == ["new1", "sub02", "sub01"]


async def test_a_new_playlist_with_it(rest, listener, dm):  # noqa: F811
    await _found(rest, listener)
    assert await _entries(rest, listener, await _playlist(rest, listener, songId=[SONG, "sub02"])) == ["new1", "sub02"]


async def test_a_slow_save_arrives_later(rest, listener, dm, monkeypatch):  # noqa: F811
    await _found(rest, listener)
    playlist = await _playlist(rest, listener, songId="sub01")
    monkeypatch.setattr(online, "SAVE_S", 0)
    await _ok(rest, listener, "updatePlaylist", playlistId=playlist, songIdToAdd=[SONG, "sub02"])
    assert await _entries(rest, listener, playlist) == ["sub01", "sub02"]
    for _ in range(60):
        if len(await _entries(rest, listener, playlist)) == 3:
            break
        await asyncio.sleep(0.1)
    assert await _entries(rest, listener, playlist) == ["sub01", "sub02", "new1"]


async def test_a_failed_save_changes_nothing_and_says_so(rest, listener, monkeypatch):  # noqa: F811
    monkeypatch.setattr(si, "get_download_manager", lambda: FakeDM(ok=False))
    await _found(rest, listener)
    playlist = await _playlist(rest, listener, songId="sub01")
    body = await _call(rest, listener, "updatePlaylist", playlistId=playlist, songIndexToRemove=0, songIdToAdd=SONG)
    assert body["status"] == "failed" and "YouTube" in body["error"]["message"]
    assert await _entries(rest, listener, playlist) == ["sub01"]
    assert (await _call(rest, listener, "createPlaylist", name="Other", songId=SONG))["status"] == "failed"
    names = [p["name"] for p in (await _ok(rest, listener, "getPlaylists"))["playlists"]["playlist"]]
    assert "Other" not in names


async def test_someone_elses_playlist_downloads_nothing(client, rest, listener, dm):  # noqa: F811
    playlist = await _playlist(rest, await _user(client), songId="sub01")
    assert (await _call(rest, listener, "updatePlaylist", playlistId=playlist, songIdToAdd=SONG))["status"] == "failed"
    plain = await _user(client)  # may not use YouTube
    own = await _playlist(rest, plain)
    assert (await _call(rest, plain, "updatePlaylist", playlistId=own, songIdToAdd=SONG))["error"]["code"] == 50
    assert dm.urls == []


async def test_starring_saves_it_and_listening_counts_from_then_on(rest, listener, dm):  # noqa: F811
    await _found(rest, listener)
    await _ok(rest, listener, "scrobble", id=SONG)
    await _ok(rest, listener, "unstar", id=SONG)
    assert dm.urls == []
    await _ok(rest, listener, "star", id=SONG)
    [song] = (await _ok(rest, listener, "getStarred2"))["starred2"]["song"]
    assert song["id"] == "new1"
    await _ok(rest, listener, "scrobble", id=[SONG, "sub01"], time=[1770000000000, 1770000300000])
    assert (await _ok(rest, listener, "getSong", id=SONG))["song"]["playCount"] == 1
    await _ok(rest, listener, "unstar", id=SONG)
    assert (await _ok(rest, listener, "getStarred2"))["starred2"].get("song", []) == []
