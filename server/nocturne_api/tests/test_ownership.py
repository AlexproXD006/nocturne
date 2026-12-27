"""Whose library each song is in: above all, that nobody sees what somebody else added, and that nobody loses a song."""
from __future__ import annotations

import json

import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient

import database as nova_db
from nocturne_api import autoplay, cleanup, mixes, ownership, playlists as pl, routes_youtube, subsonic
from nocturne_api.auth import create_account
from nocturne_api.db import connect

from .test_social import PASSWORD, Person, befriend

TABLES = ("v1_song_scope", "v1_song_holders", "v1_song_log", "v1_library_prefs", "v1_likes")
SONG = "own-zafiro"
ALL = {"limit": 5000}


def store(track_id: str, title: str, artist: str = "Lucero Vidal", album: str = "Marea", who=None, source="youtube") -> None:
    track = {"id": track_id, "title": title, "artist": artist, "album": album, "duration": 100, "file_path": f"/tmp/{track_id}.mp3", "cover_path": None}
    ownership.announce(ownership.Adder(who.id, source) if who else None, track)
    nova_db.upsert_track(track)


@pytest.fixture
async def three(app, client):
    people = []
    for name in ("Ana", "Bruno", "Carla"):
        user_id = create_account(f"own_{name.lower()}", PASSWORD, role="user")
        with connect() as conn:
            conn.execute("UPDATE v1_accounts SET display_name=? WHERE id=?", (name, user_id))
        r = await client.post("/auth/login", json={"username": f"own_{name.lower()}", "password": PASSWORD})
        people.append(Person(client, user_id, r.json()["accessToken"]))
    with connect() as conn:
        for t in TABLES:
            conn.execute(f"DELETE FROM {t}")
    ownership.restored()
    yield people
    with nova_db.connect() as lib:
        for table in ("tracks", "hidden_tracks"):
            lib.execute(f"DELETE FROM {table} WHERE id LIKE 'own-%'")
    with connect() as conn:
        for t in TABLES:
            conn.execute(f"DELETE FROM {t}")
        conn.execute("DELETE FROM v1_friendships")
        conn.execute("DELETE FROM v1_accounts WHERE username LIKE 'own\\_%' ESCAPE '\\'")
    ownership.restored()


async def sees(person, title="Zafiro") -> dict[str, bool]:
    """Where a song shows up for somebody."""
    def titled(items):
        return any(t["title"] == title for t in items)

    found = await person("GET", "/search", params={"q": title})
    home = await person("GET", "/home")
    artists = (await person("GET", "/library/artists", params={"limit": 200}))["items"]
    albums = (await person("GET", "/library/albums", params={"limit": 200}))["items"]
    return {
        "songs": titled((await person("GET", "/library/songs", params=ALL))["items"]),
        "added": titled((await person("GET", "/library/songs", params={**ALL, "sort": "added"}))["items"]),
        "plays": titled((await person("GET", "/library/songs", params={**ALL, "sort": "plays"}))["items"]),
        "sync": titled((await person("GET", "/library/sync"))["tracks"]),
        "search": titled(found["tracks"]) or bool(found["artists"]) or bool(found["albums"]),
        "home": any(titled(s["items"]) for s in home["sections"] if s["kind"] == "tracks"),
        "artists": any(a["name"] == "Lucero Vidal" for a in artists),
        "albums": any(a["title"] == "Marea" for a in albums),
    }


async def test_what_was_there_is_everybodys(three):
    store(SONG, "Zafiro")
    for person in three:
        assert all((await sees(person)).values())
    ana, *_ = three
    scope = await ana("GET", f"/library/songs/{SONG}/scope")
    assert scope == {"inLibrary": True, "scope": "everyone", "mine": False, "addedBy": None, "addedAt": None,
                     "canShare": False, "canRemove": False}
    assert (await ana("PUT", f"/library/songs/{SONG}/scope", 409, json={"shared": False}))["code"] == "not_yours"
    assert (await ana("DELETE", f"/library/songs/{SONG}", 409))["code"] == "shared"


async def test_what_somebody_adds_is_only_theirs(three):
    ana, bruno, _ = three
    store(SONG, "Zafiro", who=ana)
    assert all((await sees(ana)).values())
    assert not any((await sees(bruno)).values())
    assert SONG not in {r["id"] for r in ownership.only_mine(bruno.id, nova_db.get_all_tracks())}


