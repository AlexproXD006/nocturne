"""The library endpoints answer exactly what they answered before the speed rework."""
from __future__ import annotations

import json
import random

import pytest

import database as nova_db
from nocturne_api import ids, ownership, playlists as pl, routes_library
from nocturne_api.db import connect

from . import library_reference as ref

TRACKS = 400
PLAYLIST = "same-playlist"

ARTISTS = ["Águeda Ríos", "Los Niños del Río", "Marta Pérez", "marta pérez", "Ñandú", "The Paper Kites",
           "Órbita", "Quim", "Vera Sol", "Zoe", "DJ Álamo", "Coro 100%", "Ana_B", "La Estación"]
ALBUMS = ["Verano", "verano", "Canción de cuna", "Éxitos", "Directo", "Azul", "Río arriba", "100%"]
TITLES = ["Intro", "intro", "INTRO", "Álbum", "Mañana", "mañana", "Sin título", "Ola", "Zumo", "árbol"]


def _rows(covers: list[str]) -> list[tuple]:
    rng = random.Random(1234)
    rows = []
    for i in range(TRACKS):
        names = rng.sample(ARTISTS, rng.choice([1, 1, 1, 2, 3]))
        if i % 17 == 0:
            names = [names[0], *names]  # the same artist twice in one song
        artist = ", ".join(names) if i % 23 else rng.choice([None, ""])
        album = rng.choice(ALBUMS) if i % 11 else rng.choice([None, ""])
        title = rng.choice(TITLES) if i % 3 else f"Tema {rng.randrange(1000)}"
        duration = None if i % 13 == 0 else rng.randrange(60, 400)
        cover = None if i % 7 == 0 else rng.choice(covers)
        rows.append((f"same{i:04d}", title, artist, album, duration, "/tmp/x.mp3", cover,
                     f"2026-03-{1 + i % 28:02d}T00:00:00+00:00", rng.randrange(5)))
    return rows


@pytest.fixture
async def library(client, user_token, tmp_path, monkeypatch):
    covers = [str(tmp_path / f"cover{i}.jpg") for i in range(6)]
    for i, path in enumerate(covers):
        with open(path, "wb") as f:
            f.write(b"x" * (i + 1))
    covers += [str(tmp_path / "missing.jpg")]

    async def no_photo(name):
        return None

    monkeypatch.setattr(routes_library, "get_artist_image", no_photo)

    headers = {"Authorization": f"Bearer {user_token}"}
    account = (await client.get("/me", headers=headers)).json()
    account = {"id": account["id"], "role": account["role"]}
    rows = _rows(covers)
    with connect() as c:
        entities = {r[0] for r in c.execute("SELECT id FROM v1_entities")}
        c.execute("DELETE FROM v1_song_scope")  # the reference knows nothing of songs in one library only
    ownership.restored()
    conn = nova_db.connect()
    with conn:
        conn.executemany(
            "INSERT INTO tracks(id, title, artist, album, duration, file_path, cover_path, added_at, play_count)"
            " VALUES (?,?,?,?,?,?,?,?,?)", rows)
        conn.execute("INSERT INTO playlists(id, name, created_at) VALUES (?,?,?)",
                     (PLAYLIST, "Mezcla", "2026-03-01T00:00:00+00:00"))
        conn.executemany(
            "INSERT INTO playlist_tracks(entry_id, playlist_id, track_id, position, added_at) VALUES (?,?,?,?,?)",
            [(f"same-e{i}", PLAYLIST, rows[(i * 7) % TRACKS if i % 10 else 1][0], i,
              None if i % 4 == 0 else "2026-03-02T00:00:00+00:00") for i in range(250)])
    conn.close()
    pl._upsert_meta(PLAYLIST, owner_id=account["id"], description="De prueba",
                    set_owner=True, set_description=True)
    with connect() as c:
        c.executemany("INSERT INTO v1_likes(user_id, track_id, liked_at) VALUES (?,?,?)",
                      [(account["id"], r[0], f"2026-04-01T00:{i // 60:02d}:{i % 60:02d}+00:00")
                       for i, r in enumerate(rows[::2])])
        # a like of a song that is gone
        c.execute("INSERT INTO v1_likes(user_id, track_id, liked_at) VALUES (?,?,?)",
                  (account["id"], "same-gone", "2026-04-01T00:01:00+00:00"))
    try:
        yield headers, account
    finally:
        conn = nova_db.connect()
        with conn:
            conn.execute("DELETE FROM playlist_tracks WHERE playlist_id=?", (PLAYLIST,))
            conn.execute("DELETE FROM playlists WHERE id=?", (PLAYLIST,))
            conn.execute("DELETE FROM tracks WHERE id LIKE 'same%'")
        conn.close()
        with connect() as c:
            c.execute("DELETE FROM v1_likes WHERE track_id LIKE 'same%'")
            c.execute("DELETE FROM v1_playlist_meta WHERE playlist_id=?", (PLAYLIST,))
            new = [(r[0],) for r in c.execute("SELECT id FROM v1_entities") if r[0] not in entities]
            c.executemany("DELETE FROM v1_entities WHERE id=?", new)
        ids.reset_cache()


async def _same(client, headers, url: str, expected: dict) -> dict:
    response = await client.get(url, headers=headers)
    assert response.status_code == 200, url
    body = response.json()
    assert body == json.loads(json.dumps(expected)), url
    return body


@pytest.mark.parametrize("path, reference", [
    ("/library/songs", ref.list_all_songs),
    ("/library/tracks", ref.list_library_tracks),
    ("/library/albums", ref.list_albums),
    ("/library/artists", ref.list_artists),
])
async def test_lists_answer_the_same(client, library, path, reference):
    headers, account = library
    total = reference(account, 0, 1)["total"]
    assert total
    for offset, limit in [(0, 50), (100, 100), (max(total - 3, 0), 50), (total + 10, 50), (0, 200)]:
        body = (await client.get(f"{path}?offset={offset}&limit={limit}", headers=headers)).json()
        assert body == json.loads(json.dumps(reference(account, offset, limit))), (offset, limit)


async def test_albums_and_artists_answer_the_same(client, library):
    headers, account = library
    albums = ref.list_albums(account, 0, 200)["items"]
    for album_id in list(dict.fromkeys(a["id"] for a in albums))[::3]:
        await _same(client, headers, f"/albums/{album_id}", ref.get_album(account, album_id))
    for artist in ref.list_artists(account, 0, 200)["items"]:
        await _same(client, headers, f"/artists/{artist['id']}", ref.get_artist(account, artist["id"]))


async def test_playlist_detail_answers_the_same(client, library):
    headers, account = library
    body = await _same(client, headers, f"/library/playlists/{PLAYLIST}", ref.playlist_detail(account, PLAYLIST))
    assert body["trackCount"] == 250 and body["artwork"]
