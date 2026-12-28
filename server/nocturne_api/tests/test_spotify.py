"""Tests for Spotify connection (OAuth) and playlist import. No network: Spotify
is an httpx.MockTransport and NOVA's download manager is a fake."""
from __future__ import annotations

import asyncio
import json
import threading
import time
from datetime import datetime, timedelta, timezone
from urllib.parse import parse_qs, urlparse

import httpx
import pytest

pytestmark = pytest.mark.asyncio

ACCESS = "acc-token-SECRET"
REFRESH = "ref-token-SECRET"
PL_ID = "3gCyio5sPiBcOsrvFAKot4"


# ---------------------------------------------------------------------------
# Fixtures / helpers
# ---------------------------------------------------------------------------

@pytest.fixture
def sp_config(monkeypatch):
    from nocturne_api import config
    monkeypatch.setattr(config, "SPOTIFY_CLIENT_ID", "cid123")
    monkeypatch.setattr(config, "SPOTIFY_CLIENT_SECRET", "csecret456")
    monkeypatch.setattr(config, "SPOTIFY_REDIRECT_URI", "https://music.example/v1/spotify/callback")
    monkeypatch.setattr(config, "SPOTIFY_IMPORT_DELAY", 0)
    from nocturne_api import spotify_import
    monkeypatch.setattr(spotify_import, "POLL_INTERVAL", 0.01)
    return config


class FakeSpotify:
    """Minimal Spotify accounts + Web API."""

    def __init__(self):
        self.calls: list[str] = []
        self.token_requests: list[dict] = []
        self.refresh_error: str | None = None
        self.items: list[dict] = []
        self.items_status = 200
        self.playlists = []
        self.access = ACCESS
        self.app_calls: list[str] = []
        self.app_only = False           # the user's own token cannot read the playlist
        self.public = True

    def handler(self, request: httpx.Request) -> httpx.Response:
        path = request.url.path
        self.calls.append(f"{request.method} {path}")
        if request.url.host == "accounts.spotify.com" and path == "/api/token":
            assert request.headers["authorization"].startswith("Basic ")
            form = {k: v[0] for k, v in parse_qs(request.content.decode()).items()}
            self.token_requests.append(form)
            if form["grant_type"] == "authorization_code":
                if form.get("code") != "good-code":
                    return httpx.Response(400, json={"error": "invalid_grant"})
                return httpx.Response(200, json={"access_token": self.access, "token_type": "Bearer",
                                                 "expires_in": 3600, "refresh_token": REFRESH,
                                                 "scope": "playlist-read-private"})
            if form["grant_type"] == "refresh_token":
                if self.refresh_error:
                    return httpx.Response(400, json={"error": self.refresh_error})
                self.access = "acc-token-2"
                return httpx.Response(200, json={"access_token": self.access, "expires_in": 3600})
            if form["grant_type"] == "client_credentials":
                return httpx.Response(200, json={"access_token": "app-token", "expires_in": 3600})
        if request.url.host == "api.spotify.com":
            if request.headers.get("authorization") == "Bearer app-token":
                self.app_calls.append(path)
                if path == f"/v1/playlists/{PL_ID}" and not self.public:
                    return httpx.Response(200, json={"id": PL_ID, "name": "Secreta", "public": False})
            elif self.app_only:
                return httpx.Response(403, json={"error": {"status": 403, "message": "Forbidden"}})
            if request.headers.get("authorization") not in (f"Bearer {self.access}", "Bearer app-token"):
                return httpx.Response(401, json={"error": {"status": 401, "message": "expired"}})
            if path == "/v1/me":
                return httpx.Response(200, json={"id": "spuser", "display_name": "Spotify User"})
            if path == "/v1/me/playlists":
                off = int(request.url.params.get("offset", 0))
                if off == 0 and "page2" not in str(request.url):
                    return httpx.Response(200, json={
                        "items": self.playlists[:1],
                        "next": "https://api.spotify.com/v1/me/playlists?page2=1&offset=1&limit=1"})
                return httpx.Response(200, json={"items": self.playlists[1:], "next": None})
            if path == f"/v1/playlists/{PL_ID}":
                return httpx.Response(200, json={"id": PL_ID, "name": "Favs 2.0", "public": True,
                                                 "images": [{"url": "https://i.scdn.co/a", "width": 640}],
                                                 "owner": {"id": "spuser", "display_name": "Spotify User"}})
            if path == f"/v1/playlists/{PL_ID}/items":
                if self.items_status != 200:
                    return httpx.Response(self.items_status, json={"error": {"status": self.items_status,
                                                                             "message": "Forbidden"}})
                off = int(request.url.params.get("offset", 0))
                page = self.items[off:off + 2]
                nxt = None
                if off + 2 < len(self.items):
                    nxt = f"https://api.spotify.com/v1/playlists/{PL_ID}/items?offset={off + 2}&limit=2"
                return httpx.Response(200, json={"items": page, "next": nxt, "total": len(self.items)})
            if path.startswith("/v1/playlists/"):
                return httpx.Response(404, json={"error": {"status": 404, "message": "Not found"}})
        return httpx.Response(500, json={"error": "unexpected " + str(request.url)})


