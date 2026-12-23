"""GET /library/sync: the whole library for the apps' local copy, and only what changed."""
from __future__ import annotations

import time
from types import SimpleNamespace

import pytest

import database as nova_db
from nocturne_api import ids, library_sync, routes_library
from nocturne_api.db import connect

from .test_library_speed import TRACKS, big_library  # noqa: F401  (fixture)

SONGS = [
    ("sync001", "Alba", "Grupo Copia, Invitada Copia", "Disco Copia", "2026-03-01T00:00:00+00:00"),
    ("sync002", "brisa", "Grupo Copia", "Disco Copia", "2026-03-02T00:00:00+00:00"),
    ("sync003", "Cima", "Solista Copia", "Sencillo Copia", "2026-03-03T00:00:00+00:00"),
]
FULL = {"version", "tracks", "albums", "artists", "liked"}


def _clean_accounts() -> None:
    with connect() as c:
        for table in ("v1_likes", "v1_plays"):
            c.execute(f"DELETE FROM {table} WHERE track_id LIKE 'sync%'")


@pytest.fixture
def songs(monkeypatch):
    async def no_photo(name):
        return None

    monkeypatch.setattr(routes_library, "get_artist_image", no_photo)
    conn = nova_db.connect()
    with conn:
        conn.executemany(
            "INSERT INTO tracks(id, title, artist, album, added_at, duration) VALUES (?,?,?,?,?,200)", SONGS)
    conn.close()
    try:
        yield
    finally:
        conn = nova_db.connect()
        with conn:
            conn.execute("DELETE FROM tracks WHERE id LIKE 'sync%'")
        conn.close()
        _clean_accounts()
        with connect() as c:
            c.execute("DELETE FROM v1_entities WHERE name LIKE '%Copia'")
        ids.reset_cache()


def _auth(token: str) -> dict:
    return {"Authorization": f"Bearer {token}"}


async def _sync(client, token: str, have: str | None = None) -> dict:
    params = {} if have is None else {"have": have}
    response = await client.get("/library/sync", params=params, headers=_auth(token))
    assert response.status_code == 200
    return response.json()


async def _listing(client, token: str, url: str) -> list[dict]:
    items: list[dict] = []
    while True:
        page = (await client.get(url, params={"offset": len(items), "limit": 200}, headers=_auth(token))).json()
        items += page["items"]
        if len(items) >= page["total"]:
            return items


def _without(items: list[dict], *keys: str) -> list[dict]:
    return [{k: v for k, v in item.items() if k not in keys} for item in items]


async def test_everything_the_first_time_and_nothing_without_changes(client, user_token, songs):
    first = await _sync(client, user_token)
    assert set(first) == FULL
    assert {s[0] for s in SONGS} <= {t["id"] for t in first["tracks"]}
    assert [len(half) for half in first["version"].split("~")] == [16, 16]
    assert await _sync(client, user_token, first["version"]) == {"version": first["version"]}


@pytest.mark.parametrize("have", ["", "junk", "~", "a~b~c", "x" * 5000])
async def test_a_bad_have_gets_everything(client, user_token, songs, have):
    assert set(await _sync(client, user_token, have)) == FULL


async def test_a_like_only_sends_the_likes(client, user_token, songs):
    before = (await _sync(client, user_token))["version"]
    await client.put("/library/tracks/sync002", headers=_auth(user_token))

    changed = await _sync(client, user_token, before)
    assert set(changed) == {"version", "liked"}
    assert "sync002" in changed["liked"]
    assert changed["version"].split("~")[0] == before.split("~")[0]
    full = await _sync(client, user_token)
    assert not any(t["liked"] for t in full["tracks"])


async def test_swapping_a_like_within_the_same_second_changes_the_version(client, user_token, songs):
    account = (await client.get("/users/me", headers=_auth(user_token))).json()["id"]
    when = "2026-03-04T00:00:00+00:00"
    with connect() as c:
        c.execute("INSERT INTO v1_likes(user_id, track_id, liked_at) VALUES (?,?,?)", (account, "sync001", when))
    before = (await _sync(client, user_token))["version"]
    with connect() as c:
        c.execute("UPDATE v1_likes SET track_id='sync002' WHERE user_id=? AND track_id='sync001'", (account,))
    assert set(await _sync(client, user_token, before)) == {"version", "liked"}


