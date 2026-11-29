"""GET /tracks/{id}/share-link: mapping hit, Spotify search fallback, Odesli success/failure/timeout, cache, auth."""
from __future__ import annotations

import httpx
import pytest

pytestmark = pytest.mark.asyncio

SID = "4uLU6hMCjMI75M1A2tKUQC"
SID2 = "7ouMYWpwJ422jRcDASZB7P"


def auth(tok):
    return {"Authorization": f"Bearer {tok}"}


@pytest.fixture(autouse=True)
def clean(monkeypatch):
    from nocturne_api import config, share_link, spotify
    from nocturne_api.db import connect
    monkeypatch.setattr(config, "SPOTIFY_CLIENT_ID", "cid")
    monkeypatch.setattr(config, "SPOTIFY_CLIENT_SECRET", "csecret")
    share_link._odesli_calls.clear()
    share_link._cc_token.update(value=None, exp=0.0)
    import database as nova_db
    conn = nova_db.connect()
    conn.execute("DELETE FROM tracks WHERE id LIKE 'sl_%'")
    conn.execute("INSERT INTO tracks VALUES ('sl_a','Never Gonna Give You Up','Rick Astley','Album',213,'/tmp/x.mp3',NULL,'2026-01-01T00:00:00+00:00',NULL,NULL,NULL,NULL,0,NULL)")
    conn.commit()
    conn.close()
    with connect() as c:
        c.execute("DELETE FROM v1_share_links")
        c.execute("DELETE FROM v1_spotify_track_map WHERE track_id LIKE 'sl_%'")
        c.commit()
    yield
    monkeypatch.setattr(spotify, "_transport", None)


class Net:
    """Mock of accounts.spotify.com, api.spotify.com and api.song.link."""

    def __init__(self, search_items=None, odesli="ok"):
        self.search_items = search_items if search_items is not None else []
        self.odesli = odesli
        self.calls: list[str] = []

    def handler(self, req: httpx.Request) -> httpx.Response:
        self.calls.append(req.url.host + req.url.path)
        if req.url.host == "accounts.spotify.com":
            return httpx.Response(200, json={"access_token": "tok", "expires_in": 3600})
        if req.url.host == "api.spotify.com":
            assert req.url.path == "/v1/search"
            return httpx.Response(200, json={"tracks": {"items": self.search_items}})
        if req.url.host == "api.song.link":
            assert "userCountry=ES" in str(req.url)
            if self.odesli == "timeout":
                raise httpx.ReadTimeout("slow")
            if self.odesli == "error":
                return httpx.Response(500)
            return httpx.Response(200, json={
                "pageUrl": "https://song.link/s/" + SID,
                "linksByPlatform": {
                    "spotify": {"url": f"https://open.spotify.com/track/{SID}"},
                    "appleMusic": {"url": "https://music.apple.com/es/album/x/1?i=2"},
                    "youtube": {"url": "https://www.youtube.com/watch?v=abc"},
                    "deezer": {"url": "http://insecure.example/x"},          # dropped: not https
                    "pandora": {"url": "https://pandora.com/x"},              # dropped: not listed
                }})
        return httpx.Response(404)


def install(monkeypatch, net: Net):
    from nocturne_api import spotify
    monkeypatch.setattr(spotify, "_transport", httpx.MockTransport(net.handler))


def hit(sid=SID, name="Never Gonna Give You Up", artist="Rick Astley", ms=213000):
    return {"id": sid, "name": name, "duration_ms": ms, "artists": [{"name": artist}]}


def map_track(sid=SID):
    from nocturne_api.db import connect
    with connect() as c:
        c.execute("INSERT OR REPLACE INTO v1_spotify_track_map VALUES (?,?,?,?)", (sid, "sl_a", "t", "2026-01-01"))
        c.commit()


async def test_requires_auth_and_404(client, user_token):
    assert (await client.get("/tracks/sl_a/share-link")).status_code == 401
    assert (await client.get("/tracks/nope/share-link", headers=auth(user_token))).status_code == 404


