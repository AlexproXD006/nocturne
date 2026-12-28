"""
Pytest fixtures for nocturne_api tests.
Uses httpx.AsyncClient with the ASGI transport (no real network).
"""
from __future__ import annotations

import os
import sys
import tempfile
from pathlib import Path

import pytest

# Set up test env BEFORE importing config (which reads env at import time)
_music_tmpdir = tempfile.mkdtemp(prefix="nocturne_test_music_")
_data_tmpdir  = tempfile.mkdtemp(prefix="nocturne_test_data_")

os.environ["NOCTURNE_TESTING"]    = "1"
# A test that starts and stops a server also starts the guard that ends the process some seconds later, with
# success: the tests left would never run, and nobody would notice.
os.environ.setdefault("NOCTURNE_STOP_TIMEOUT", "86400")
os.environ["NOCTURNE_JWT_SECRET"] = "test-jwt-secret-must-be-32-bytes-long!!!!"
os.environ["NOCTURNE_MEDIA_SECRET"] = "test-med-secret-must-be-32bytes-long!!!!"
os.environ["NOCTURNE_PUBLIC_URL"] = "http://testserver"
os.environ["NOCTURNE_DB_PATH"]    = str(Path(_data_tmpdir) / "test_nocturne.db")
os.environ["NOCTURNE_WEB_DIR"]    = "/nonexistent_web_dir"
os.environ["NOCTURNE_DATA_DIR"]   = _data_tmpdir
os.environ["MUSIC_DIR"]           = _music_tmpdir
# No GitHub Releases lookups in tests (tests that need them mock HTTP).
os.environ["NOCTURNE_RELEASES_REPO"] = ""
# Avoid reading real NOVA DB
os.environ["NOCTURNE_CORS_ORIGINS"] = "http://testserver"

_SERVER_ROOT = Path(__file__).resolve().parents[2]  # <repo>/server
sys.path.insert(0, str(_SERVER_ROOT / "backend"))
sys.path.insert(0, str(_SERVER_ROOT))

# The library database of the tests, in the temp music dir
_FAKE_DB = str(Path(_music_tmpdir) / "library.db")
os.environ["_NOVA_TEST_DB"] = _FAKE_DB

# Point the database module at the test DB and create it exactly as production does
# (real schema, indexes and triggers), then seed two tracks.
import database as _nova_db

_nova_db.DB_PATH = _FAKE_DB
_nova_db.init_db()

with _nova_db.connect() as _conn:
    _conn.executemany(
        "INSERT OR IGNORE INTO tracks(id, title, artist, album, duration, file_path, added_at, play_count, last_played)"
        " VALUES (?,?,?,?,?,?,?,?,?)",
        [
            ("track001", "Test Track", "Test Artist", "Test Album", 180, "/tmp/t1.mp3",
             "2026-01-01T00:00:00+00:00", 0, None),
            ("track002", "Another Track", "Other Artist", "Other Album", 200, "/tmp/t2.mp3",
             "2026-01-02T00:00:00+00:00", 5, "2026-01-02T00:00:00+00:00"),
        ],
    )
_conn.close()


@pytest.fixture(autouse=True)
def reset_rate_limiter():
    """Clear in-process rate limit windows before each test."""
    from nocturne_api import ratelimit
    ratelimit._windows.clear()
    yield
    ratelimit._windows.clear()


@pytest.fixture(autouse=True)
def nobody_is_stopping():
    """Once a test has loaded main.py, stopping any server tells the whole process that it ends: not to the tests after."""
    yield
    from nocturne_api import lifecycle
    lifecycle.stop_event.clear()


@pytest.fixture(autouse=True)
def no_spotify_brake(monkeypatch):
    """The pacing and pause of spotify.py are process-wide: tests of anything else must not feel them."""
    from nocturne_api import spotify
    monkeypatch.setattr(spotify, "BUCKET_SIZE", 1_000_000)
    monkeypatch.setattr(spotify, "_bucket", spotify._Bucket())
    monkeypatch.setattr(spotify, "_app_token", ("", 0.0))  # nor share a cached app token
    monkeypatch.setattr(spotify, "_app_lock", None)


@pytest.fixture(scope="session")
def app():
    from nocturne_api.db import migrate
    migrate()
    from nocturne_api.app import v1_app
    return v1_app


@pytest.fixture
async def client(app):
    from httpx import AsyncClient, ASGITransport
    async with AsyncClient(
        transport=ASGITransport(app=app),
        base_url="http://testserver",
    ) as c:
        yield c


@pytest.fixture
async def admin_token(client):
    """Create an admin account and return a valid access token."""
    from nocturne_api.auth import create_account, total_account_count
    from nocturne_api.db import connect

    # Create admin if not exists
    with connect() as conn:
        exists = conn.execute(
            "SELECT id FROM v1_accounts WHERE username='testadmin'"
        ).fetchone()
    if not exists:
        create_account("testadmin", "testadmin12345!", role="admin")

    resp = await client.post("/auth/login", json={
        "username": "testadmin",
        "password": "testadmin12345!",
    })
    assert resp.status_code == 200
    return resp.json()["accessToken"]


@pytest.fixture
async def user_token(client):
    """Create a regular user account and return a valid access token."""
    from nocturne_api.auth import create_account
    from nocturne_api.db import connect

    with connect() as conn:
        exists = conn.execute(
            "SELECT id FROM v1_accounts WHERE username='testuser'"
        ).fetchone()
    if not exists:
        create_account("testuser", "testuser12345!", role="user")

    resp = await client.post("/auth/login", json={
        "username": "testuser",
        "password": "testuser12345!",
    })
    assert resp.status_code == 200
    return resp.json()["accessToken"]
