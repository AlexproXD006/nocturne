"""Every library read stays fast with a big library, and a slow one doesn't stall the rest."""
from __future__ import annotations

import asyncio
import random
import threading
import time
from datetime import datetime, timedelta, timezone

import pytest

import database as nova_db
from nocturne_api import ids, playlists as pl, routes_library
from nocturne_api.auth import create_account
from nocturne_api.db import connect

TRACKS, ARTISTS, ALBUMS, PLAYLIST_SIZE = 2500, 900, 1200, 1800
PLAYLIST = "speed-playlist"
USER = "speeduser"


@pytest.fixture
async def big_library(client, tmp_path, monkeypatch):
    async def no_photo(name):
        return None

    monkeypatch.setattr(routes_library, "get_artist_image", no_photo)

    with connect() as c:
        entities = {r[0] for r in c.execute("SELECT id FROM v1_entities")}
    uid = create_account(USER, "speeduser12345!")
    login = await client.post("/auth/login", json={"username": USER, "password": "speeduser12345!"})
    headers = {"Authorization": f"Bearer {login.json()['accessToken']}"}

    rng = random.Random(99)
    now = datetime.now(timezone.utc)
    rows = []
    for i in range(TRACKS):
        album = i % ALBUMS
        artist = f"Grupo {album % ARTISTS}"
        if i % 9 == 0:
            artist += f", Invitado {i % 50}"
        cover = tmp_path / f"cover{album}.jpg"
        cover.write_bytes(b"x")
        rows.append((f"speed{i:05d}", f"Canción {rng.randrange(100000)}", artist, f"Disco {album}", 200,
                     "/tmp/x.mp3", str(cover), (now - timedelta(days=i % 90)).isoformat()))
    conn = nova_db.connect()
    with conn:
        conn.executemany(
            "INSERT INTO tracks(id, title, artist, album, duration, file_path, cover_path, added_at)"
            " VALUES (?,?,?,?,?,?,?,?)", rows)
        conn.execute("INSERT INTO playlists(id, name, created_at) VALUES (?,?,?)",
                     (PLAYLIST, "Larga", now.isoformat()))
        conn.executemany(
            "INSERT INTO playlist_tracks(entry_id, playlist_id, track_id, position, added_at) VALUES (?,?,?,?,?)",
            [(f"speed-e{i}", PLAYLIST, rows[i][0], i, now.isoformat()) for i in range(PLAYLIST_SIZE)])
    conn.close()
    pl._upsert_meta(PLAYLIST, owner_id=uid, set_owner=True)
    with connect() as c:
        c.executemany("INSERT INTO v1_likes(user_id, track_id, liked_at) VALUES (?,?,?)",
                      [(uid, r[0], (now - timedelta(seconds=i)).isoformat()) for i, r in enumerate(rows[:1800])])
        c.executemany("INSERT INTO v1_plays(user_id, track_id, played_at, seconds) VALUES (?,?,?,?)",
                      [(uid, rows[rng.randrange(TRACKS)][0], (now - timedelta(hours=i)).isoformat(), 30)
                       for i in range(3000)])
    try:
        yield headers
    finally:
        conn = nova_db.connect()
        with conn:
            conn.execute("DELETE FROM playlist_tracks WHERE playlist_id=?", (PLAYLIST,))
            conn.execute("DELETE FROM playlists WHERE id=?", (PLAYLIST,))
            conn.execute("DELETE FROM tracks WHERE id LIKE 'speed%'")
        conn.close()
        with connect() as c:
            for table in ("v1_likes", "v1_plays", "v1_mixes", "v1_refresh_tokens"):
                c.execute(f"DELETE FROM {table} WHERE user_id=?", (uid,))
            c.execute("DELETE FROM v1_accounts WHERE id=?", (uid,))
            c.execute("DELETE FROM v1_playlist_meta WHERE playlist_id=?", (PLAYLIST,))
            new = [(r[0],) for r in c.execute("SELECT id FROM v1_entities") if r[0] not in entities]
            c.executemany("DELETE FROM v1_entities WHERE id=?", new)
        ids.reset_cache()


async def _best_of_five(client, headers, url: str) -> float:
    """Milliseconds of the fastest of five requests, so a busy machine doesn't fail the test."""
    times = []
    for _ in range(5):
        start = time.perf_counter()
        response = await client.get(url, headers=headers)
        times.append((time.perf_counter() - start) * 1000)
        assert response.status_code == 200, url
    return min(times)


async def test_reads_are_fast(client, big_library):
    headers = big_library
    album = (await client.get("/library/albums?limit=1", headers=headers)).json()["items"][0]["id"]
    artist = (await client.get("/library/artists?limit=1", headers=headers)).json()["items"][0]["id"]
    routes = [
        ("/library/songs?limit=100", 150),
        (f"/library/songs?limit=100&offset={TRACKS - 100}", 150),
        ("/library/songs?limit=5000", 400),
        ("/library/albums?limit=200", 150),
        (f"/albums/{album}", 150),
        ("/library/artists?limit=200", 150),
        (f"/artists/{artist}", 150),
        ("/library/tracks?limit=200", 150),
        (f"/library/playlists/{PLAYLIST}", 150),
        ("/home", 150),
    ]
    measured = [(url, await _best_of_five(client, headers, url), budget) for url, budget in routes]
    print("\n" + "\n".join(f"{ms:8.1f} ms (< {budget})  {url}" for url, ms, budget in measured))
    slow = [(url, round(ms)) for url, ms, budget in measured if ms >= budget]
    assert not slow


async def test_home_with_expired_mixes_is_fast(client, big_library):
    await client.get("/home", headers=big_library)                 # first visit: generates them
    with connect() as c:
        uid = c.execute("SELECT id FROM v1_accounts WHERE username=?", (USER,)).fetchone()["id"]
    expired = (datetime.now(timezone.utc) - timedelta(days=2)).isoformat()
    times = []
    for _ in range(5):
        with connect() as c:
            c.execute("UPDATE v1_mixes SET generated_at=? WHERE user_id=?", (expired, uid))
        start = time.perf_counter()
        response = await client.get("/home", headers=big_library)
        times.append((time.perf_counter() - start) * 1000)
        assert response.status_code == 200
        assert any(s["id"] == "made-for-you" for s in response.json()["sections"])
        rebuilds = [t for t in threading.enumerate() if t.name == f"mixes-{uid}"]
        assert rebuilds                                              # it did not wait for the new ones
        for thread in rebuilds:
            thread.join(10)
            assert not thread.is_alive()
    print(f"\n{min(times):8.1f} ms (< 150)  /home with expired mixes")
    assert min(times) < 150


async def test_a_slow_request_does_not_block_others(client, big_library):
    songs = asyncio.create_task(client.get("/library/songs?limit=5000", headers=big_library))
    await asyncio.sleep(0)  # let it start first
    info = await client.get("/info")
    assert info.status_code == 200
    assert not songs.done()
    assert (await songs).status_code == 200