async def test_sharing_and_stopping(three):
    ana, bruno, _ = three
    store(SONG, "Zafiro", who=ana)
    await bruno("PUT", f"/library/songs/{SONG}/scope", 403, json={"shared": True})
    shared = await ana("PUT", f"/library/songs/{SONG}/scope", json={"shared": True})
    assert (shared["scope"], shared["mine"], shared["canRemove"]) == ("everyone", True, False)
    assert all((await sees(bruno)).values())
    await bruno("PUT", f"/tracks/{SONG}/liked", 204)
    await ana("PUT", f"/library/songs/{SONG}/scope", json={"shared": False})
    assert all((await sees(bruno)).values()), "whoever liked it keeps it"
    assert not (await sees(three[2]))["songs"]


async def test_the_copy_of_the_apps_is_told(three):
    ana, bruno, _ = three
    store(SONG, "Zafiro", who=ana)
    before = (await bruno("GET", "/library/sync"))["version"]
    assert "tracks" not in await bruno("GET", "/library/sync", params={"have": before})
    await ana("PUT", f"/library/songs/{SONG}/scope", json={"shared": True})
    after = await bruno("GET", "/library/sync", params={"have": before})
    assert after["version"] != before and SONG in {t["id"] for t in after["tracks"]}


async def test_the_same_song_twice_is_one_file_in_two_libraries(three):
    ana, bruno, carla = three
    store(SONG, "Zafiro", who=ana)
    store(SONG, "Zafiro", who=bruno)
    assert (await sees(bruno))["songs"] and not (await sees(carla))["songs"]
    assert (await bruno("GET", f"/library/songs/{SONG}/scope"))["mine"] is False
    await ana("DELETE", f"/library/songs/{SONG}", 204)
    assert not (await sees(ana))["songs"] and (await sees(bruno))["songs"]
    await bruno("DELETE", f"/library/songs/{SONG}", 204)
    assert nova_db.get_track(SONG), "a song in nobody's library stays on the server"
    await ana("PUT", f"/library/songs/{SONG}", 204)
    assert (await sees(ana))["songs"]


async def test_liking_puts_it_in_the_library_and_taking_it_out_takes_the_like(three):
    ana, bruno, _ = three
    store(SONG, "Zafiro", who=ana)
    await bruno("PUT", f"/tracks/{SONG}/liked", 204)
    assert (await sees(bruno))["songs"]
    await bruno("DELETE", f"/library/songs/{SONG}", 204)
    assert (await bruno("GET", "/library/liked"))["total"] == 0


async def test_sharing_what_i_add_by_default(three):
    ana, bruno, _ = three
    assert (await ana("GET", "/me/library")) == {"shareNew": False}
    await ana("PATCH", "/me/library", json={"shareNew": True})
    store(SONG, "Zafiro", who=ana)
    assert (await sees(bruno))["songs"]
    added = await ana("GET", "/library/added")
    assert [(i["track"]["id"], i["shared"], i["source"]) for i in added["items"]] == [(SONG, True, "youtube")]
    assert (await bruno("GET", "/library/added"))["total"] == 0


async def test_an_album_shows_only_the_songs_of_the_library(three):
    ana, bruno, _ = three
    store("own-ola", "Ola")
    store(SONG, "Zafiro", who=ana)
    albums = (await bruno("GET", "/library/albums", params={"limit": 200}))["items"]
    marea = next(a for a in albums if a["title"] == "Marea")
    for person, titles in ((ana, {"Ola", "Zafiro"}), (bruno, {"Ola"})):
        album = await person("GET", f"/albums/{marea['id']}")
        assert {t["title"] for t in album["tracks"]} == titles and album["totalDuration"] == 100 * len(titles)
        artist = await person("GET", f"/artists/{marea['artists'][0]['id']}")
        assert artist["trackCount"] == len(titles)


async def test_a_playlist_brings_songs_of_others_and_their_pages(three):
    ana, bruno, _ = three
    store(SONG, "Zafiro", who=ana)
    album = next(a for a in (await ana("GET", "/library/albums", params={"limit": 200}))["items"] if a["title"] == "Marea")
    await bruno("GET", f"/albums/{album['id']}", 404)
    mine = pl.create("Shared", None, track_ids=[SONG])
    try:
        detail = await bruno("GET", f"/playlists/{mine['id']}")
        assert [t["id"] for t in detail["tracks"]] == [SONG]
        assert (await bruno("GET", f"/albums/{album['id']}"))["tracks"][0]["id"] == SONG
        assert not (await sees(bruno))["songs"], "listening to it does not put it in the library"
    finally:
        pl.delete(mine["id"])