async def test_an_edit_sends_the_library_but_not_the_likes(client, user_token, songs):
    before = (await _sync(client, user_token))["version"]
    conn = nova_db.connect()
    with conn:
        conn.execute("UPDATE tracks SET title='Alba nueva' WHERE id='sync001'")
    conn.close()

    changed = await _sync(client, user_token, before)
    assert set(changed) == {"version", "tracks", "albums", "artists"}
    assert next(t for t in changed["tracks"] if t["id"] == "sync001")["title"] == "Alba nueva"


async def test_likes_and_plays_belong_to_the_account(client, user_token, admin_token, songs):
    await client.put("/library/tracks/sync001", headers=_auth(user_token))
    for _ in range(2):
        await client.post("/tracks/sync001/played", json={}, headers=_auth(user_token))

    mine, other = await _sync(client, user_token), await _sync(client, admin_token)
    plays = {who: next(t for t in body["tracks"] if t["id"] == "sync001")["plays"]
             for who, body in (("mine", mine), ("other", other))}
    assert plays == {"mine": 2, "other": 0}
    assert "sync001" in mine["liked"] and "sync001" not in other["liked"]
    assert mine["version"].split("~")[1] != other["version"].split("~")[1]


async def test_a_play_does_not_change_the_version(client, user_token, songs):
    before = (await _sync(client, user_token))["version"]
    await client.post("/tracks/sync003/played", json={}, headers=_auth(user_token))
    assert await _sync(client, user_token, before) == {"version": before}


async def test_same_content_and_order_as_the_listings(client, user_token, songs):
    body = await _sync(client, user_token)

    tracks = await _listing(client, user_token, "/library/songs")
    assert _without(body["tracks"], "addedAt", "plays", "liked") == _without(tracks, "liked")
    assert next(t for t in body["tracks"] if t["id"] == "sync001")["addedAt"] == SONGS[0][4]

    albums = await _listing(client, user_token, "/library/albums")
    assert _without(body["albums"], "addedAt") == albums
    assert next(a for a in body["albums"] if a["title"] == "Disco Copia")["addedAt"] == SONGS[1][4]

    artists = await _listing(client, user_token, "/library/artists")
    assert _without(body["artists"], "trackCount", "albums", "appearsOn") == artists
    for name in ("Grupo Copia", "Invitada Copia"):
        mine = next(a for a in body["artists"] if a["name"] == name)
        page = (await client.get(f"/artists/{mine['id']}", headers=_auth(user_token))).json()
        assert mine["trackCount"] == page["trackCount"]
        assert mine["albums"] == [a["id"] for a in page["albums"]]
        assert mine["appearsOn"] == [a["id"] for a in page["appearsOn"]]


async def test_a_new_signature_period_renews_the_library(client, user_token, songs, monkeypatch):
    start = (int(time.time()) // library_sync._ART_PERIOD) * library_sync._ART_PERIOD
    clock = SimpleNamespace(time=lambda: start)
    monkeypatch.setattr(library_sync, "time", clock)
    before = (await _sync(client, user_token))["version"]
    clock.time = lambda: start + library_sync._ART_PERIOD - 1
    assert await _sync(client, user_token, before) == {"version": before}
    clock.time = lambda: start + library_sync._ART_PERIOD
    assert set(await _sync(client, user_token, before)) == {"version", "tracks", "albums", "artists"}


async def test_a_library_too_big_only_says_so(client, user_token, songs, monkeypatch):
    monkeypatch.setattr(library_sync, "MAX_TRACKS", 2)
    body = await _sync(client, user_token)
    assert body == {"version": body["version"], "tooBig": True}


async def test_info_announces_it(client):
    assert (await client.get("/info")).json()["capabilities"]["librarySync"] is True


async def test_sync_is_fast(client, big_library):  # noqa: F811
    async def timed(params: dict) -> tuple[float, dict]:
        start = time.perf_counter()
        response = await client.get("/library/sync", params=params, headers=big_library)
        elapsed = (time.perf_counter() - start) * 1000
        assert response.status_code == 200
        return elapsed, response.json()

    first_times = []
    for _ in range(3):
        with nova_db.connect() as conn:
            nova_db.bump_library_version(conn)  # nothing cached: the catalogue is rebuilt too
        elapsed, body = await timed({})
        first_times.append(elapsed)
    assert len(body["tracks"]) >= TRACKS

    unchanged = [await timed({"have": body["version"]}) for _ in range(5)]
    assert all(set(answer) == {"version"} for _, answer in unchanged)

    first, nothing = min(first_times), min(ms for ms, _ in unchanged)
    print(f"\n{first:8.1f} ms (< 600)  /library/sync, everything\n{nothing:8.1f} ms (< 15)  /library/sync, unchanged")
    assert first < 600
    assert nothing < 15
