"""Home's history shelves belong to the account that asks."""
from __future__ import annotations

from datetime import datetime, timedelta, timezone

import pytest

import database as nova_db
from nocturne_api import ids
from nocturne_api.auth import create_account
from nocturne_api.db import connect

NOW = datetime(2026, 5, 1, tzinfo=timezone.utc)
# Titles that sort before anything else in the shared library
SONGS = [f"home{i:02d}" for i in range(30)]


@pytest.fixture
async def accounts(client):
    with connect() as c:
        entities = {r[0] for r in c.execute("SELECT id FROM v1_entities")}
    conn = nova_db.connect()
    with conn:
        conn.executemany("INSERT INTO tracks(id, title, artist, album) VALUES (?,?,?,?)",
                         [(s, f"!{s}", "Grupo Casa", "Disco Casa") for s in SONGS])
    conn.close()
    made = {}
    for name in ("homelistener", "homenewcomer"):
        uid = create_account(name, f"{name}12345!")
        login = await client.post("/auth/login", json={"username": name, "password": f"{name}12345!"})
        made[name] = (uid, {"Authorization": f"Bearer {login.json()['accessToken']}"})
    try:
        yield made["homelistener"], made["homenewcomer"]
    finally:
        conn = nova_db.connect()
        with conn:
            conn.execute("DELETE FROM tracks WHERE id LIKE 'home%'")
        conn.close()
        with connect() as c:
            for uid, _ in made.values():
                for table in ("v1_plays", "v1_mixes", "v1_refresh_tokens"):
                    c.execute(f"DELETE FROM {table} WHERE user_id=?", (uid,))
                c.execute("DELETE FROM v1_accounts WHERE id=?", (uid,))
            new = [(r[0],) for r in c.execute("SELECT id FROM v1_entities") if r[0] not in entities]
            c.executemany("DELETE FROM v1_entities WHERE id=?", new)
        ids.reset_cache()


async def _unplayed_mix(client, headers) -> list[str]:
    response = await client.get("/mixes/unplayed", headers=headers)
    assert response.status_code == 200
    return [t["id"] for t in response.json()["tracks"]]


def _play(uid: str, track: str, minutes: int) -> None:
    with connect() as c:
        c.execute("INSERT INTO v1_plays(user_id, track_id, played_at, seconds) VALUES (?,?,?,?)",
                  (uid, track, (NOW + timedelta(minutes=minutes)).isoformat(), 30))


async def _shelves(client, headers) -> dict[str, list[str]]:
    response = await client.get("/home", headers=headers)
    assert response.status_code == 200
    return {s["id"]: [i["id"] for i in s["items"]] for s in response.json()["sections"]}


async def test_history_shelves_are_per_account(client, accounts):
    (listener, listener_headers), (_, newcomer_headers) = accounts
    for minute, track in enumerate(["home00", "home00", "home01", "home02", "home02", "home03"]):
        _play(listener, track, minute)

    shelves = await _shelves(client, listener_headers)
    # by number of plays, the latest first on a tie
    assert shelves["top-tracks"] == ["home02", "home00", "home03", "home01"]
    assert shelves["recently-played"] == ["home03", "home02", "home01", "home00"]
    # "Never Played" follows the account's unplayed mix
    assert shelves["unplayed"] == (await _unplayed_mix(client, listener_headers))[:20]
    assert not set(shelves["unplayed"]) & set(SONGS[:4])

    shelves = await _shelves(client, newcomer_headers)
    assert "top-tracks" not in shelves and "recently-played" not in shelves
    assert shelves["unplayed"] == (await _unplayed_mix(client, newcomer_headers))[:20]


async def test_gone_and_youtube_plays_do_not_take_slots(client, accounts):
    (listener, headers), _ = accounts
    for i, track in enumerate(SONGS[:22]):
        _play(listener, track, i)
    for i in range(5):  # newest and most played, but not in the library
        for _ in range(3):
            _play(listener, f"gone{i}", 100 + i)
            _play(listener, f"yt:video{i}", 200 + i)

    shelves = await _shelves(client, headers)
    expected = SONGS[:22][::-1][:20]
    assert shelves["top-tracks"] == expected
    assert shelves["recently-played"] == expected
