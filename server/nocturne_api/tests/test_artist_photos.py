"""Artist photos: the exact artist through Spotify, never a namesake, and what happens when a source fails."""
from __future__ import annotations

import json

import pytest

from nocturne_api import artist_images as AI, spotify
from nocturne_api.db import connect

SID, AID = "T" * 22, "A" * 22


@pytest.fixture(autouse=True)
def world(app, monkeypatch):
    with connect() as c:
        for t in ("v1_artist_images", "v1_spotify_track_map", "v1_spotify_track_meta"):
            c.execute(f"DELETE FROM {t}")
    deezer: list = []

    async def search(name):
        return AI.pick_picture(deezer, name)
    monkeypatch.setattr(AI, "_search", search)
    monkeypatch.setattr(spotify, "configured", lambda: True)
    calls: list = []
    replies: dict = {}

    async def app_get(path, params=None):
        calls.append(path)
        r = replies.get(path, spotify.SpotifyError("no", 404))
        if isinstance(r, Exception):
            raise r
        return r
    monkeypatch.setattr(spotify, "app_get", app_get)
    yield type("W", (), {"deezer": deezer, "calls": calls, "replies": replies})
    with connect() as c:
        for t in ("v1_artist_images", "v1_spotify_track_map", "v1_spotify_track_meta"):
            c.execute(f"DELETE FROM {t}")


def know(name):
    with connect() as c:
        c.execute("INSERT INTO v1_spotify_track_meta(spotify_track_id,name,artists,updated_at) VALUES(?,?,?,'2026')", (SID, "x", json.dumps(["Otro", name])))
        c.execute("INSERT INTO v1_spotify_track_map(spotify_track_id,track_id,source,created_at) VALUES(?,?,?,?)", (SID, "track001", "match", "2026"))


def img(u):
    return [{"url": u, "width": 640, "height": 640}]


async def test_uses_the_exact_artist_of_a_library_song(world):
    know("Ésther")
    world.replies[f"/tracks/{SID}"] = {"artists": [{"name": "Otro", "id": "B" * 22}, {"name": "Ésther", "id": AID}]}
    world.replies[f"/artists/{AID}"] = {"images": img("https://i.scdn.co/right")}
    assert await AI.get_artist_image("esther") == "https://i.scdn.co/right"
    assert "/search" not in world.calls
    n = len(world.calls)
    assert await AI.get_artist_image("esther") == "https://i.scdn.co/right" and len(world.calls) == n


async def test_exact_artist_without_photo_does_not_borrow_a_namesake(world):
    know("Ana")
    world.replies[f"/tracks/{SID}"] = {"artists": [{"name": "Ana", "id": AID}]}
    world.replies[f"/artists/{AID}"] = {"images": []}
    world.deezer.append({"name": "Ana", "picture_xl": "https://dz/other-ana"})
    assert await AI.get_artist_image("Ana") is None


async def test_search_only_accepts_the_same_name(world):
    world.replies["/search"] = {"artists": {"items": [{"name": "Lunares", "images": img("https://i/no")}]}}
    world.deezer.append({"name": "Luna Llena", "picture_xl": "https://dz/no"})
    assert await AI.get_artist_image("Luna") is None
    world.replies["/search"]["artists"]["items"].append({"name": "LUNA", "images": img("https://i/yes")})
    with connect() as c:
        c.execute("DELETE FROM v1_artist_images")
    assert await AI.get_artist_image("Luna") == "https://i/yes"


async def test_various_artists_have_no_photo(world):
    world.deezer.append({"name": "Various Artists", "picture_xl": "https://dz/somebody"})
    assert await AI.get_artist_image("Various Artists") is None and world.calls == []


async def test_photos_from_before_are_checked_again_and_failures_keep_the_good_one(world, monkeypatch):
    aid = AI.artist_id("Luna")
    with connect() as c:
        c.execute("INSERT INTO v1_artist_images(artist_id,name,url,found,fetched_at) VALUES(?,?,?,1,'2026-12-01T00:00:00+00:00')", (aid, "Luna", "https://dz/wrong"))
    world.replies["/search"] = {"artists": {"items": [{"name": "Luna", "images": img("https://i/good")}]}}
    assert await AI.get_artist_image("Luna") == "https://i/good"
    with connect() as c:
        c.execute("UPDATE v1_artist_images SET fetched_at='2020-01-01T00:00:00+00:00'")
    world.replies["/search"] = spotify.SpotifyError("down", 500)
    assert await AI.get_artist_image("Luna") == "https://i/good"
    assert AI._cached(aid)["source"] == "error"


async def test_without_spotify_keys_deezer_is_enough(world, monkeypatch):
    monkeypatch.setattr(spotify, "configured", lambda: False)
    world.deezer += [{"name": "Luna", "picture_xl": "https://dz/images/artist//x.jpg"}, {"name": "luna", "picture_big": "https://dz/ok"}]
    assert await AI.get_artist_image("Luna") == "https://dz/ok" and world.calls == []
