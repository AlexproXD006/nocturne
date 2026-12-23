"""Asking Deezer (simulated) what the library doesn't say about its songs."""
from __future__ import annotations

import json
import threading
import time
from datetime import datetime, timedelta, timezone

import httpx
import pytest

import database as nova_db
from nocturne_api import catalog, catalog_sync as sync, config, ids, lifecycle
from nocturne_api.db import connect


class Deezer:
    """Just enough of the public API; anything it doesn't have answers "no data"."""

    def __init__(self):
        self.tracks: dict[str, dict] = {}    # isrc -> /track answer
        self.albums: dict[int, dict] = {}    # id -> /album answer
        self.listing: dict[int, list] = {}   # id -> /album/<id>/tracks
        self.found_tracks: list[dict] = []   # /search/track
        self.found_albums: list[dict] = []   # /search/album
        self.requests: list[httpx.Request] = []
        self.fail: list = []                 # answers or exceptions served before anything else

    def album(self, rid: int, title: str, artist: str, songs: list[tuple], **extra) -> None:
        self.albums[rid] = {"id": rid, "title": title, "artist": {"name": artist}, "record_type": "album",
                            "release_date": "2018-02-01", "nb_tracks": len(songs),
                            "genres": {"data": [{"name": "Pop"}]}, **extra}
        self.listing[rid] = [{"isrc": isrc, "disk_number": 1, "track_position": n, "title": name}
                             for n, (isrc, name) in enumerate(songs, 1)]

    def track(self, isrc: str, rid: int, explicit: bool = False) -> None:
        self.tracks[isrc] = {"explicit_lyrics": explicit,
                             "album": {"id": rid, "title": self.albums[rid]["title"]}}

    @property
    def paths(self) -> list[str]:
        return [r.url.path for r in self.requests]

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        if self.fail:
            answer = self.fail.pop(0)
            if isinstance(answer, Exception):
                raise answer
            return answer
        parts = request.url.path.strip("/").split("/")
        data = None
        if parts[0] == "track":
            data = self.tracks.get(parts[1].removeprefix("isrc:"))
        elif parts == ["search", "track"]:
            data = {"data": self.found_tracks}
        elif parts == ["search", "album"]:
            data = {"data": self.found_albums}
        elif len(parts) == 2:
            data = self.albums.get(int(parts[1]))
        elif int(parts[1]) in self.listing:
            data = {"data": self.listing[int(parts[1])]}
        return httpx.Response(200, json=data or {"error": {"code": 800}})


def add(tid: str, title: str, artist: str, album: str, isrc: str = "", duration: int = 200) -> None:
    with nova_db.connect() as conn:
        conn.execute("INSERT INTO tracks(id, title, artist, album, duration) VALUES (?,?,?,?,?)",
                     (tid, title, artist, album, duration))
    if isrc:
        with connect() as c:
            c.execute("INSERT INTO v1_spotify_track_map VALUES (?,?,'import','2026-01-01')", (f"sp-{tid}", tid))
            c.execute("INSERT INTO v1_spotify_track_meta(spotify_track_id, name, artists, album, isrc, updated_at)"
                      " VALUES (?,?,?,?,?,'2026-01-01')",
                      (f"sp-{tid}", title, json.dumps(artist.split(", ")), album, isrc))


def facts(tid: str) -> dict | None:
    with connect() as c:
        row = c.execute("SELECT * FROM v1_track_facts WHERE track_id=?", (tid,)).fetchone()
    return dict(row) if row else None


def _wipe() -> None:
    with nova_db.connect() as conn:
        conn.execute("DELETE FROM tracks WHERE id LIKE 'sync-%'")
    with connect() as c:
        c.execute("DELETE FROM v1_track_facts")
        c.execute("DELETE FROM v1_album_facts")
        c.execute("DELETE FROM v1_spotify_track_map WHERE track_id LIKE 'sync-%'")
        c.execute("DELETE FROM v1_spotify_track_meta WHERE spotify_track_id LIKE 'sp-sync-%'")
    with nova_db.connect() as conn:
        nova_db.bump_library_version(conn)


