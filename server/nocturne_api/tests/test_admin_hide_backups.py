"""Hiding songs, rescanning, and backups of both databases. Music files are never touched."""
from __future__ import annotations

import asyncio
import json
import shutil
import sqlite3
import stat
from collections import namedtuple
from datetime import datetime, timedelta, timezone

import pytest

import database as nova_db
import downloader as nova_dl
from nocturne_api import backups, config, lifecycle, youtube
from nocturne_api import db as nocturne_db


def _snapshot(music):
    return {p.relative_to(music): p.read_bytes() for p in music.rglob("*.mp3")}


@pytest.fixture
def music(tmp_path, monkeypatch):
    """Own music folder and databases, so restores never reach the shared test data."""
    root = tmp_path / "music"
    (root / "album").mkdir(parents=True)
    for name in ("a", "b", "c"):
        (root / "album" / f"{name}.mp3").write_bytes(f"audio-{name}".encode())
    monkeypatch.setattr(nova_db, "DB_PATH", str(root / "library.db"))
    monkeypatch.setattr(nova_db, "_BACKUPS_DIR", str(root / ".backups"))
    monkeypatch.setattr(config, "DB_PATH", str(root / "nocturne.db"))
    monkeypatch.setattr(config, "MUSIC_ROOT", str(root))
    monkeypatch.setattr(nova_dl, "search_lyrics", lambda artist, title: None)
    nova_db.init_db()
    nocturne_db.migrate()
    before = _snapshot(root)
    yield root
    assert _snapshot(root) == before


def _path(music, name):
    return str((music / "album" / f"{name}.mp3").resolve())


def _add(music, name, track_id=None):
    nova_db.upsert_track({"id": track_id or name, "title": name.upper(), "artist": "Band",
                          "album": "Record", "duration": 60, "file_path": _path(music, name)})


def _ids():
    return sorted(t["id"] for t in nova_db.get_all_tracks())


def _entries(playlist_id):
    return [t for _e, t in nova_db.get_playlist_entries(playlist_id)]


def _folders(music, kind):
    return sorted(p.name for p in (music / ".backups").glob(f"{kind}-*"))


def _age_backup(music, backup_id, hours):
    made = datetime.now(timezone.utc) - timedelta(hours=hours)
    (music / ".backups" / backup_id).rename(music / ".backups" / f"auto-{made:%Y%m%d-%H%M%S}")


async def _login(client, username, password="secret-password-1", role="admin"):
    from nocturne_api.auth import create_account
    with nocturne_db.connect() as conn:
        exists = conn.execute("SELECT 1 FROM v1_accounts WHERE username=?", (username,)).fetchone()
    if not exists:
        create_account(username, password, role=role)
    r = await client.post("/auth/login", json={"username": username, "password": password})
    assert r.status_code == 200
    return r.json()


@pytest.fixture
async def auth(client, music):
    session = await _login(client, "keeper")
    return {"Authorization": f"Bearer {session['accessToken']}"}


async def _finished(client, auth, job):
    for _ in range(1000):
        jobs = (await client.get("/admin/jobs", headers=auth)).json()["jobs"]
        found = next(j for j in jobs if j["id"] == job["id"])
        if found["status"] not in ("queued", "running"):
            return found
        await asyncio.sleep(0.01)
    raise AssertionError("job did not finish")


async def _restore(client, auth, backup_id, parts=None):
    body = {"confirm": True, **({"parts": parts} if parts else {})}
    r = await client.post(f"/admin/backups/{backup_id}/restore", headers=auth, json=body)
    assert r.status_code == 202, r.text
    return await _finished(client, auth, r.json())


# ── Hiding ────────────────────────────────────────────────────────────────────

