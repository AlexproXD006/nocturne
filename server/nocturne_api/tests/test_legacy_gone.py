"""The NOVA-era API is gone: nothing answers on /api, /ws, /docs or /openapi.json."""
from __future__ import annotations

import os
import sqlite3
import subprocess
import sys
import time
from pathlib import Path

import httpx
import pytest

import database
from nocturne_api.tests.test_graceful_stop import _free_port

_SERVER_ROOT = Path(__file__).resolve().parents[2]
_USER, _PASSWORD = "legacyadmin", "legacyadmin12345!"

# The tables the old NOVA schema created, one row each (no foreign keys: it is an old file).
_OLD_TABLES = """
CREATE TABLE smart_playlists (id TEXT PRIMARY KEY, name TEXT NOT NULL, rules TEXT NOT NULL,
                              limit_count INTEGER DEFAULT 50, created_at TEXT);
CREATE TABLE users (id TEXT PRIMARY KEY, username TEXT UNIQUE NOT NULL, display_name TEXT,
                    avatar_url TEXT, bio TEXT, created_at TEXT);
CREATE TABLE follows (follower_id TEXT NOT NULL, following_id TEXT NOT NULL, created_at TEXT,
                      PRIMARY KEY (follower_id, following_id));
CREATE TABLE activities (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, action_type TEXT NOT NULL,
                         track_id TEXT, playlist_id TEXT, created_at TEXT, metadata_json TEXT);
CREATE TABLE playlist_collaborators (playlist_id TEXT NOT NULL, user_id TEXT NOT NULL,
                                     role TEXT DEFAULT 'editor', invited_at TEXT,
                                     PRIMARY KEY (playlist_id, user_id));
CREATE TABLE listening_sessions (user_id TEXT NOT NULL, track_id TEXT NOT NULL,
                                 started_at TEXT NOT NULL, expires_at TEXT NOT NULL,
                                 PRIMARY KEY (user_id));
CREATE TABLE share_links (code TEXT PRIMARY KEY, user_id TEXT, playlist_id TEXT, track_id TEXT,
                          created_at TEXT, expires_at TEXT);
INSERT INTO smart_playlists VALUES ('sp1', 'Old', '[]', 50, '2026-01-01');
INSERT INTO users VALUES ('u1', 'old-user', 'Old User', NULL, NULL, '2026-01-01');
INSERT INTO follows VALUES ('u1', 'u1', '2026-01-01');
INSERT INTO activities VALUES ('a1', 'u1', 'play', NULL, NULL, '2026-01-01', NULL);
INSERT INTO playlist_collaborators VALUES ('p1', 'u1', 'editor', '2026-01-01');
INSERT INTO listening_sessions VALUES ('u1', 't1', '2026-01-01', '2026-01-02');
INSERT INTO share_links VALUES ('abc', 'u1', NULL, NULL, '2026-01-01', '2026-02-01');
"""
_OLD_COUNTS = {
    "smart_playlists": 1, "users": 1, "follows": 1, "activities": 1,
    "playlist_collaborators": 1, "listening_sessions": 1, "share_links": 1,
}


@pytest.fixture
async def legacy_app():
    import main
    return main.app


@pytest.mark.parametrize("method, path", [
    ("GET", "/api/library"),
    ("DELETE", "/api/library/x"),
    ("GET", "/api/stream/x"),
    ("GET", "/docs"),
    ("GET", "/openapi.json"),
])
async def test_legacy_routes_are_not_found(legacy_app, method, path):
    transport = httpx.ASGITransport(app=legacy_app)
    async with httpx.AsyncClient(transport=transport, base_url="http://testserver") as client:
        response = await client.request(method, path)
    assert response.status_code == 404


def test_download_manager_is_still_importable():
    from main import download_manager

    assert download_manager is not None


def test_init_db_on_an_old_database_deletes_no_rows(tmp_path, monkeypatch):
    old_db = str(tmp_path / "library.db")
    monkeypatch.setattr(database, "DB_PATH", old_db)
    with sqlite3.connect(old_db) as conn:
        conn.executescript(_OLD_TABLES)

    database.init_db()

    with sqlite3.connect(old_db) as conn:
        for table, expected in _OLD_COUNTS.items():
            count = conn.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]
            assert count == expected, table


def test_init_db_on_a_new_database_creates_no_legacy_tables(tmp_path, monkeypatch):
    new_db = str(tmp_path / "library.db")
    monkeypatch.setattr(database, "DB_PATH", new_db)

    database.init_db()

    with sqlite3.connect(new_db) as conn:
        tables = {row[0] for row in conn.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
    assert {"tracks", "playlists", "playlist_tracks", "hidden_tracks"} <= tables
    assert tables.isdisjoint(_OLD_COUNTS)

def test_real_server_starts_and_serves_v1_and_the_app(tmp_path):
    (tmp_path / "music").mkdir()
    web = tmp_path / "web"
    web.mkdir()
    (web / "index.html").write_text("<!doctype html><title>Nocturne</title>")
    env = {
        **os.environ,
        "PYTHONDONTWRITEBYTECODE": "1",
        "PYTHONPATH": str(tmp_path),
        "MUSIC_DIR": str(tmp_path / "music"),
        "NOCTURNE_DB_PATH": str(tmp_path / "nocturne.db"),
        "NOCTURNE_DATA_DIR": str(tmp_path / "data"),
        "NOCTURNE_WEB_DIR": str(web),
        "NOCTURNE_LANDING_DIR": str(tmp_path / "missing"),
        "NOCTURNE_DOWNLOADS_DIR": str(tmp_path / "missing"),
        "NOCTURNE_ADMIN_USER": _USER,
        "NOCTURNE_ADMIN_PASS": _PASSWORD,
    }
    port = _free_port()
    base = f"http://127.0.0.1:{port}"
    log = tmp_path / "server.log"
    with log.open("w") as out:
        process = subprocess.Popen(
            [sys.executable, "-m", "uvicorn", "main:app", "--host", "127.0.0.1", "--port", str(port)],
            cwd=_SERVER_ROOT / "backend", env=env, stdout=out, stderr=subprocess.STDOUT)
    try:
        deadline = time.monotonic() + 30
        while True:
            assert process.poll() is None, log.read_text()
            try:
                info = httpx.get(base + "/v1/info", timeout=1)
                break
            except httpx.TransportError:
                assert time.monotonic() < deadline, log.read_text()
                time.sleep(0.05)
        assert info.status_code == 200, log.read_text()
        assert httpx.get(base + "/app/", timeout=5).status_code == 200
        assert httpx.get(base + "/api/library", timeout=5).status_code == 404
    finally:
        if process.poll() is None:
            process.kill()
            process.wait()