@pytest.fixture
def deezer(app, monkeypatch):
    fake = Deezer()
    monkeypatch.setattr(sync, "_TRANSPORT", httpx.MockTransport(fake))
    monkeypatch.setattr(sync, "MIN_INTERVAL_S", 0)
    monkeypatch.setattr(sync, "QUOTA_WAIT_S", 0)
    with connect() as c:
        entities = {r[0] for r in c.execute("SELECT id FROM v1_entities")}
    _wipe()
    try:
        yield fake
    finally:
        lifecycle.stop_event.clear()
        sync._wake.clear()
        _wipe()
        with connect() as c:
            new = [(r[0],) for r in c.execute("SELECT id FROM v1_entities") if r[0] not in entities]
            c.executemany("DELETE FROM v1_entities WHERE id=?", new)
        ids.reset_cache()


def test_by_isrc_and_known_albums_need_no_request(deezer):
    deezer.album(1, "Faro", "Sol", [("AA1", "Uno"), ("AA2", "Dos")], record_type="compile")
    deezer.track("AA1", 1, explicit=True)
    add("sync-1", "Uno", "Sol", "Faro", "AA1")
    add("sync-2", "Dos", "Sol", "Faro", "AA2")
    with nova_db.connect() as conn:
        library = [tuple(r) for r in conn.execute("SELECT * FROM tracks ORDER BY id")]
    version = nova_db.library_version()
    sync.sync_once()

    one, two = facts("sync-1"), facts("sync-2")
    assert (one["status"], one["album_id"], one["disc"], one["position"], one["explicit"]) == ("found", 1, 1, 1, 1)
    assert (two["status"], two["position"], two["released"], two["genres"]) == ("found", 2, "2018-02-01", '["Pop"]')
    assert [p for p in deezer.paths if "isrc:AA2" in p] == []
    assert deezer.paths.count("/album/1") == 1
    assert all(r.headers["user-agent"] == "Nocturne-Server" and r.headers["accept-language"] == "en"
               for r in deezer.requests)
    # Visible without a restart.
    assert nova_db.library_version() != version
    album = catalog.current().albums[catalog.current().songs["sync-1"].album_id]
    assert (album.type, album.year, album.total, album.songs) == ("compilation", 2018, 2, ("sync-1", "sync-2"))
    with nova_db.connect() as conn:
        assert [tuple(r) for r in conn.execute("SELECT * FROM tracks ORDER BY id")] == library

    asked = len(deezer.requests)
    sync.sync_once()
    assert len(deezer.requests) == asked and sync.pending() == []


def test_a_changed_title_is_looked_up_again_alone(deezer):
    add("sync-1", "Uno", "Sol", "Faro", "AA1")
    add("sync-2", "Dos", "Sol", "Faro", "AA2")
    sync.sync_once()
    with nova_db.connect() as conn:
        conn.execute("UPDATE tracks SET title='Uno bien' WHERE id='sync-1'")
    assert [p.track_id for p in sync.pending()] == ["sync-1"]


def test_misses_are_tried_again_after_a_month(deezer):
    add("sync-1", "Uno", "Sol", "Faro", "AA1")
    sync.sync_once()
    assert facts("sync-1")["status"] == "none"
    assert "sync-1" not in [p.track_id for p in sync.pending()]
    later = datetime.now(timezone.utc) + timedelta(days=31)
    assert "sync-1" in [p.track_id for p in sync.pending(later)]


def test_the_album_our_library_names_is_searched_when_another_one_comes(deezer):
    deezer.album(1, "Grandes éxitos", "Sol", [("AA1", "Uno")])
    deezer.album(2, "Faro", "Otra", [("AA1", "Uno")])
    deezer.album(3, "Faro", "Sol", [("ZZ9", "Nada")])
    deezer.album(4, "Faro", "Sol", [("XX0", "Intro"), ("AA1", "Uno")])
    deezer.track("AA1", 1)
    deezer.found_albums = [{"id": n, "title": "Faro", "artist": {"name": a}}
                           for n, a in ((2, "Otra"), (3, "Sol"), (4, "Sol"))]
    add("sync-1", "Uno", "Sol", "Faro", "AA1")
    sync.sync_once()
    assert (facts("sync-1")["album_id"], facts("sync-1")["position"]) == (4, 2)
    assert "/album/2/tracks" not in deezer.paths  # another artist's


