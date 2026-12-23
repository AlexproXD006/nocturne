"""The single brake towards Spotify: pacing, the pause it asks for, and how that is told. No network:
Spotify is an httpx.MockTransport and the clocks are simulated."""
from __future__ import annotations

import asyncio
import importlib.util
import sys
import types
from datetime import datetime, timedelta, timezone
from pathlib import Path

import httpx
import pytest

from nocturne_api import artist_images, config, spotify, spotify_download, spotify_import, stats
from nocturne_api.db import connect

START = datetime(2026, 3, 10, 12, 0, tzinfo=timezone.utc)      # 13:00 in the server's zone
PL_ID = "3gCyio5sPiBcOsrvFAKot4"
PHRASE = "Spotify nos ha pedido una pausa hasta mañana a las 12:39. Vuelve a intentarlo después."


class Clock:
    def __init__(self):
        self.now = START
        self.mono = 1000.0
        self.sleeps: list[float] = []

    def advance(self, seconds: float) -> None:
        self.now += timedelta(seconds=seconds)
        self.mono += seconds

    async def sleep(self, seconds: float) -> None:
        self.sleeps.append(seconds)
        self.advance(seconds)


class Spotify:
    """Answers every request with 200 unless replies are queued in `api` or `token`."""

    def __init__(self):
        self.requests: list[str] = []
        self.api: list[httpx.Response] = []
        self.token: list[httpx.Response] = []
        self.body: dict = {}

    def handler(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request.url.path)
        if request.url.host == "accounts.spotify.com":
            return self.token.pop(0) if self.token else httpx.Response(200, json={"access_token": "app", "expires_in": 3600})
        return self.api.pop(0) if self.api else httpx.Response(200, json=self.body)


def too_many(retry_after=None) -> httpx.Response:
    return httpx.Response(429, headers={} if retry_after is None else {"Retry-After": str(retry_after)})


def forget() -> None:
    spotify._blocked = None
    with connect() as conn:
        conn.execute("DELETE FROM v1_settings WHERE key=?", (spotify.BLOCKED_KEY,))


@pytest.fixture
def world(app, monkeypatch):
    clock, sp = Clock(), Spotify()
    monkeypatch.setattr(config, "SPOTIFY_CLIENT_ID", "cid")
    monkeypatch.setattr(config, "SPOTIFY_CLIENT_SECRET", "secret")
    monkeypatch.setattr(spotify, "_transport", httpx.MockTransport(sp.handler))
    monkeypatch.setattr(spotify, "_now", lambda: clock.now)
    monkeypatch.setattr(spotify, "_clock", lambda: clock.mono)
    monkeypatch.setattr(spotify, "_sleep", clock.sleep)
    monkeypatch.setattr(spotify, "BUCKET_SIZE", 10)
    monkeypatch.setattr(spotify, "_bucket", spotify._Bucket())
    monkeypatch.setattr(spotify, "_app_token", ("", 0.0))
    monkeypatch.setattr(spotify, "_app_lock", None)
    spotify._public_meta.clear()
    forget()
    yield type("W", (), {"clock": clock, "spotify": sp})
    forget()


def blocked(world, seconds: float = 85140) -> None:
    spotify._block(seconds)


async def test_long_pause_stops_everything_until_it_ends(world):
    world.spotify.api = [too_many(85140)]
    with pytest.raises(spotify.RateLimited) as e:
        await spotify.api_get("t", "/me")
    assert e.value.until == START + timedelta(seconds=85140)
    assert (e.value.status, e.value.code, str(e.value)) == (429, "spotify_rate_limited", PHRASE)
    assert len(world.spotify.requests) == 1 and world.clock.sleeps == []

    for call in (lambda: spotify.api_get("t", "/me"), lambda: spotify._token_request({})):
        with pytest.raises(spotify.RateLimited):
            await call()
    spotify._blocked = None                                     # a restart: only the database remembers
    with pytest.raises(spotify.RateLimited):
        await spotify.api_get("t", "/me")
    assert len(world.spotify.requests) == 1

    world.clock.advance(85141)
    assert spotify.blocked_until() is None
    assert await spotify.api_get("t", "/me") == {}
    assert len(world.spotify.requests) == 2