@pytest.fixture
def fake_spotify(monkeypatch, sp_config):
    from nocturne_api import spotify
    fs = FakeSpotify()
    monkeypatch.setattr(spotify, "_transport", httpx.MockTransport(fs.handler))
    monkeypatch.setattr(spotify, "_app_token", ("", 0.0))
    monkeypatch.setattr(spotify, "_app_lock", None)
    spotify._public_meta.clear()
    return fs


async def _login(client, username: str) -> tuple[dict, str]:
    from nocturne_api.auth import create_account, get_account_by_username
    if not get_account_by_username(username):
        create_account(username, f"{username}-pass-12345")
    r = await client.post("/auth/login", json={"username": username, "password": f"{username}-pass-12345"})
    return {"Authorization": f"Bearer {r.json()['accessToken']}"}, get_account_by_username(username)["id"]


async def _connect(client, username: str) -> tuple[dict, str]:
    from nocturne_api import spotify
    h, uid = await _login(client, username)
    r = await client.get("/spotify/callback", params={"code": "good-code", "state": spotify.make_state(uid)})
    assert r.status_code == 200, r.text
    return h, uid


def _track(tid, name, artists, secs, *, shape="item", **extra):
    t = {"id": tid, "name": name, "type": "track", "duration_ms": secs * 1000,
         "artists": [{"name": a} for a in artists], "album": {"name": name}}
    t.update(extra)
    return {shape: t, "is_local": False}


def _nova_track(tid, title, artist, duration):
    import database as nova_db
    conn = nova_db.connect()
    with conn:
        conn.execute(
            "INSERT OR REPLACE INTO main.tracks(id,title,artist,album,duration,file_path,cover_path,added_at,play_count)"
            " VALUES (?,?,?,?,?,?,?,?,0)",
            (tid, title, artist, None, duration, f"/tmp/{tid}.opus", None, "2026-11-01T00:00:00+00:00"),
        )
    conn.close()


class FakeDownloadManager:
    """Mimics NOVA's DownloadManager: search_youtube / download_youtube / get_job."""

    def __init__(self, results: dict[str, list[dict]]):
        self.results = results
        self.queries: list[str] = []
        self.downloads: list[str] = []
        self.jobs: dict[str, dict] = {}
        self.in_flight = 0
        self.max_in_flight = 0

    async def search_youtube(self, query, limit=8):
        self.queries.append(query)
        return self.results.get(query, [])

    async def download_youtube(self, url, title="", artist=""):
        self.downloads.append(url)
        job_id = f"job{len(self.downloads)}"
        self.jobs[job_id] = {"id": job_id, "status": "downloading", "title": title}
        self.in_flight += 1
        self.max_in_flight = max(self.max_in_flight, self.in_flight)

        async def finish():
            await asyncio.sleep(0.05)
            video = next(r for rs in self.results.values() for r in rs if r["url"] == url)
            # yt-dlp tags YouTube Music uploads with the plain song title (`track`)
            _nova_track("yt_" + video["id"], video.get("track") or video["title"], video["channel"],
                        video["duration"])
            self.jobs[job_id].update(status="done", title=video["title"])
            self.in_flight -= 1

        asyncio.get_running_loop().create_task(finish())
        return job_id

    def get_job(self, job_id):
        return self.jobs.get(job_id)


def _yt(vid, title, channel, duration):
    return {"id": vid, "title": title, "channel": channel, "duration": duration,
            "url": f"https://www.youtube.com/watch?v={vid}"}


async def _wait_worker():
    from nocturne_api import spotify_import
    if spotify_import._worker_task is not None:
        await asyncio.wait_for(spotify_import._worker_task, 10)


# ---------------------------------------------------------------------------
# Pure helpers
# ---------------------------------------------------------------------------

async def test_state_sign_verify():
    from nocturne_api import spotify
    s = spotify.make_state("u_abc")
    assert spotify.verify_state(s) == "u_abc"
    payload, sig = s.rsplit(".", 1)
    assert spotify.verify_state(payload + "." + sig[:-2] + "xx") is None
    assert spotify.verify_state(spotify.make_state("u_abc", ttl=-1)) is None
    assert spotify.verify_state(None) is None
    assert spotify.verify_state("garbage") is None


async def test_encrypt_roundtrip_and_tamper():
    from nocturne_api import spotify
    enc = spotify.encrypt("my-token")
    assert enc and "my-token" not in enc
    assert spotify.decrypt(enc) == "my-token"
    assert spotify.encrypt("my-token") != enc            # random nonce
    tampered = enc[:-4] + ("AAAA" if not enc.endswith("AAAA") else "BBBB")
    assert spotify.decrypt(tampered) is None
    assert spotify.decrypt("s1:%%%") is None