async def test_mapping_hit_with_odesli(client, user_token, monkeypatch):
    map_track()
    net = Net()
    install(monkeypatch, net)
    d = (await client.get("/tracks/sl_a/share-link", headers=auth(user_token))).json()
    assert d["found"] is True
    assert d["url"] == d["pageUrl"] == "https://song.link/s/" + SID
    assert d["spotifyUrl"] == f"https://open.spotify.com/track/{SID}"
    assert set(d["links"]) == {"spotify", "appleMusic", "youtube"}
    assert "api.spotify.com/v1/search" not in net.calls          # mapping: no Spotify search
    assert "stream" not in str(d).lower()


async def test_search_fallback_picks_title_artist_duration(client, user_token, monkeypatch):
    net = Net(search_items=[hit(SID2, ms=300000), hit(SID, ms=214000), hit("1" * 22, name="Other")])
    install(monkeypatch, net)
    d = (await client.get("/tracks/sl_a/share-link", headers=auth(user_token))).json()
    assert d["found"] and d["spotifyUrl"].endswith(SID)
    from nocturne_api.db import connect
    with connect() as c:
        assert c.execute("SELECT spotify_id FROM v1_share_links WHERE track_id='sl_a'").fetchone()[0] == SID


async def test_not_found_is_cached(client, user_token, monkeypatch):
    net = Net(search_items=[hit(ms=400000)])
    install(monkeypatch, net)
    assert (await client.get("/tracks/sl_a/share-link", headers=auth(user_token))).json() == {"found": False}
    n = len(net.calls)
    assert (await client.get("/tracks/sl_a/share-link", headers=auth(user_token))).json() == {"found": False}
    assert len(net.calls) == n


@pytest.mark.parametrize("mode", ["timeout", "error"])
async def test_odesli_failure_falls_back_to_spotify_url(client, user_token, monkeypatch, mode):
    map_track()
    net = Net(odesli=mode)
    install(monkeypatch, net)
    d = (await client.get("/tracks/sl_a/share-link", headers=auth(user_token))).json()
    assert d["found"] and d["pageUrl"] is None and d["url"] == f"https://open.spotify.com/track/{SID}"
    assert list(d["links"]) == ["spotify"]


async def test_success_cached_and_failure_retried_later(client, user_token, monkeypatch):
    from nocturne_api import share_link
    from nocturne_api.db import connect
    map_track()
    net = Net()
    install(monkeypatch, net)
    await client.get("/tracks/sl_a/share-link", headers=auth(user_token))
    n = len(net.calls)
    d = (await client.get("/tracks/sl_a/share-link", headers=auth(user_token))).json()
    assert d["pageUrl"] and len(net.calls) == n                   # served from nocturne.db
    # Odesli failure is only cached for a short retry window.
    with connect() as c:
        c.execute("UPDATE v1_share_links SET payload=NULL, odesli_ok=0, checked_at=checked_at-?", (share_link.TTL_ODESLI_RETRY + 5,))
        c.commit()
    d = (await client.get("/tracks/sl_a/share-link", headers=auth(user_token))).json()
    assert d["pageUrl"] and len(net.calls) == n + 1


async def test_odesli_rate_limited_politely(client, user_token, monkeypatch):
    from nocturne_api import share_link
    map_track()
    net = Net()
    install(monkeypatch, net)
    share_link._odesli_calls.extend([__import__("time").monotonic()] * share_link.ODESLI_MAX_PER_MIN)
    d = (await client.get("/tracks/sl_a/share-link", headers=auth(user_token))).json()
    assert d["found"] and d["pageUrl"] is None
    assert not any(c.startswith("api.song.link") for c in net.calls)


async def test_spotify_not_configured_is_not_found(client, user_token, monkeypatch):
    from nocturne_api import config
    monkeypatch.setattr(config, "SPOTIFY_CLIENT_ID", "")
    install(monkeypatch, Net(search_items=[hit()]))
    assert (await client.get("/tracks/sl_a/share-link", headers=auth(user_token))).json() == {"found": False}


async def test_info_advertises_capability(client):
    assert (await client.get("/info")).json()["capabilities"]["shareLink"] is True