async def test_short_pause_is_waited_for(world):
    world.spotify.api = [too_many(3)]
    assert await spotify.api_get("t", "/me") == {}
    assert world.clock.sleeps == [3.0] and len(world.spotify.requests) == 2
    assert spotify.blocked_until() is None


@pytest.mark.parametrize("header", [None, "soon", "-5", "inf"])
async def test_without_a_usable_header_retries_three_times_then_pauses_a_minute(world, header):
    world.spotify.api = [too_many(header) for _ in range(4)]
    with pytest.raises(spotify.RateLimited) as e:
        await spotify.api_get("t", "/me")
    assert len(world.spotify.requests) == 4 and world.clock.sleeps == [2.0, 2.0, 2.0]
    assert e.value.until == world.clock.now + timedelta(seconds=60)


async def test_absurd_header_does_not_block_for_ever(world):
    world.spotify.api = [too_many("1e30")]
    with pytest.raises(spotify.RateLimited) as e:
        await spotify.api_get("t", "/me")
    assert e.value.until == START + timedelta(days=7)


async def test_pause_on_the_token_request_counts_too(world):
    world.spotify.token = [too_many(3), too_many(85140)]
    with pytest.raises(spotify.RateLimited):
        await spotify.app_get("/search")
    assert world.spotify.requests == ["/api/token", "/api/token"] and world.clock.sleeps == [3.0]
    with pytest.raises(spotify.RateLimited):
        await spotify.api_get("t", "/me")
    assert len(world.spotify.requests) == 2


async def test_burst_of_ten_then_one_per_second(world, monkeypatch):
    waits: list[float] = []

    async def queue(seconds):                                   # every caller asks at the same instant
        waits.append(seconds)
    monkeypatch.setattr(spotify, "_sleep", queue)
    results = await asyncio.gather(*(spotify.api_get("t", "/me") for _ in range(15)))
    assert len(results) == 15 and len(world.spotify.requests) == 15
    assert waits == [1.0, 2.0, 3.0, 4.0, 5.0]

    world.clock.advance(60)                                     # refills, but never beyond the burst
    waits.clear()
    await asyncio.gather(*(spotify.api_get("t", "/me") for _ in range(11)))
    assert waits == [1.0]


def test_the_bucket_is_shared_between_event_loops(world):
    async def burst():
        await asyncio.gather(*(spotify.api_get("t", "/me") for _ in range(6)))
    asyncio.run(burst())
    asyncio.run(burst())
    assert len(world.spotify.requests) == 12 and world.clock.sleeps == [1.0, 1.0]


async def test_queued_calls_do_not_leave_after_the_pause_arrives(world, monkeypatch):
    monkeypatch.setattr(spotify, "BUCKET_SIZE", 1)
    world.spotify.api = [too_many(85140)]
    results = await asyncio.gather(*(spotify.api_get("t", "/me") for _ in range(3)), return_exceptions=True)
    assert all(isinstance(r, spotify.RateLimited) for r in results)
    assert len(world.spotify.requests) == 1


@pytest.mark.parametrize("delta,text", [
    (timedelta(hours=1, minutes=57), "hasta las 14:57"),
    (timedelta(days=1), "hasta mañana a las 13:00"),
    (timedelta(days=6), "hasta el 16 de marzo a las 13:00"),
])
def test_wait_text(world, delta, text):
    assert stats.TZ.key == "Europe/Madrid"
    assert spotify.wait_text(START + delta) == text


def test_the_same_phrase_for_imports_and_jobs(world):
    e = spotify.RateLimited(START + timedelta(seconds=85140))
    assert spotify_import._spotify_reason(e) == PHRASE
    assert spotify_download.reason_for(e) == PHRASE


async def test_artist_photos_fall_back_to_deezer(world, monkeypatch):
    async def deezer(name):
        return "https://deezer.example/photo.jpg"
    monkeypatch.setattr(artist_images, "_search", deezer)
    blocked(world)
    assert await artist_images._lookup("Nadie Conocido") == ("https://deezer.example/photo.jpg", "deezer")
    assert world.spotify.requests == []