def test_a_deluxe_edition_is_the_same_album(deezer):
    deezer.album(1, "Faro (Deluxe Edition)", "Sol", [("AA1", "Uno")])
    deezer.track("AA1", 1)
    add("sync-1", "Uno", "Sol", "Faro", "AA1")
    sync.sync_once()
    assert facts("sync-1")["album_id"] == 1 and "/search/album" not in deezer.paths


def test_no_album_that_fits_keeps_date_and_genres(deezer):
    deezer.album(1, "Recopilatorio", "Sol", [("AA1", "Uno"), ("AA2", "Dos")])
    deezer.track("AA1", 1)
    deezer.track("AA2", 1)
    add("sync-1", "Uno", "Sol", "Faro", "AA1")
    add("sync-2", "Dos", "Sol", "", "AA2")  # no album in the library: none is invented
    sync.sync_once()
    for tid in ("sync-1", "sync-2"):
        found = facts(tid)
        assert (found["status"], found["album_id"], found["released"], found["genres"]) \
            == ("no_album", None, "2018-02-01", '["Pop"]')
    with connect() as c:
        assert c.execute("SELECT COUNT(*) FROM v1_album_facts").fetchone()[0] == 0


@pytest.mark.parametrize("duration, status", [(203, "found"), (204, "none")])
def test_without_isrc_the_search_must_match_the_length_too(deezer, duration, status):
    deezer.album(1, "Faro", "Sol", [("AA1", "Uno")])
    deezer.found_tracks = [{"title": "Uno", "duration": duration, "artist": {"name": "Sol"},
                            "album": {"id": 1, "title": "Faro"}}]
    add("sync-1", "Uno", "Sol", "Faro", duration=200)
    sync.sync_once()
    assert facts("sync-1")["status"] == status
    query = next(r.url.params["q"] for r in deezer.requests if r.url.path == "/search/track"
                 and "Sol" in r.url.params["q"])
    assert query == 'artist:"Sol" track:"Uno"'


def test_too_many_requests_waits_and_asks_again(deezer):
    deezer.album(1, "Faro", "Sol", [("AA1", "Uno")])
    deezer.track("AA1", 1)
    add("sync-1", "Uno", "Sol", "Faro", "AA1")
    deezer.fail = [httpx.Response(200, json={"error": {"code": 4}})] * sync.QUOTA_RETRIES
    sync.sync_once()
    assert facts("sync-1")["status"] == "found"


@pytest.mark.parametrize("failure", [
    [httpx.ConnectError("down")], [httpx.Response(502)], [httpx.Response(200, text="<html>")],
    [httpx.Response(200, json={"error": {"code": 700}})],
    [httpx.Response(200, json={"error": {"code": 4}})] * (sync.QUOTA_RETRIES + 1),
])
def test_a_failure_stores_nothing_and_is_tried_again(deezer, failure):
    add("sync-1", "Uno", "Sol", "Faro", "AA1")
    deezer.fail = list(failure)
    with pytest.raises(sync.Unavailable):
        sync.sync_once()
    assert facts("sync-1") is None and not sync._running.is_set()
    sync.sync_once()
    assert facts("sync-1")["status"] == "none"


def test_known_albums_say_which_songs_are_explicit(deezer):
    deezer.album(1, "Faro", "Sol", [("AA1", "Uno"), ("AA2", "Dos")])
    deezer.listing[1][1]["explicit_lyrics"] = True
    deezer.track("AA1", 1)
    add("sync-1", "Uno", "Sol", "Faro", "AA1")
    add("sync-2", "Dos", "Sol", "Faro", "AA2")
    sync.sync_once()
    assert facts("sync-2")["explicit"] == 1
    # A list stored with four values says nothing.
    with connect() as c:
        c.execute("UPDATE v1_album_facts SET tracks=?", (json.dumps([["AA2", 1, 2, "Dos"]]),))
        c.execute("DELETE FROM v1_track_facts WHERE track_id='sync-2'")
    sync.sync_once()
    assert (facts("sync-2")["position"], facts("sync-2")["explicit"]) == (2, None)