async def test_parse_playlist_id():
    from nocturne_api.spotify import parse_playlist_id as p
    assert p(PL_ID) == PL_ID
    assert p(f"https://open.spotify.com/playlist/{PL_ID}?si=abc") == PL_ID
    assert p(f"https://open.spotify.com/intl-es/playlist/{PL_ID}") == PL_ID
    assert p(f"spotify:playlist:{PL_ID}") == PL_ID
    assert p("https://evil.example/playlist/" + PL_ID) is None
    assert p("https://open.spotify.com/album/" + PL_ID) is None
    assert p("") is None and p(None) is None


async def test_entry_track_shapes():
    from nocturne_api.spotify import entry_track
    assert entry_track(_track("a" * 22, "X", ["Y"], 100))[0]["name"] == "X"
    assert entry_track(_track("a" * 22, "X", ["Y"], 100, shape="track"))[0]["name"] == "X"
    assert entry_track({"item": {"id": "e", "name": "Ep", "type": "episode"}})[0] is None
    # local files are kept (searched by name), with a stable synthetic id
    assert entry_track({"is_local": True, "track": {"id": None, "name": "L", "type": "track"}})[0]["id"].startswith("local:")
    assert entry_track({"track": None})[0] is None


async def test_pick_youtube_rejects_wrong_versions_and_durations():
    from nocturne_api import spotify_import as si
    cand = si.spotify_candidate({"name": "Reloj", "artists": [{"name": "Rauw Alejandro"}],
                                 "duration_ms": 228000})
    results = [
        _yt("a", "Rauw Alejandro - Reloj (Remix)", "Rauw Alejandro", 228),
        _yt("b", "Rauw Alejandro - Reloj (Official Video)", "Rauw Alejandro", 290),
        _yt("c", "Reloj - Otro Artista", "Otro Artista", 228),
        _yt("d", "Rauw Alejandro, Anuel AA - Reloj (Official Video)", "Rauw Alejandro", 231),
    ]
    assert si.pick_youtube(cand, results)["id"] == "d"
    assert si.pick_youtube(cand, results[:3]) is None


# ---------------------------------------------------------------------------
# Connection endpoints
# ---------------------------------------------------------------------------

async def test_not_configured(client, monkeypatch):
    from nocturne_api import config
    monkeypatch.setattr(config, "SPOTIFY_CLIENT_ID", "")
    monkeypatch.setattr(config, "SPOTIFY_CLIENT_SECRET", "")
    h, _ = await _login(client, "sp_none")
    r = await client.get("/spotify/status", headers=h)
    assert r.json() == {"configured": False, "connected": False, "blockedUntil": None}
    assert (await client.post("/spotify/authorize", headers=h)).status_code == 503
    assert (await client.get("/info")).json()["capabilities"]["spotifyImport"] is False


async def test_authorize_url(client, sp_config):
    from nocturne_api import spotify
    h, uid = await _login(client, "sp_auth")
    r = await client.post("/spotify/authorize", headers=h)
    assert r.status_code == 200
    u = urlparse(r.json()["url"])
    q = {k: v[0] for k, v in parse_qs(u.query).items()}
    assert u.netloc == "accounts.spotify.com" and u.path == "/authorize"
    assert q["client_id"] == "cid123" and q["response_type"] == "code"
    assert q["redirect_uri"] == "https://music.example/v1/spotify/callback"
    assert q["scope"] == "playlist-read-private playlist-read-collaborative"
    assert spotify.verify_state(q["state"]) == uid
    assert "csecret456" not in r.text
    assert (await client.get("/info")).json()["capabilities"]["spotifyImport"] is True
    assert (await client.post("/spotify/authorize")).status_code == 401


async def test_callback_connects_and_encrypts(client, fake_spotify):
    from nocturne_api.db import connect
    h, uid = await _connect(client, "sp_cb")
    with connect() as conn:
        row = dict(conn.execute("SELECT * FROM v1_spotify_tokens WHERE user_id=?", (uid,)).fetchone())
    assert ACCESS not in json.dumps(row) and REFRESH not in json.dumps(row)
    assert fake_spotify.token_requests[0]["redirect_uri"] == "https://music.example/v1/spotify/callback"

    r = await client.get("/spotify/status", headers=h)
    d = r.json()
    assert d["configured"] and d["connected"]
    assert d["account"] == {"id": "spuser", "displayName": "Spotify User"}
    exp = datetime.fromisoformat(d["expiresAt"])
    assert timedelta(days=179) < exp - datetime.now(timezone.utc) <= timedelta(days=180)

    assert (await client.delete("/spotify/connection", headers=h)).status_code == 204
    assert (await client.get("/spotify/status", headers=h)).json()["connected"] is False