async def test_hidden_song_stays_hidden_and_comes_back_in_its_places(client, auth, music):
    for name in ("a", "b", "c"):
        _add(music, name)
    mix = nova_db.create_playlist("Mix")["id"]
    for tid in ("a", "b", "c", "b"):
        nova_db.add_track_to_playlist(mix, tid, allow_duplicates=True)
    gone = nova_db.create_playlist("Gone")["id"]
    nova_db.add_track_to_playlist(gone, "b")
    nova_db.update_track_play_count("b")
    original = nova_db.get_track("b")

    assert (await client.delete("/admin/tracks/b", headers=auth)).status_code == 204
    assert (await client.delete("/admin/tracks/b", headers=auth)).status_code == 404
    assert _ids() == ["a", "c"] and _entries(mix) == ["a", "c"]
    assert nova_dl.scan_and_upsert(str(music)) == []
    page = (await client.get("/admin/library/hidden", headers=auth)).json()
    assert page["total"] == 1 and page["items"][0]["id"] == "b" and page["items"][0]["hiddenAt"]

    nova_db.delete_playlist(gone)
    with nova_db.connect() as conn:
        conn.execute("ALTER TABLE tracks ADD COLUMN later TEXT DEFAULT 'new'")
    r = await client.post("/admin/library/hidden/b/restore", headers=auth)
    assert r.status_code == 200 and r.json()["id"] == "b"
    assert _entries(mix) == ["a", "b", "c", "b"]
    assert nova_db.get_track("b") == {**original, "later": "new"}
    assert nova_db.get_hidden_tracks(0, 10) == ([], 0)


def test_restored_entries_go_to_the_end_of_a_shorter_list(music):
    for name in ("a", "b", "c"):
        _add(music, name)
    mix = nova_db.create_playlist("Mix")["id"]
    for tid in ("a", "c", "b"):
        nova_db.add_track_to_playlist(mix, tid)
    nova_db.hide_track("b", None)
    nova_db.remove_track_from_playlist(mix, "c")
    nova_db.unhide_track("b")
    assert _entries(mix) == ["a", "b"]


async def test_downloading_a_hidden_song_again_brings_it_back(client, auth, music):
    _add(music, "a")
    nova_db.hide_track("a", None)
    _add(music, "a")
    assert _ids() == ["a"] and nova_db.get_hidden_tracks(0, 10)[1] == 0


def test_adding_a_hidden_song_again_keeps_lists_place_and_count(music):
    for name in ("a", "b", "c"):
        _add(music, name)
    mix = nova_db.create_playlist("Mix")["id"]
    for tid in ("a", "b", "c"):
        nova_db.add_track_to_playlist(mix, tid)
    nova_db.update_track_play_count("b")
    original = nova_db.get_track("b")
    nova_db.hide_track("b", None)

    nova_db.upsert_track({"id": "b", "title": "New title", "artist": "Band", "album": "Record",
                          "duration": 61, "file_path": _path(music, "b")})

    assert _entries(mix) == ["a", "b", "c"]
    assert nova_db.get_track("b") == {**original, "title": "New title", "duration": 61}
    assert nova_db.get_hidden_tracks(0, 10) == ([], 0)


def test_the_same_file_under_another_id_replaces_the_hidden_song(music):
    _add(music, "a")
    nova_db.hide_track("a", None)
    _add(music, "a", track_id="other")
    assert _ids() == ["other"] and nova_db.get_hidden_tracks(0, 10) == ([], 0)


async def test_a_hidden_song_keeps_its_artwork_but_not_its_audio(client, auth, music):
    from nocturne_api.media import sign_stream_url

    cover = music / "cover.jpg"
    cover.write_bytes(b"\xff\xd8\xff-cover")
    nova_db.upsert_track({"id": "a", "title": "A", "file_path": _path(music, "a"), "cover_path": str(cover)})
    nova_db.hide_track("a", None)

    item = (await client.get("/admin/library/hidden", headers=auth)).json()["items"][0]
    art = await client.get(item["artwork"][0]["url"].split("/v1", 1)[1])
    assert art.status_code == 200 and art.headers["content-type"].startswith("image/")
    stream_url, _expires = sign_stream_url("a")
    assert (await client.get(stream_url.split("/v1", 1)[1])).status_code == 404


async def test_restore_hidden_errors(client, auth, music):
    r = await client.post("/admin/library/hidden/nope/restore", headers=auth)
    assert r.status_code == 404
    nova_db.upsert_track({"id": "lost", "title": "Lost", "file_path": str(music / "album" / "lost.mp3")})
    nova_db.hide_track("lost", None)
    r = await client.post("/admin/library/hidden/lost/restore", headers=auth)
    assert r.status_code == 409 and r.json()["code"] == "file_missing"
    assert nova_db.get_hidden_track("lost")


# ── Scanning ──────────────────────────────────────────────────────────────────

