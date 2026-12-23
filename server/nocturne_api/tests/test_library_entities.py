"""Artists and albums are registered once, in bulk, and can be opened right after being listed."""
from __future__ import annotations

import pytest

import database as nova_db
from nocturne_api import ids, mapping, routes_library
from nocturne_api.db import connect

ROW = ("fresh001", "Recién llegada", "Grupo Reciente, Invitada Reciente", "Disco Reciente")


@pytest.fixture
def fresh_song(monkeypatch):
    async def no_photo(name):
        return None

    monkeypatch.setattr(routes_library, "get_artist_image", no_photo)
    conn = nova_db.connect()
    with conn:
        conn.execute("INSERT INTO tracks(id, title, artist, album) VALUES (?,?,?,?)", ROW)
    conn.close()
    try:
        yield dict(zip(("id", "title", "artist", "album"), ROW), duration=1, cover_path=None)
    finally:
        conn = nova_db.connect()
        with conn:
            conn.execute("DELETE FROM tracks WHERE id=?", (ROW[0],))
        conn.close()
        with connect() as c:
            c.execute("DELETE FROM v1_entities WHERE name LIKE '%Reciente'")
        ids.reset_cache()


async def test_new_artist_and_album_open_right_after_being_listed(client, user_token, fresh_song):
    headers = {"Authorization": f"Bearer {user_token}"}
    songs = (await client.get("/library/songs?limit=5000", headers=headers)).json()["items"]
    song = next(s for s in songs if s["id"] == ROW[0])
    assert (await client.get(f"/albums/{song['album']['id']}", headers=headers)).status_code == 200
    for artist in song["artists"]:
        assert (await client.get(f"/artists/{artist['id']}", headers=headers)).status_code == 200


def test_known_entities_need_no_database(app, fresh_song, monkeypatch):
    first = mapping.tracks_to_wire([fresh_song])

    def no_connections():
        raise AssertionError("opened a connection")

    monkeypatch.setattr(ids, "connect", no_connections)
    assert mapping.tracks_to_wire([fresh_song]) == first


def test_reset_cache_registers_again(app, fresh_song):
    artist = ids.ensure_artist("Grupo Reciente")
    with connect() as c:
        c.execute("DELETE FROM v1_entities WHERE id=?", (artist,))
    ids.reset_cache()
    ids.ensure_artist("Grupo Reciente")
    assert ids.lookup_entity(artist)["name"] == "Grupo Reciente"


def test_a_failed_write_is_not_remembered(app, fresh_song, monkeypatch):
    ids.ensure_artist("Otra Reciente")  # loads the known ids

    class Broken:
        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

        def executemany(self, *args):
            raise OSError("disk full")

        def close(self):
            pass

    with monkeypatch.context() as m:
        m.setattr(ids, "connect", Broken)
        with pytest.raises(OSError):
            ids.ensure_artist("Grupo Reciente")
    assert ids.lookup_entity(ids.ensure_artist("Grupo Reciente"))


async def test_bulk_limit_is_announced(client, user_token):
    headers = {"Authorization": f"Bearer {user_token}"}
    assert (await client.get("/info")).json()["capabilities"]["libraryBulk"] is True
    for path in ("/library/songs", "/library/tracks"):
        assert (await client.get(f"{path}?limit=5000", headers=headers)).status_code == 200
        assert (await client.get(f"{path}?limit=5001", headers=headers)).status_code == 400
    assert (await client.get("/library/albums?limit=201", headers=headers)).status_code == 400