async def test_callback_errors(client, fake_spotify):
    from nocturne_api import spotify
    _, uid = await _login(client, "sp_cberr")
    r = await client.get("/spotify/callback", params={"error": "access_denied", "state": spotify.make_state(uid)})
    assert r.status_code == 200 and "cancelada" in r.text.lower()
    assert "text/html" in r.headers["content-type"]
    r = await client.get("/spotify/callback", params={"code": "good-code", "state": "forged.state"})
    assert r.status_code == 400
    r = await client.get("/spotify/callback", params={"code": "bad", "state": spotify.make_state(uid)})
    assert r.status_code == 502
    assert spotify.get_connection(uid) is None
    r = await client.get("/spotify/callback", params={"code": "good-code", "state": spotify.make_state(uid)})
    assert "Spotify conectado" in r.text


async def test_refresh_and_invalid_grant(client, fake_spotify):
    from nocturne_api import spotify
    from nocturne_api.db import connect
    h, uid = await _connect(client, "sp_refresh")
    fake_spotify.playlists = [{"id": "p1", "name": "One", "public": False, "images": [],
                               "owner": {"id": "spuser", "display_name": "S"}, "items": {"total": 3}},
                              {"id": "p2", "name": "Two", "public": True, "images": None,
                               "owner": {"id": "o"}, "tracks": {"total": 7}}]
    # force expiry -> automatic refresh
    with connect() as conn:
        conn.execute("UPDATE v1_spotify_tokens SET expires_at=? WHERE user_id=?",
                     ((datetime.now(timezone.utc) - timedelta(minutes=1)).isoformat(), uid))
    r = await client.get("/spotify/playlists", headers=h)
    assert r.status_code == 200, r.text
    items = r.json()["items"]
    assert [p["id"] for p in items] == ["p1", "p2"]
    assert items[0]["trackCount"] == 3 and items[1]["trackCount"] == 7
    assert items[1]["image"] is None and items[0]["public"] is False
    assert fake_spotify.token_requests[-1]["grant_type"] == "refresh_token"
    assert spotify.decrypt(spotify.get_connection(uid)["access_token"]) == "acc-token-2"
    # refresh token kept when Spotify doesn't send a new one
    assert spotify.decrypt(spotify.get_connection(uid)["refresh_token"]) == REFRESH

    # revoked -> disconnected
    fake_spotify.refresh_error = "invalid_grant"
    with connect() as conn:
        conn.execute("UPDATE v1_spotify_tokens SET expires_at=? WHERE user_id=?",
                     ((datetime.now(timezone.utc) - timedelta(minutes=1)).isoformat(), uid))
    r = await client.get("/spotify/playlists", headers=h)
    assert r.status_code == 409 and r.json()["code"] == "spotify_not_connected"
    st = (await client.get("/spotify/status", headers=h)).json()
    assert st["connected"] is False and st["expiresAt"]          # expiry kept when known


async def test_status_after_refresh_expiry(client, fake_spotify):
    from nocturne_api.db import connect
    h, uid = await _connect(client, "sp_expired")
    with connect() as conn:
        conn.execute("UPDATE v1_spotify_tokens SET refresh_expires_at=? WHERE user_id=?",
                     ((datetime.now(timezone.utc) - timedelta(days=1)).isoformat(), uid))
    st = (await client.get("/spotify/status", headers=h)).json()
    assert st["connected"] is False and st["expiresAt"]


async def test_own_playlists_need_a_connection(client, fake_spotify):
    h, _ = await _login(client, "sp_never")
    for path in ("/spotify/playlists", f"/spotify/playlists/{PL_ID}"):          # importing by link needs no connection
        r = await client.get(path, headers=h)
        assert r.status_code == 409, path
        assert r.json()["code"] == "spotify_not_connected"


async def test_unreadable_playlist_message(client, fake_spotify):
    h, _ = await _connect(client, "sp_unreadable")
    r = await client.get("/spotify/playlists/" + "B" * 22, headers=h)
    assert r.status_code == 404 and "editorial" in r.json()["message"]
    r = await client.get(f"/spotify/playlists/{PL_ID}", headers=h)
    assert r.status_code == 200 and r.json()["name"] == "Favs 2.0"


async def test_import_requires_valid_id(client, fake_spotify):
    h, _ = await _connect(client, "sp_badid")
    r = await client.post("/spotify/imports", json={"playlist": "https://example.com/x"}, headers=h)
    assert r.status_code == 400
    r = await client.post("/spotify/imports", json={"playlist": "B" * 22}, headers=h)
    assert r.status_code == 404


# ---------------------------------------------------------------------------
# Import job
# ---------------------------------------------------------------------------