def test_a_broken_file_does_not_stop_the_scan(music, monkeypatch):
    read = nova_dl._read_tags

    def broken(path):
        if path.endswith("b.mp3"):
            raise ValueError("broken")
        return read(path)

    monkeypatch.setattr(nova_dl, "_read_tags", broken)
    (music / "album" / "d.temp.opus").write_bytes(b"partial")
    errors, seen = [], []
    added = nova_dl.scan_and_upsert(str(music), on_progress=lambda d, t: seen.append((d, t)), errors=errors)
    assert sorted(t["title"] for t in added) == ["a", "c"]
    assert errors == [_path(music, "b")]
    assert seen == [(1, 3), (2, 3), (3, 3)]


def test_scan_skips_songs_known_by_path(music):
    _add(music, "a", track_id="old-id")
    assert sorted(t["title"] for t in nova_dl.scan_and_upsert(str(music))) == ["b", "c"]
    assert nova_dl.scan_and_upsert(str(music)) == []


async def test_rescan_job_reports_what_it_found(client, auth, music):
    nova_db.upsert_track({"id": "lost", "title": "Lost", "file_path": str(music / "album" / "lost.mp3")})
    r = await client.post("/admin/library/rescan", headers=auth)
    assert r.status_code == 201
    job = await _finished(client, auth, r.json())
    assert job["status"] == "done", job
    assert job["message"] == "New: 3 · Errors: 0 · Missing: 1"
    assert len(job["trackIds"]) == 3 and "lost" in _ids()


async def test_a_second_rescan_at_once_is_refused(client, auth, music, monkeypatch):
    import threading
    release = threading.Event()

    def slow(*args, **kwargs):
        release.wait(5)
        return []

    monkeypatch.setattr(nova_dl, "scan_and_upsert", slow)
    first = await client.post("/admin/library/rescan", headers=auth)
    second = await client.post("/admin/library/rescan", headers=auth)
    release.set()
    assert first.status_code == 201 and second.status_code == 409
    assert (await _finished(client, auth, first.json()))["status"] == "done"
    third = await client.post("/admin/library/rescan", headers=auth)
    assert third.status_code == 201
    await _finished(client, auth, third.json())


# ── Backups ───────────────────────────────────────────────────────────────────

async def test_listening_makes_no_backup(client, auth, music):
    _add(music, "a")
    shutil.rmtree(music / ".backups")
    for i in range(30):
        r = await client.post("/tracks/a/played", headers=auth, json={"playId": f"play-{i:04}", "playedSeconds": 40})
        assert r.status_code == 204
    assert nova_db.get_track("a")["play_count"] == 30
    assert not (music / ".backups").exists()


def test_automatic_backup_at_most_every_12_hours(music):
    nova_db.create_playlist("one")
    nova_db.create_playlist("two")
    [first] = _folders(music, "auto")
    _age_backup(music, first, 11)
    assert nova_db._backup_before_write() is None
    _age_backup(music, _folders(music, "auto")[0], 13)
    assert nova_db._backup_before_write()
    assert len(_folders(music, "auto")) == 2
    assert nova_db._backup_before_write(force=True)
    assert len(_folders(music, "auto")) == 3


def test_rotation_never_takes_manual_backups(music):
    _add(music, "a")
    manual = backups.create()
    for _ in range(50):
        nova_db.create_playlist("x")
        nova_db._backup_before_write(force=True)
        backups.create("before-restore")
    assert len(_folders(music, "auto")) == 10
    assert len(_folders(music, "before-restore")) == 5
    assert _folders(music, "manual") == [manual]


def test_a_backup_is_complete_private_and_listed(music):
    _add(music, "a")
    backup_id = backups.create()
    folder = music / ".backups" / backup_id
    assert stat.S_IMODE(folder.stat().st_mode) == 0o700
    assert sorted(p.name for p in folder.iterdir()) == ["library.db", "meta.json", "nocturne.db"]
    assert {stat.S_IMODE(p.stat().st_mode) for p in folder.iterdir()} == {0o600}
    meta = json.loads((folder / "meta.json").read_text())
    assert set(meta) == {"kind", "createdAt", "version", "tracks", "accounts", "sizes"}
    listed = next(b for b in backups.list_backups() if b["id"] == backup_id)
    assert listed["kind"] == "manual" and listed["tracks"] == 1 and listed["parts"] == ["library", "nocturne"]