def test_an_isrc_deezer_does_not_know_is_searched_by_title(deezer):
    deezer.album(1, "Faro", "Sol", [("AA1", "Uno")])
    deezer.found_tracks = [{"title": "Uno", "duration": 200, "artist": {"name": "Sol"},
                            "album": {"id": 1, "title": "Faro"}}]
    add("sync-1", "Uno", "Sol", "Faro", "ZZ0")
    sync.sync_once()
    assert facts("sync-1")["status"] == "found"
    assert deezer.paths[:2] == ["/track/isrc:ZZ0", "/search/track"]


def _until(condition) -> bool:
    deadline = time.monotonic() + 5
    while not condition() and time.monotonic() < deadline:
        time.sleep(0.01)
    return bool(condition())


def test_the_thread_looks_again_when_spotify_data_arrives_after_the_song(deezer, monkeypatch):
    deezer.album(1, "Faro", "Sol", [("AA1", "Uno")])
    deezer.track("AA1", 1)
    add("sync-1", "Uno", "Sol", "Faro")
    add("sync-2", "Dos", "Tierra, Viento", "")
    monkeypatch.setattr(sync, "START_DELAY_S", 0)
    monkeypatch.setattr(sync, "CHECK_EVERY_S", 0.01)
    thread = threading.Thread(target=sync._run, daemon=True)
    thread.start()
    try:
        assert _until(lambda: facts("sync-1") and facts("sync-2") and not sync._running.is_set())
        assert catalog.current().songs["sync-2"].artists == ("Tierra", "Viento")
        with connect() as c:
            for tid, title, names, isrc in (("sync-1", "Uno", ["Sol"], "AA1"),
                                            ("sync-2", "Dos", ["Tierra, Viento"], None)):
                c.execute("INSERT INTO v1_spotify_track_map VALUES (?,?,'import','2026-01-01')", (f"sp-{tid}", tid))
                c.execute("INSERT INTO v1_spotify_track_meta(spotify_track_id, name, artists, isrc, updated_at)"
                          " VALUES (?,?,?,?,'2026-06-01')", (f"sp-{tid}", title, json.dumps(names), isrc))
        assert _until(lambda: (facts("sync-1") or {}).get("status") == "found")
        assert _until(lambda: catalog.current().songs["sync-2"].artists == ("Tierra, Viento",))
    finally:
        lifecycle.stop_event.set()
        thread.join(5)
    assert not thread.is_alive()


def test_the_thread_tries_again_after_a_failure(deezer, monkeypatch):
    rounds, done = [], threading.Event()

    def once():
        rounds.append(1)
        if len(rounds) == 1:
            raise sync.Unavailable("down")
        done.set()

    monkeypatch.setattr(sync, "sync_once", once)
    monkeypatch.setattr(sync, "START_DELAY_S", 0)
    monkeypatch.setattr(sync, "BACKOFF_S", 0.01)
    thread = threading.Thread(target=sync._run, daemon=True)
    thread.start()
    assert done.wait(5)
    lifecycle.stop_event.set()
    thread.join(1)
    assert not thread.is_alive() and len(rounds) == 2


def test_stopping_half_way_leaves_at_once(deezer, monkeypatch):
    monkeypatch.setattr(sync, "QUOTA_WAIT_S", 30)
    add("sync-1", "Uno", "Sol", "Faro", "AA1")
    deezer.fail = [httpx.Response(200, json={"error": {"code": 4}})]
    outcome: list = []

    def run():
        try:
            sync.sync_once()
        except sync.Stopped:
            outcome.append("stopped")

    thread = threading.Thread(target=run, daemon=True)
    thread.start()
    deadline = time.monotonic() + 5
    while not deezer.requests and time.monotonic() < deadline:
        time.sleep(0.01)
    started = time.monotonic()
    lifecycle.stop_event.set()
    thread.join(5)
    assert outcome == ["stopped"] and time.monotonic() - started < 1
    assert facts("sync-1") is None


def test_it_does_not_start_in_tests_or_when_turned_off(monkeypatch):
    sync.start()
    monkeypatch.setattr(config, "_TESTING", False)
    monkeypatch.setattr(config, "CATALOG_ONLINE", False)
    sync.start()
    assert sync._thread is None