@pytest.fixture
def downloads(monkeypatch):
    """This copy's download manager: other modules put the installed server's backend first on the
    path, so a plain `from main import ...` could run the code that is deployed, not this one."""
    backend = Path(__file__).resolve().parents[2] / "backend"
    monkeypatch.syspath_prepend(str(backend))
    spec = importlib.util.spec_from_file_location("brake_downloader", backend / "downloader.py")
    downloader = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(downloader)
    monkeypatch.setitem(sys.modules, "main", types.SimpleNamespace(download_manager=downloader.DownloadManager()))


def track(name: str, images: list) -> dict:
    return {"id": name, "name": name, "duration_ms": 1000, "artists": [{"name": "Uno"}, {"name": "Dos"}],
            "album": {"name": "Disco", "images": images}, "external_urls": {"spotify": f"https://x/{name}"}}


async def search(client, token):
    return await client.get("/admin/sources/search", params={"q": "x"},
                            headers={"Authorization": f"Bearer {token}"})


async def test_admin_search_results_and_missing_covers(world, client, admin_token, downloads):
    world.spotify.body = {"tracks": {"items": [
        track("two", [{"url": "big"}, {"url": "medium"}]), track("one", [{"url": "only"}]), track("none", [])]}}
    r = await search(client, admin_token)
    assert r.status_code == 200, r.text
    results = r.json()["results"]
    assert [x["artworkUrl"] for x in results] == ["medium", "only", ""]
    assert results[0] == {"id": "two", "source": "spotify", "kind": "track", "title": "two", "artist": "Uno, Dos",
                          "album": "Disco", "duration": 1, "artworkUrl": "medium", "url": "https://x/two"}


async def test_admin_search_without_credentials_or_with_a_failure_is_empty(world, client, admin_token, monkeypatch, downloads):
    world.spotify.api = [httpx.Response(400, json={})]
    assert (await search(client, admin_token)).json() == {"results": []}
    monkeypatch.setattr(config, "SPOTIFY_CLIENT_ID", "")
    n = len(world.spotify.requests)
    assert (await search(client, admin_token)).json() == {"results": []}
    assert len(world.spotify.requests) == n


async def test_admin_search_says_there_is_a_pause(world, client, admin_token, downloads):
    blocked(world)
    r = await search(client, admin_token)
    assert r.status_code == 503
    assert r.json() == {"message": PHRASE, "code": "spotify_rate_limited",
                        "retryAt": (START + timedelta(seconds=85140)).isoformat()}
    assert r.headers["Retry-After"] == "85140" and world.spotify.requests == []


async def test_status_and_import_during_a_pause(world, client, user_token):
    headers = {"Authorization": f"Bearer {user_token}"}
    assert (await client.get("/spotify/status", headers=headers)).json()["blockedUntil"] is None
    # Metadata already cached would otherwise let the import be created.
    spotify._public_meta[PL_ID] = (spotify.time.time(), {"id": PL_ID, "name": "Lista", "public": True})
    blocked(world)
    status = (await client.get("/spotify/status", headers=headers)).json()
    assert status["blockedUntil"] == (START + timedelta(seconds=85140)).isoformat()
    before = (await client.get("/spotify/imports", headers=headers)).json()["total"]
    r = await client.post("/spotify/imports", json={"playlist": PL_ID}, headers=headers)
    assert r.status_code == 503 and r.json()["code"] == "spotify_rate_limited"
    assert r.json()["message"] == PHRASE and r.headers["Retry-After"] == "85140"
    assert (await client.get("/spotify/imports", headers=headers)).json()["total"] == before
    link = await client.get("/spotify/public", params={"link": f"https://open.spotify.com/playlist/{PL_ID[::-1]}"},
                            headers=headers)
    assert link.status_code == 503 and world.spotify.requests == []


async def test_an_import_that_is_reading_when_the_pause_arrives_fails_with_the_phrase(world):
    world.spotify.api = [httpx.Response(200, json={"id": PL_ID, "name": "Lista", "public": True}),
                         too_many(85140)]
    row = spotify_import.create("brake-user", PL_ID, "Lista", None, False)
    try:
        await spotify_import.run_import(row["id"])
        done = spotify_import.get(row["id"], "brake-user")
        assert (done["status"], done["error"]) == ("failed", PHRASE)
    finally:
        with connect() as conn:
            conn.execute("DELETE FROM v1_spotify_imports WHERE user_id='brake-user'")