async def test_full_import(client, fake_spotify, monkeypatch):
    from nocturne_api import spotify_import
    _nova_track("lib_reloj", "Rauw Alejandro, Anuel AA - Reloj (Official Video)", "Rauw Alejandro", 228)
    _nova_track("lib_hitboy", "DUKI x KHEA - HITBOY", "Duki", 181)
    fake_spotify.items = [
        _track("1" * 22, "HITBOY", ["Duki", "KHEA"], 181),
        {"item": {"id": "ep", "name": "Some podcast", "type": "episode"}},
        _track("2" * 22, "Canción Nueva", ["Artista Nuevo"], 200, shape="track"),
        _track("3" * 22, "Reloj", ["Rauw Alejandro", "Anuel AA"], 228),
        _track("4" * 22, "Otra Nueva", ["Artista Nuevo"], 150),
        _track("5" * 22, "Sin Resultado", ["Nadie"], 100),
        _track("3" * 22, "Reloj", ["Rauw Alejandro", "Anuel AA"], 228),   # repeated entry
        {"track": {"id": None, "name": "local.mp3", "type": "track", "is_local": True}, "is_local": True},
    ]
    dm = FakeDownloadManager({
        "Artista Nuevo - Canción Nueva": [
            _yt("bad1", "Artista Nuevo - Canción Nueva (Slowed)", "Artista Nuevo", 260),
            _yt("good1", "Artista Nuevo - Canción Nueva (Video Oficial)", "Artista Nuevo", 201)],
        "Artista Nuevo - Otra Nueva": [dict(_yt("good2", "Artista Nuevo - Otra Nueva", "Artista Nuevo - Topic", 151),
                                            track="Otra Nueva")],
        "Nadie - Sin Resultado": [_yt("x", "Something else entirely", "Random", 100)],
    })
    monkeypatch.setattr(spotify_import, "get_download_manager", lambda: dm)
    known = {}
    monkeypatch.setattr(spotify_import, "enqueue_postprocess", lambda tasks: known.update({t: k for t, _, k in tasks}))

    h, uid = await _connect(client, "sp_importer")
    r = await client.post("/spotify/imports", json={"playlist": f"https://open.spotify.com/playlist/{PL_ID}?si=x"},
                          headers=h)
    assert r.status_code == 202, r.text
    imp = r.json()
    assert imp["status"] == "queued"
    assert imp["spotifyPlaylist"] == {"id": PL_ID, "name": "Favs 2.0", "image": "https://i.scdn.co/a"}

    # same playlist while active -> same import
    r2 = await client.post("/spotify/imports", json={"playlist": PL_ID}, headers=h)
    assert r2.json()["id"] == imp["id"]

    await _wait_worker()
    d = (await client.get(f"/spotify/imports/{imp['id']}", headers=h)).json()
    assert d["status"] == "done", d
    assert d["total"] == 8                    # 6 track entries (Reloj twice) + episode + local file
    assert d["matched"] == 3 and d["downloaded"] == 2 and d["failed"] == 3 and d["pending"] == 0
    reasons = {f["title"]: f["reason"] for f in d["failures"]}
    assert "Sin Resultado" in reasons and "STREAM" in reasons["Sin Resultado"]
    assert any("Episodio" in f["reason"] for f in d["failures"])
    # the local file is no longer skipped: it was searched on YouTube and not found
    assert "STREAM" in reasons["local.mp3"]
    assert d["finishedAt"]
    assert dm.downloads == ["https://www.youtube.com/watch?v=good1", "https://www.youtube.com/watch?v=good2"]
    assert dm.max_in_flight <= 2
    assert known == {"lib_hitboy": True, "lib_reloj": True, "yt_good1": False, "yt_good2": False}

    p = (await client.get(f"/playlists/{d['playlistId']}", headers=h)).json()
    assert p["name"] == "Favs 2.0" and p["description"] == "Importada de Spotify"
    assert p["owner"]["id"] == uid and p["editable"] is True
    # the repeated Spotify entry is a second occurrence at its Spotify position
    assert [t["id"] for t in p["tracks"]] == ["lib_hitboy", "yt_good1", "lib_reloj", "yt_good2", "lib_reloj"]
    assert len({t["entryId"] for t in p["tracks"]}) == 5

    lst = (await client.get("/spotify/imports", headers=h)).json()
    assert lst["items"][0]["id"] == imp["id"]

    # re-import: reuses the playlist, nothing downloaded twice (track map)
    dm.downloads.clear()
    r = await client.post("/spotify/imports", json={"playlist": PL_ID}, headers=h)
    await _wait_worker()
    d2 = (await client.get(f"/spotify/imports/{r.json()['id']}", headers=h)).json()
    assert d2["playlistId"] == d["playlistId"]
    assert d2["matched"] == 5 and d2["downloaded"] == 0
    assert dm.downloads == []
    p2 = (await client.get(f"/playlists/{d['playlistId']}", headers=h)).json()
    assert [t["id"] for t in p2["tracks"]] == ["lib_hitboy", "yt_good1", "lib_reloj", "yt_good2", "lib_reloj"]

    # other users can't see the import
    h2, _ = await _login(client, "sp_other")
    assert (await client.get(f"/spotify/imports/{imp['id']}", headers=h2)).status_code == 404