async def test_mixes_radio_and_smart_playlists_use_the_library(three):
    ana, bruno, _ = three
    for n in range(4):
        store(f"own-{n}", f"Zafiro {n}", who=ana)
    from datetime import datetime, timezone
    for person, expected in ((ana, True), (bruno, False)):
        account = {"id": person.id, "role": "user", "username": "x"}
        assert ("own-1" in mixes._load(account, datetime.now(timezone.utc))["tracks"]) is expected
        _, ranked, _ = autoplay.similar_tracks(account, "own-0", 50, set())
        assert any(r["id"].startswith("own-") for r in ranked) is expected
        rules = {"match": "all", "rules": [{"field": "artist", "op": "is", "value": ["Lucero Vidal"]}],
                 "sort": "title", "order": "asc", "limit": None}
        made = await person("POST", "/smart-playlists/preview", json={"rules": rules})
        assert (json.dumps(made).count("own-") > 0) is expected


async def test_who_added_it_is_for_friends_and_administrators(three, admin_token):
    ana, bruno, carla = three
    await befriend(ana, bruno)
    store(SONG, "Zafiro", who=ana)
    await ana("PUT", f"/library/songs/{SONG}/scope", json={"shared": True})
    names = [(await p("GET", f"/library/songs/{SONG}/scope"))["addedBy"] for p in three]
    assert [n and n["name"] for n in names] == ["Ana", "Ana", None]
    admin = Person(ana.client, "", admin_token)
    assert (await admin("GET", f"/library/songs/{SONG}/scope"))["addedBy"]["name"] == "Ana"


async def test_the_log(three, admin_token):
    ana, bruno, _ = three
    admin = Person(ana.client, "", admin_token)
    store(SONG, "Zafiro", who=ana)
    store(SONG, "Zafiro", who=bruno, source="spotify")
    await ana("PUT", f"/library/songs/{SONG}/scope", json={"shared": True})
    await ana("GET", "/admin/song-log", 403)
    log = await admin("GET", "/admin/song-log")
    assert [(e["user"]["name"], e["action"], e["source"]) for e in log["items"]] == [
        ("Ana", "shared", None), ("Bruno", "joined", "spotify"), ("Ana", "added", "youtube")]
    assert {(e["title"], e["exists"], e["scope"]) for e in log["items"]} == {("Zafiro", True, "everyone")}
    assert (await admin("GET", "/admin/song-log", params={"user": bruno.id}))["total"] == 1
    assert (await admin("GET", "/admin/song-log", params={"action": "added", "q": "zafi"}))["total"] == 1
    assert (await admin("GET", "/admin/song-log", params={"q": "nothing like it"}))["total"] == 0
    nova_db.hide_track(SONG, "x")
    ownership.forget_account(ana.id)
    log = await admin("GET", "/admin/song-log")
    assert [(e["user"] and e["user"]["name"], e["exists"], e["title"]) for e in log["items"]] == [
        (None, False, "Zafiro"), ("Bruno", False, "Zafiro"), (None, False, "Zafiro")]


async def test_merging_duplicates_loses_nobody(three):
    ana, bruno, carla = three
    store("own-a", "Zafiro", who=ana)
    store("own-b", "Zafiro", who=bruno)
    rows = [nova_db.get_track("own-a"), nova_db.get_track("own-b")]
    batch = cleanup._start_batch("x")
    cleanup._merge(rows, "own-a", batch, "x")
    try:
        assert (await sees(bruno))["songs"] and not (await sees(carla))["songs"]
    finally:
        assert not cleanup.undo(batch_id=batch)["failed"]
    songs = {p.id: [t["id"] for t in (await p("GET", "/library/songs", params=ALL))["items"] if t["id"].startswith("own-")] for p in three}
    assert songs == {ana.id: ["own-a"], bruno.id: ["own-b"], carla.id: []}


async def test_merging_with_one_of_everybody_makes_it_everybodys(three):
    ana, _, carla = three
    store("own-a", "Zafiro", who=ana)
    store("own-b", "Zafiro")
    batch = cleanup._start_batch("x")
    cleanup._merge([nova_db.get_track("own-a"), nova_db.get_track("own-b")], "own-a", batch, "x")
    assert (await sees(carla))["songs"]
    cleanup.undo(batch_id=batch)
    assert ownership._scope_row("own-a")["shared"] == 0