@pytest.mark.parametrize("parts", [None, ["library"], ["nocturne"]])
async def test_restore_brings_back_the_chosen_parts_and_keeps_sessions(client, auth, music, parts):
    _add(music, "a")
    other = await _login(client, "guest", role="user")
    backup_id = backups.create()
    _add(music, "b")
    later = await _login(client, "newcomer", role="user")
    session = await _login(client, "keeper")
    with nocturne_db.connect() as conn:
        conn.execute("UPDATE v1_accounts SET display_name='Changed' WHERE username='guest'")
    version = nova_db.library_version()

    job = await _restore(client, auth, backup_id, parts)
    assert job["status"] == "done", job

    library, accounts = parts != ["nocturne"], parts != ["library"]
    assert _ids() == (["a"] if library else ["a", "b"])
    with nocturne_db.connect() as conn:
        names = dict(conn.execute("SELECT username, display_name FROM v1_accounts").fetchall())
    assert ("newcomer" in names) is not accounts
    assert (names["guest"] == "Changed") is not accounts
    assert nova_db.library_version().split(".")[0] != version.split(".")[0]
    for tokens in (session, other):
        r = await client.post("/auth/refresh", json={"refreshToken": tokens["refreshToken"]})
        assert r.status_code == 200, r.text
    r = await client.post("/auth/refresh", json={"refreshToken": later["refreshToken"]})
    assert r.status_code == (401 if accounts else 200)
    assert len(_folders(music, "before-restore")) == 1


async def test_a_damaged_backup_changes_nothing(client, auth, music):
    _add(music, "a")
    backup_id = backups.create()
    (music / ".backups" / backup_id / "nocturne.db").write_bytes(b"not a database")
    _add(music, "b")
    job = await _restore(client, auth, backup_id)
    assert job["status"] == "failed" and "damaged" in job["error"]
    assert _ids() == ["a", "b"] and _folders(music, "before-restore") == []


async def test_a_restore_that_fails_half_way_is_undone(client, auth, music, monkeypatch):
    _add(music, "a")
    backup_id = backups.create()
    _add(music, "b")
    init_db, calls = nova_db.init_db, []

    def failing_once():
        calls.append(1)
        if len(calls) == 1:   # both databases are already overwritten by now
            raise RuntimeError("disk on fire")
        init_db()

    with nocturne_db.connect() as conn:
        conn.execute("UPDATE v1_accounts SET display_name='Now'")
    monkeypatch.setattr(nova_db, "init_db", failing_once)
    job = await _restore(client, auth, backup_id)
    assert job["status"] == "failed" and "disk on fire" in job["error"]
    assert _ids() == ["a", "b"] and len(calls) == 2
    with nocturne_db.connect() as conn:
        assert conn.execute("SELECT display_name FROM v1_accounts").fetchone()[0] == "Now"
    assert not backups.restore_in_progress()


async def test_restores_a_library_backup_from_an_older_version(client, auth, music):
    root = music / ".backups"
    root.mkdir(exist_ok=True)
    conn = sqlite3.connect(root / "backup_20200101_000000.db")
    conn.executescript("""
        CREATE TABLE tracks (id TEXT PRIMARY KEY, title TEXT, artist TEXT, album TEXT, duration INTEGER,
                             file_path TEXT, cover_path TEXT, added_at TEXT);
        CREATE TABLE playlists (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT);
        CREATE TABLE playlist_tracks (playlist_id TEXT, track_id TEXT, position INTEGER,
                                      PRIMARY KEY (playlist_id, track_id));
        INSERT INTO tracks(id, title) VALUES ('old', 'Old');
        INSERT INTO playlists VALUES ('p', 'P', NULL);
        INSERT INTO playlist_tracks VALUES ('p', 'old', 0);
    """)
    conn.close()
    listed = (await client.get("/admin/backups", headers=auth)).json()["backups"]
    legacy = next(b for b in listed if b["kind"] == "legacy")
    assert legacy["parts"] == ["library"] and legacy["tracks"] == 1 and legacy["accounts"] is None
    r = await client.post(f"/admin/backups/{legacy['id']}/restore", headers=auth,
                          json={"confirm": True, "parts": ["nocturne"]})
    assert r.status_code == 400

    job = await _restore(client, auth, legacy["id"])
    assert job["status"] == "done", job
    assert _ids() == ["old"] and _entries("p") == ["old"]
    assert nova_db.get_track("old")["play_count"] == 0
    assert nova_db.get_hidden_tracks(0, 10) == ([], 0)
    assert (root / "backup_20200101_000000.db").is_file()


@pytest.mark.parametrize("bad", ["..%2F..%2Flibrary", "..", "manual-../x", "library", "manual-20200101-000000"])
async def test_backup_ids_cannot_leave_the_backups_folder(client, auth, music, bad):
    r = await client.post(f"/admin/backups/{bad}/restore", headers=auth, json={"confirm": True})
    assert r.status_code in (404, 405)
    with pytest.raises(backups.BackupError):
        backups.restore("../library")