async def test_import_without_download(client, fake_spotify, monkeypatch):
    from nocturne_api import spotify_import
    fake_spotify.items = [_track("6" * 22, "Nunca Existió", ["Fantasma"], 120)]
    monkeypatch.setattr(spotify_import, "get_download_manager", lambda: pytest.fail("no downloads"))
    h, _ = await _connect(client, "sp_nodl")
    r = await client.post("/spotify/imports", json={"playlist": PL_ID, "download": False}, headers=h)
    await _wait_worker()
    d = (await client.get(f"/spotify/imports/{r.json()['id']}", headers=h)).json()
    assert d["status"] == "done" and d["failed"] == 1 and d["downloaded"] == 0
    assert "descarga desactivada" in d["failures"][0]["reason"]
    assert d["failures"][0]["artists"] == ["Fantasma"]


async def test_import_items_forbidden(client, fake_spotify):
    fake_spotify.items_status = 403
    h, _ = await _connect(client, "sp_forbid")
    r = await client.post("/spotify/imports", json={"playlist": PL_ID}, headers=h)
    await _wait_worker()
    d = (await client.get(f"/spotify/imports/{r.json()['id']}", headers=h)).json()
    assert d["status"] == "failed" and "Spotify" in d["error"]


async def test_cancel_and_restart_recovery(client, fake_spotify):
    from nocturne_api import spotify_import
    from nocturne_api.db import connect
    h, uid = await _connect(client, "sp_cancel")
    row = spotify_import.create(uid, PL_ID, "Favs", None, True)
    r = await client.delete(f"/spotify/imports/{row['id']}", headers=h)
    assert r.status_code == 200 and r.json()["status"] == "cancelled"

    row2 = spotify_import.create(uid, "7" * 22, "Otra", None, True)
    with connect() as conn:
        conn.execute("UPDATE v1_spotify_imports SET status='downloading' WHERE id=?", (row2["id"],))
    assert spotify_import.recover_interrupted() >= 1
    d = (await client.get(f"/spotify/imports/{row2['id']}", headers=h)).json()
    assert d["status"] == "failed" and "reinici" in d["error"]
    # cancelled stays cancelled
    d = (await client.get(f"/spotify/imports/{row['id']}", headers=h)).json()
    assert d["status"] == "cancelled"


# ── entry_track: local files and unplayable tracks are still importable ──────

def test_entry_track_local_file_gets_stable_synthetic_id():
    from nocturne_api import spotify
    entry = {"is_local": True, "track": {"id": None, "type": "track", "name": "Mi Tema",
             "artists": [{"name": "Artista Local", "id": None}], "duration_ms": 201000, "is_local": True}}
    t1, r1 = spotify.entry_track(entry)
    t2, _ = spotify.entry_track(entry)
    assert r1 is None and t1["id"].startswith("local:") and t1["id"] == t2["id"]
    other = {"is_local": True, "track": {**entry["track"], "name": "Otro Tema"}}
    assert spotify.entry_track(other)[0]["id"] != t1["id"]


def test_entry_track_unplayable_and_idless_tracks_are_kept():
    from nocturne_api import spotify
    t, r = spotify.entry_track({"track": {"id": "abc", "type": "track", "name": "X", "is_playable": False,
                                          "artists": [{"name": "Y"}], "duration_ms": 1000}})
    assert r is None and t["id"] == "abc"
    t, r = spotify.entry_track({"track": {"id": None, "type": "track", "name": "Sin Id", "artists": [], "duration_ms": 1}})
    assert r is None and t["id"].startswith("local:")


def test_entry_track_still_skips_episodes_missing_and_untitled():
    from nocturne_api import spotify
    assert spotify.entry_track({"track": None})[0] is None
    assert spotify.entry_track({"track": {"id": "e1", "type": "episode", "name": "Pod"}})[1].startswith("Episodio")
    assert spotify.entry_track({"track": {"id": "t", "type": "track", "name": "  "}})[0] is None


# ── import speed: CPU-based concurrency and YouTube throttle back-off ─────────

def test_import_concurrency_follows_cpus_and_override(monkeypatch):
    from nocturne_api import config
    monkeypatch.setattr(config, "SPOTIFY_IMPORT_CONCURRENCY_RAW", "auto")
    monkeypatch.setattr(config.os, "sched_getaffinity", lambda _p: set(range(6)))
    assert config.spotify_import_concurrency() == 6
    monkeypatch.setattr(config.os, "sched_getaffinity", lambda _p: {0})
    assert config.spotify_import_concurrency() == 2          # floor
    monkeypatch.setattr(config.os, "sched_getaffinity", lambda _p: set(range(32)))
    assert config.spotify_import_concurrency() == 8          # ceiling
    monkeypatch.setattr(config, "SPOTIFY_IMPORT_CONCURRENCY_RAW", "3")
    assert config.spotify_import_concurrency() == 3
    monkeypatch.setattr(config, "SPOTIFY_IMPORT_CONCURRENCY_RAW", "99")
    assert config.spotify_import_concurrency() == 8