async def test_downloads_belong_to_whoever_started_them(three):
    import asyncio
    ana, *_ = three
    seen = []

    async def later():
        await asyncio.sleep(0)
        seen.append(ownership.adder())

    with ownership.adding_as(ana.id, "spotify"):
        task = asyncio.create_task(later())
    await task
    assert seen == [ownership.Adder(ana.id, "spotify")] and ownership.adder() is None


async def test_two_people_saving_one_video_share_the_file(three, monkeypatch):
    import asyncio
    from nocturne_api import spotify_import as si
    ana, bruno, carla = three
    downloads = []

    class Manager:
        download_queue: dict = {}

        async def download_youtube(self, url, title, artist):
            downloads.append(url)
            store(SONG, "Zafiro", who=type("P", (), {"id": ownership.adder().user_id}))
            self.download_queue["j"] = {"status": "done", "track_id": SONG}
            await asyncio.sleep(0.05)
            return "j"

    async def no_match(*_):
        return True

    monkeypatch.setattr(si, "get_download_manager", lambda: Manager())
    monkeypatch.setattr(routes_youtube, "spotify_enrich", no_match)
    meta = {"title": "Zafiro", "artist": "Lucero Vidal", "durationMs": 100_000}
    try:
        await asyncio.gather(*(routes_youtube.run_save(f"job_{p.id}", "vid00000001", meta, None, p.id) for p in (ana, bruno)))
        assert len(downloads) == 1
        assert (await sees(ana))["songs"] and (await sees(bruno))["songs"] and not (await sees(carla))["songs"]
    finally:
        with connect() as conn:
            conn.execute("DELETE FROM v1_yt_map WHERE video_id='vid00000001'")


async def test_other_apps_see_the_same_library(three):
    ana, bruno, _ = three
    main = FastAPI()
    subsonic.mount(main)
    store(SONG, "Zafiro", who=ana)
    for person, expected in ((ana, True), (bruno, False)):
        made = await person("POST", "/me/app-passwords", 201, json={"name": "test"})
        with connect() as conn:
            username = conn.execute("SELECT username FROM v1_accounts WHERE id=?", (person.id,)).fetchone()[0]
        params = {"u": username, "p": made["password"], "v": "1.16.1", "c": "test", "f": "json"}
        for path, extra in (("search3", {"query": "Zafiro"}), ("search3", {"query": "", "songCount": 500}), ("getRandomSongs", {"size": 500})):
            async with AsyncClient(transport=ASGITransport(app=main), base_url="http://testserver") as rest:
                r = await rest.get(f"/rest/{path}", params={**params, **extra})
            assert r.status_code == 200 and ("Zafiro" in r.text) is expected, (path, expected, r.text[:300])


def test_the_past_is_written_down_once(monkeypatch):
    with connect() as conn:
        conn.execute("DELETE FROM v1_song_log")
        conn.execute("DELETE FROM v1_jobs")
        user = conn.execute("SELECT id FROM v1_accounts LIMIT 1").fetchone()[0]
        conn.execute("INSERT INTO v1_jobs(id, kind, source, title, status, created_at, finished_at, created_by, track_ids)"
                     " VALUES ('past', 'youtube_save', 'v', 't', 'done', '2025-12-31T00:00:00+00:00', '2026-01-01T12:00:00+00:00', ?, ?)",
                     (user, json.dumps(["track001", "track002"])))
    assert ownership.write_down_the_past() == 1, "track002 was added later: that save only found it"
    assert ownership.write_down_the_past() == 0
    (entry,), total = ownership.log(0, 10)
    assert (total, entry["track_id"], entry["user_id"], entry["at"][:10]) == (1, "track001", user, "2026-01-01")
    with connect() as conn:
        conn.execute("DELETE FROM v1_song_log")
        conn.execute("DELETE FROM v1_jobs WHERE id='past'")


async def test_search_finds_open_playlists_but_not_the_private_songs_in_them(three):
    ana, bruno, _ = three
    store(SONG, "Zafiro", who=ana)
    made = await ana("POST", "/playlists", 201, json={"name": "Orilla secreta", "trackIds": [SONG]})
    try:
        assert not (await bruno("GET", "/search", params={"q": "Orilla secreta"}))["playlists"]
        await ana("PUT", f"/playlists/{made['id']}/open", json={"on": True})
        found = await bruno("GET", "/search", params={"q": "Orilla secreta"})
        assert [p["id"] for p in found["playlists"]] == [made["id"]]
        assert not (await sees(bruno))["search"]
        assert [t["id"] for t in (await bruno("GET", f"/playlists/{made['id']}"))["tracks"]] == [SONG]
    finally:
        await ana("DELETE", f"/playlists/{made['id']}", 204)