async def test_no_room_for_a_backup(client, auth, music, monkeypatch):
    usage = namedtuple("usage", "total used free")
    monkeypatch.setattr(backups.shutil, "disk_usage", lambda path: usage(1, 1, 0))
    r = await client.post("/admin/backups", headers=auth)
    job = await _finished(client, auth, r.json())
    assert job["status"] == "failed" and "disk space" in job["error"]
    assert list((music / ".backups").iterdir()) == []


async def test_delete_only_manual_backups(client, auth, music):
    manual = backups.create()
    before = backups.create("before-restore")

    async def delete(backup_id, body):
        return await client.request("DELETE", f"/admin/backups/{backup_id}", headers=auth, json=body)

    assert (await delete(manual, {})).status_code == 400
    assert (await delete(before, {"confirm": True})).status_code == 409
    assert (await delete(manual, {"confirm": True})).status_code == 204
    assert (await delete(manual, {"confirm": True})).status_code == 404
    assert _folders(music, "manual") == []


async def test_nothing_else_runs_during_a_restore(client, auth, music):
    manual = backups.create()
    assert backups.begin_restore()
    try:
        assert (await client.post("/admin/backups", headers=auth)).status_code == 409
        r = await client.post(f"/admin/backups/{manual}/restore", headers=auth, json={"confirm": True})
        assert r.status_code == 409
        assert nova_db._backup_before_write(force=True) is None
    finally:
        backups.end_restore()


async def test_a_restore_that_ends_between_the_check_and_the_lock(client, auth, music, monkeypatch):
    manual = backups.create()
    # The other restore held the lock a moment ago and is gone by the time anyone looks again.
    monkeypatch.setattr(backups, "begin_restore", lambda: False)
    r = await client.post(f"/admin/backups/{manual}/restore", headers=auth, json={"confirm": True})
    assert r.status_code == 409 and r.json()["code"] == "conflict"
    assert not backups.restore_in_progress()
    jobs = (await client.get("/admin/jobs", headers=auth)).json()["jobs"]
    assert not [j for j in jobs if j["title"] == f"Restore {manual}"]


def test_a_stopping_server_neither_copies_nor_restores(music, monkeypatch):
    _add(music, "a")
    manual = backups.create()
    _add(music, "b")
    before = _folders(music, "*")
    stopping = type(lifecycle.stop_event)()
    stopping.set()
    monkeypatch.setattr(lifecycle, "stop_event", stopping)

    assert backups.auto(force=True) is None
    with pytest.raises(backups.BackupError, match="stopping"):
        backups.restore(manual)
    assert _ids() == ["a", "b"] and _folders(music, "*") == before


async def test_a_restore_forgets_cached_library_data(client, auth, music, monkeypatch):
    monkeypatch.setattr(youtube, "_artists_cache", (0.0, frozenset()))
    _add(music, "a")
    backup_id = backups.create()
    nova_db.upsert_track({"id": "z", "title": "Zeppelin", "artist": "Newcomer", "file_path": _path(music, "b")})

    async def found():
        r = await client.get("/search", headers=auth, params={"q": "zeppelin"})
        return [t["id"] for t in r.json()["tracks"]], r.json()["artists"]

    tracks, artists = await found()
    assert tracks == ["z"] and youtube.known_artists() == {"band", "newcomer"}
    assert (await _restore(client, auth, backup_id))["status"] == "done"
    assert await found() == ([], []) and youtube.known_artists() == {"band"}
    r = await client.get("/search", headers=auth, params={"q": "newcomer"})
    assert r.json()["artists"] == []


async def test_music_files_survive_everything(client, auth, music):
    original = _snapshot(music)
    nova_dl.scan_and_upsert(str(music))
    victim = _ids()[0]
    backup_id = backups.create()
    await client.delete(f"/admin/tracks/{victim}", headers=auth)
    await _finished(client, auth, (await client.post("/admin/library/rescan", headers=auth)).json())
    assert (await _restore(client, auth, backup_id))["status"] == "done"
    nova_db.hide_track(victim, None)
    nova_db.unhide_track(victim)
    await client.request("DELETE", f"/admin/backups/{backup_id}", headers=auth, json={"confirm": True})
    assert len(original) == 3 and _snapshot(music) == original