def test_throttle_detection_and_pause(monkeypatch):
    import asyncio
    from nocturne_api import spotify_import as si
    assert si._is_throttled("Falló la descarga: ERROR: HTTP Error 429: Too Many Requests")
    assert si._is_throttled("Sign in to confirm you're not a bot")
    assert not si._is_throttled("No se encontró en YouTube una versión que coincida")
    monkeypatch.setattr(si, "THROTTLE_PAUSE", 0.05)
    monkeypatch.setattr(si, "_throttle_until", 0.0)
    si._trip_throttle()
    assert si._throttle_until > 0
    asyncio.run(si._wait_throttle())                         # returns once the pause is over


async def test_reimport_keeps_manual_entries_anchored(client, fake_spotify):
    from nocturne_api import playlists as pl
    for i, (t, a) in enumerate([("Uno", "Ar1"), ("Dos", "Ar2"), ("Tres", "Ar3"), ("Cuatro", "Ar4"),
                                ("Cinco", "Ar5"), ("Manual", "ArM")]):
        _nova_track(f"re_{i}", f"{a} - {t}", a, 200 + i)
    sp = [_track("R" + str(i) * 21, n, [f"Ar{i + 1}"], 200 + i) for i, n in enumerate(["Uno", "Dos", "Tres", "Cuatro", "Cinco"])]
    fake_spotify.items = sp[:4]
    h, _ = await _connect(client, "sp_reimport")

    async def run(**body):
        r = await client.post("/spotify/imports", json={"playlist": PL_ID, "download": False, **body}, headers=h)
        await _wait_worker()
        return (await client.get(f"/spotify/imports/{r.json()['id']}", headers=h)).json()

    d = await run()
    pid = d["playlistId"]
    assert pl.playlist_track_ids(pid) == ["re_0", "re_1", "re_2", "re_3"]
    ids_before = {t: e for e, t in pl.playlist_entries(pid)}
    # the user adds a manual song (and a manual copy of Uno) after Dos / Tres
    import database as nova_db
    pl.append_tracks(pid, ["re_5"])
    pl.append_tracks(pid, ["re_0"], allow_duplicates=True)
    manual = [e for e, _ in pl.playlist_entries(pid)][-2:]
    pl.set_entry_order(pid, [ids_before["re_0"], ids_before["re_1"], manual[0], ids_before["re_2"],
                             manual[1], ids_before["re_3"]])
    await asyncio.sleep(1.1)
    # Spotify: Cinco inserted at the top, Dos removed
    fake_spotify.items = [sp[4], sp[0], sp[2], sp[3]]
    d = await run()
    assert d["status"] == "done", d
    got = pl.playlist_track_ids(pid)
    # Cinco first, Uno, [Dos kept (gone): follows Uno], Manual follows Dos, Tres, manual Uno copy, Cuatro
    assert got == ["re_4", "re_0", "re_1", "re_5", "re_2", "re_0", "re_3"], got
    now = {e: t for e, t in pl.playlist_entries(pid)}
    assert all(e in now for e in ids_before.values()) and all(e in now for e in manual)   # entry ids kept
    assert [f["title"] for f in d["failures"] if f.get("kind") == "removed_from_spotify"] == ["Ar2 - Dos"]
    assert d["failed"] == 0

    d = await run(removeMissing=True)
    assert pl.playlist_track_ids(pid) == ["re_4", "re_0", "re_5", "re_2", "re_0", "re_3"]
    assert ids_before["re_1"] not in {e for e, _ in pl.playlist_entries(pid)}
    assert "eliminada" in [f["reason"] for f in d["failures"]][0]


# ── importing by link, without a Spotify account ─────────────────────────────

async def test_public_link_preview(client, fake_spotify):
    h, _ = await _login(client, "sp_link")
    assert (await client.get("/spotify/public", params={"link": PL_ID})).status_code == 401
    for link in (f"https://open.spotify.com/playlist/{PL_ID}?si=abc", f"https://open.spotify.com/intl-es/playlist/{PL_ID}", f"spotify:playlist:{PL_ID}"):
        r = await client.get("/spotify/public", params={"link": link}, headers=h)
        assert r.status_code == 200 and r.json()["name"] == "Favs 2.0", link
    assert fake_spotify.app_calls == [f"/v1/playlists/{PL_ID}"]                   # cached; one app token
    assert [t["grant_type"] for t in fake_spotify.token_requests] == ["client_credentials"]
    for bad in ("https://example.com/playlist/" + PL_ID, "https://open.spotify.com/track/" + PL_ID, "hola", "https://open.spotify.com.evil.com/playlist/" + PL_ID):
        r = await client.get("/spotify/public", params={"link": bad}, headers=h)
        assert r.status_code == 400 and "open.spotify.com/playlist" in r.json()["message"], bad
    r = await client.get("/spotify/public", params={"link": "B" * 22}, headers=h)
    assert r.status_code == 404 and "no encuentra" in r.json()["message"]


