"""What the tests of uploads share: people, songs with something to give away, and a server without a way out."""
from __future__ import annotations

import io
import socket
import struct
import wave
from pathlib import Path

import pytest
from httpx import ASGITransport, AsyncClient

import database as nova_db
from nocturne_api import app_passwords, config, ids, ownership, ratelimit, subsonic, together, uploads
from nocturne_api.auth import create_account
from nocturne_api.db import connect

from .test_social import PASSWORD, Person

TITLE, ARTIST, ALBUM = "Cobalto Inaudito", "Zafira Quintanar", "Nocturnario Velado"
LYRICS = "palabrejas murmuradas"


def wav(seconds: float = 1.0) -> bytes:
    out = io.BytesIO()
    with wave.open(out, "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(8000)
        w.writeframes(struct.pack("<h", 500) * int(8000 * seconds))
    return out.getvalue()


async def send(person: Person, name: str = f"{ARTIST} - {TITLE}.wav", body=None, status: int = 201, **kw) -> dict:
    return await person("POST", "/library/uploads", status, params={"name": name}, content=wav() if body is None else body, **kw)


def folder(person: Person) -> Path:
    return Path(config.MUSIC_ROOT) / "uploads" / "users" / person.id


def files(person: Person) -> list[str]:
    return sorted(p.name for p in folder(person).glob("*")) if folder(person).is_dir() else []


@pytest.fixture(autouse=True)
def nothing_outside(monkeypatch):
    """Covers, lyrics and the rest are asked for by the server: here nobody answers."""
    def refuse(*a, **k):
        raise OSError("no network in these tests")
    monkeypatch.setattr(socket, "getaddrinfo", refuse)
    monkeypatch.setattr(config, "UPLOAD_MIN_FREE_BYTES", 0)


def clean() -> None:
    with uploads.as_server(), nova_db.connect() as lib:
        lib.execute("DELETE FROM tracks WHERE instr(file_path, '/uploads/users/') OR id LIKE 'up-%'")
        lib.execute("DELETE FROM playlists")
    with connect() as conn:
        gone = [r[0] for r in conn.execute("SELECT id FROM v1_accounts WHERE username LIKE 'up\\_%' ESCAPE '\\'")]
        for table in ("v1_uploads", "v1_song_scope", "v1_song_holders", "v1_song_log", "v1_likes", "v1_plays", "v1_mixes",
                      "v1_song_messages", "v1_friendships", "v1_playlist_shares", "v1_open_playlists", "v1_playlist_editors",
                      "v1_playlist_meta", "v1_profile_playlists", "v1_connect_sessions", "v1_smart_playlists", "v1_entities",
                      "v1_lyrics", "v1_lyrics_fts", "v1_lyrics_fts_meta", "v1_cleanup_changes", "v1_cleanup_proposals"):
            conn.execute(f"DELETE FROM {table}")
        conn.executemany("DELETE FROM v1_accounts WHERE id=?", [(i,) for i in gone])
    together._rooms.clear()
    ids.reset_cache()
    uploads.restored()
    ownership.restored()


class People:
    ana: Person
    bruno: Person
    carla: Person
    admin: Person


async def shows_everything(*people: Person) -> None:
    """Profile, what is playing, what they play most and their activity, for their friends."""
    for person in people:
        await person("PATCH", "/me/social", json={k: True for k in ("showProfile", "showNow", "showTop", "showActivity")})


@pytest.fixture
async def four(app, client):
    """Ana and Bruno, trusted; Carla, limited; and an administrator."""
    clean()
    out = People()
    for name, role, trusted in (("ana", "user", 1), ("bruno", "user", 1), ("carla", "user", 0), ("admin", "admin", 1)):
        user_id = create_account(f"up_{name}", PASSWORD, role=role)
        with connect() as conn:
            conn.execute("UPDATE v1_accounts SET display_name=?, trusted=?, language='es' WHERE id=?", (name.title(), trusted, user_id))
        ratelimit._windows.clear()
        r = await client.post("/auth/login", json={"username": f"up_{name}", "password": PASSWORD})
        setattr(out, name, Person(client, user_id, r.json()["accessToken"]))
    yield out
    clean()


@pytest.fixture
async def rest():
    """`await rest(person, "getSong", id=...)`: what the apps that speak Subsonic get."""
    from fastapi import FastAPI
    main = FastAPI()
    subsonic.mount(main)
    passwords: dict[str, str] = {}
    async with AsyncClient(transport=ASGITransport(app=main), base_url="http://testserver") as c:
        async def call(person: Person, handler: str, **params):
            if person.id not in passwords:
                passwords[person.id] = app_passwords.create_app_password(app_passwords.AppPasswordBody(name="t"), {"id": person.id})["password"]
            with connect() as conn:
                user = conn.execute("SELECT username FROM v1_accounts WHERE id=?", (person.id,)).fetchone()[0]
            return await c.get(f"/rest/{handler}", params={"u": user, "p": passwords[person.id], "f": "json", "c": "t", "v": "1.16.1", **params})
        yield call