async def test_private_playlist_is_refused_with_instructions(client, fake_spotify):
    fake_spotify.public = False
    h, _ = await _login(client, "sp_priv")
    r = await client.get("/spotify/public", params={"link": PL_ID}, headers=h)
    assert r.status_code == 403 and r.json()["code"] == "spotify_private" and "pública" in r.json()["message"]
    assert "Secreta" not in r.text
    r = await client.post("/spotify/imports", json={"playlist": PL_ID}, headers=h)
    assert r.status_code == 403 and r.json()["code"] == "spotify_private"


async def test_link_import_reads_everything_with_the_app_token(client, fake_spotify, monkeypatch):
    from nocturne_api import spotify_import as si
    monkeypatch.setattr(si, "ensure_worker", lambda: None)
    fake_spotify.items = [_track("t" * 22, "Test Track", ["Test Artist"], 180), _track("u" * 22, "Nope", ["Nobody"], 100), _track("v" * 22, "Nope 2", ["Nobody"], 90)]
    h, _ = await _login(client, "sp_nolink")
    r = await client.post("/spotify/imports", json={"playlist": PL_ID, "download": False}, headers=h)
    assert r.status_code == 202, r.text
    await si.run_import(r.json()["id"])
    done = (await client.get(f"/spotify/imports/{r.json()['id']}", headers=h)).json()
    assert done["status"] == "done" and done["total"] == 3 and done["spotifyPlaylist"]["name"] == "Favs 2.0"
    assert all(t["grant_type"] == "client_credentials" for t in fake_spotify.token_requests)


async def test_connected_user_falls_back_to_the_public_reading(client, fake_spotify):
    from nocturne_api import spotify
    h, uid = await _connect(client, "sp_fallback")
    fake_spotify.app_only = True
    assert (await spotify.read_meta(uid, PL_ID))["name"] == "Favs 2.0"
    fake_spotify.public = False
    spotify._public_meta.clear()
    with pytest.raises(spotify.PrivatePlaylist):
        await spotify.read_meta(uid, PL_ID)


async def test_import_and_lookup_limits(client, fake_spotify, sp_config, monkeypatch):
    from nocturne_api import routes_spotify, spotify_import as si
    monkeypatch.setattr(si, "ensure_worker", lambda: None)
    monkeypatch.setattr(sp_config, "SPOTIFY_IMPORTS_PER_DAY", 1)
    monkeypatch.setattr(routes_spotify, "LOOKUPS_PER_HOUR", 2)
    h, _ = await _login(client, "sp_limit")
    r = await client.post("/spotify/imports", json={"playlist": PL_ID}, headers=h)
    assert r.status_code == 202
    await client.delete(f"/spotify/imports/{r.json()['id']}", headers=h)
    r = await client.post("/spotify/imports", json={"playlist": PL_ID}, headers=h)
    assert r.status_code == 429 and r.json()["code"] == "rate_limited"
    codes = [(await client.get("/spotify/public", params={"link": PL_ID}, headers=h)).status_code for _ in range(3)]
    assert codes == [200, 200, 429]


async def test_every_app_reader_shares_one_token(client, fake_spotify):
    from nocturne_api import config, lyrics_cleanmeta, share_link, spotify_catalog, spotify_download
    reader = spotify_catalog.SpotifyReader(config.DB_PATH, persist_tokens=False)
    await lyrics_cleanmeta._spotify_get(f"/playlists/{PL_ID}", {})
    await spotify_download._cc_get(f"/playlists/{PL_ID}")
    await spotify_download._paged({"next": f"https://api.spotify.com/v1/playlists/{PL_ID}/items?offset=0"})
    await share_link.search_spotify("Song", "Artist", 200)
    await reader._get("cc", None, f"/playlists/{PL_ID}")
    assert [t["grant_type"] for t in fake_spotify.token_requests] == ["client_credentials"]


def test_the_app_token_does_not_hang_across_event_loops(monkeypatch, sp_config):
    """Background threads run their own loop while the server's may be asking for the token."""
    from nocturne_api import spotify
    asking, release = threading.Event(), threading.Event()

    async def token_request(data):
        if threading.current_thread() is first:
            asking.set()
            await asyncio.get_running_loop().run_in_executor(None, release.wait, 5)
        return {"access_token": "tok", "expires_in": 3600}

    monkeypatch.setattr(spotify, "_token_request", token_request)
    tokens: list[str] = []
    first, second = (threading.Thread(target=lambda: tokens.append(asyncio.run(spotify.app_token())), daemon=True)
                     for _ in range(2))
    first.start()
    assert asking.wait(5)
    second.start()
    second.join(2)
    finished = not second.is_alive()
    release.set()
    first.join(5)
    assert finished and tokens == ["tok", "tok"]
