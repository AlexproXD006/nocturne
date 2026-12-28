"""YouTube streaming: yt-dlp and googlevideo are mocked; nothing touches the network."""
from __future__ import annotations

import asyncio
import json
import os
import time

import pytest

from nocturne_api import config, settings_store, youtube as yt
from nocturne_api.db import connect

VID = "abcdefghijk"
DATA = bytes(range(256)) * 4000          # ~1 MB of "audio"


def H(tok):
    return {"Authorization": f"Bearer {tok}"}


def entry(i, title, channel, dur=200, verified=False, url=None):
    return {"id": i, "title": title, "channel": channel, "uploader": channel, "duration": dur,
            "channel_is_verified": verified, "url": url or f"https://www.youtube.com/watch?v={i}",
            "thumbnails": [{"url": f"https://i.ytimg.com/vi/{i}/hq720.jpg", "width": 1280, "height": 720}]}


@pytest.fixture(autouse=True)
def yt_env(app, tmp_path, monkeypatch):
    monkeypatch.setattr(config, "YT_CACHE_DIR", str(tmp_path / "ytcache"))
    yt._search_cache.clear(); yt._resolved.clear(); yt._meta.clear(); yt._filling.clear(); yt._warming.clear(); yt._videos.clear()
    monkeypatch.setattr(yt, "WARM_ENABLED", False)
    monkeypatch.setattr(yt, "_artists_cache", (time.time() + 1e9, frozenset()))  # no library artists unless a test sets them
    with connect() as c:
        c.execute("DELETE FROM v1_yt_usage"); c.execute("DELETE FROM v1_yt_map")
        c.execute("DELETE FROM v1_settings"); c.execute("UPDATE v1_accounts SET can_stream_youtube=0")
    yield


@pytest.fixture
def enabled():
    settings_store.put_bool(settings_store.YOUTUBE_STREAMING, True)


def fake_info(url="https://rr.googlevideo.com/videoplayback?clen=%d&expire=%d" % (len(DATA), time.time() + 20000), ext="m4a"):
    return {"id": VID, "title": "Rauw Alejandro - Enchule (Official Video)", "channel": "Rauw Alejandro",
            "channel_is_verified": True, "duration": 184, "url": url, "ext": ext, "http_headers": {"User-Agent": "x"}}


# ── cleaning / parsing ───────────────────────────────────────────────────────

def test_clean_title_keeps_feat_and_remix():
    assert yt.clean_title("Enchule (Official Video) [4K]") == "Enchule"
    assert yt.clean_title("Song [Lyrics] (HD)") == "Song"
    assert yt.clean_title("Song (feat. Bad Bunny) (Official Audio)") == "Song (feat. Bad Bunny)"
    assert yt.clean_title("Song (Remix) [Letra]") == "Song (Remix)"
    assert yt.clean_title("Song (Video Oficial)") == "Song"
    assert yt.clean_title("Song ft. X | Canal Z") == "Song ft. X"


def test_title_first_videos_are_swapped_when_the_artist_is_known():
    raw = "TE IMAGINO - MYKE TOWERS | Audio Oficial (2026)"
    # a label's channel, artist unknown: keep the usual "Artist - Title" reading
    assert yt.parse_artist_title(raw, "Roma Records", known=frozenset()) == ("TE IMAGINO", "MYKE TOWERS")
    # the second half is an artist of the library -> swapped
    assert yt.parse_artist_title(raw, "Roma Records", known=frozenset({"myketowers"})) == ("MYKE TOWERS", "TE IMAGINO")
    # or it is the channel's own name
    assert yt.parse_artist_title("Enchule - Rauw Alejandro", "Rauw Alejandro", known=frozenset()) == ("Rauw Alejandro", "Enchule")
    # both halves known: the usual order wins
    assert yt.parse_artist_title("Bad Bunny - Rosalia", "x", known=frozenset({"badbunny", "rosalia"})) == ("Bad Bunny", "Rosalia")


def test_known_artists_splits_collaborations(monkeypatch):
    class Lib:
        def execute(self, _sql):
            return [("Myke Towers, Bad Bunny",), ("Wisin y Yandel",), ("J",)]
        def close(self):
            pass
    import database as nova_db
    monkeypatch.setattr(nova_db, "connect", lambda: Lib())
    monkeypatch.setattr(yt, "_artists_cache", (0.0, frozenset()))
    assert yt.known_artists() == frozenset({"myketowers", "badbunny", "wisin", "yandel"})


def test_parse_artist_title():
    assert yt.parse_artist_title("Rauw Alejandro - Enchule (Official Video)", "Rauw Alejandro") == ("Rauw Alejandro", "Enchule")
    assert yt.parse_artist_title("DtMF", "Bad Bunny - Topic") == ("Bad Bunny", "DtMF")
    assert yt.parse_artist_title("Some Title", "ArtistVEVO") == ("Artist", "Some Title")


def test_filters_and_ranking():
    es = [
        entry("lyricsvid01", "Rauw - Enchule (Letra/Lyrics)", "sunday", verified=True),
        entry("longmixvid1", "Enchule 1 hour", "Mix", dur=3600),
        entry("shortsvid01", "Enchule #shorts", "x", dur=30, url="https://www.youtube.com/shorts/shortsvid01"),
        entry("topicvid001", "Enchule", "Rauw Alejandro - Topic"),
        entry("officialvid", "Rauw Alejandro - Enchule (Official Video)", "Rauw Alejandro", verified=True),
    ]
    out = yt.rank(es, "Rauw Alejandro Enchule", 10)
    ids = [r["id"] for r in out]
    assert "longmixvid1" not in ids and "shortsvid01" not in ids
    assert ids[0] == "topicvid001" and out[0]["isOfficial"] and out[0]["artist"] == "Rauw Alejandro"
    assert ids[-1] == "lyricsvid01"
    assert out[1]["title"] == "Enchule" and out[1]["isOfficial"]


# ── gating ───────────────────────────────────────────────────────────────────

async def test_info_capability_off_by_default(client):
    assert (await client.get("/info")).json()["capabilities"]["youtubeStreaming"] is False


async def test_disabled_blocks_everyone(client, admin_token):
    r = await client.get("/youtube/search?q=x", headers=H(admin_token))
    assert r.status_code == 403 and r.json()["code"] == "youtube_disabled"


async def test_permission_flag(client, enabled, admin_token, user_token, monkeypatch):
    monkeypatch.setattr(yt, "_search_raw", lambda q, n: [entry(VID, "A - B", "A")])
    assert (await client.get("/info")).json()["capabilities"]["youtubeStreaming"] is True
    r = await client.get("/youtube/search?q=x", headers=H(user_token))
    assert r.status_code == 403 and r.json()["code"] == "youtube_forbidden"
    assert (await client.get("/me", headers=H(user_token))).json()["canStreamYoutube"] is False
    assert (await client.get("/youtube/search?q=x", headers=H(admin_token))).status_code == 200
    users = (await client.get("/admin/users", headers=H(admin_token))).json()["users"]
    uid = next(u["id"] for u in users if u["username"] == "testuser")
    p = await client.patch(f"/admin/users/{uid}", json={"canStreamYoutube": True}, headers=H(admin_token))
    assert p.json()["canStreamYoutube"] is True
    assert (await client.get("/youtube/search?q=x", headers=H(user_token))).status_code == 200
    assert (await client.get("/me", headers=H(user_token))).json()["canStreamYoutube"] is True


async def test_admin_settings_toggle(client, admin_token, user_token):
    assert (await client.get("/admin/settings", headers=H(admin_token))).json() == {"youtubeStreaming": False, "registration": "closed"}
    assert (await client.put("/admin/settings", json={"youtubeStreaming": True}, headers=H(user_token))).status_code == 403
    r = await client.put("/admin/settings", json={"youtubeStreaming": True}, headers=H(admin_token))
    assert r.json() == {"youtubeStreaming": True, "registration": "closed"}
    assert (await client.get("/info")).json()["capabilities"]["youtubeStreaming"] is True


# ── search ───────────────────────────────────────────────────────────────────

async def test_search_cache_library_and_limit(client, enabled, admin_token, monkeypatch):
    calls = []
    def raw(q, n):
        calls.append(q)
        return [entry(VID, "Test Artist - Test Track (Official Video)", "Test Artist", dur=180, verified=True)]
    monkeypatch.setattr(yt, "_search_raw", raw)
    r = await client.get("/youtube/search?q=test", headers=H(admin_token))
    res = r.json()["results"][0]
    assert res["id"] == VID and res["title"] == "Test Track" and res["artist"] == "Test Artist"
    assert res["durationMs"] == 180000 and res["isOfficial"] and res["thumbnail"].startswith("https://i.ytimg.com")
    assert res["inLibrary"] == "track001"      # same artist + title + duration as the library row
    n = len(calls)
    await client.get("/youtube/search?q=TEST", headers=H(admin_token))
    assert len(calls) == n                       # 10-min cache
    monkeypatch.setattr(config, "YT_SEARCHES_PER_HOUR", 2)
    r = await client.get("/youtube/search?q=other", headers=H(admin_token))
    assert r.status_code == 429


async def test_search_unavailable(client, enabled, admin_token, monkeypatch):
    def boom(q, n): raise RuntimeError("net")
    monkeypatch.setattr(yt, "_search_raw", boom)
    r = await client.get("/youtube/search?q=zzz", headers=H(admin_token))
    assert r.status_code == 502 and r.json()["code"] == "youtube_unavailable"


# ── wire + signed stream + Range proxy ───────────────────────────────────────

@pytest.fixture
def upstream(monkeypatch):
    log = {"fetch": [], "resolve": 0, "expire_once": False}
    def resolve(v, fmt):
        log["resolve"] += 1
        return fake_info()
    async def fetch(url, headers, a, b):
        if log["expire_once"]:
            log["expire_once"] = False
            raise yt.UpstreamExpired("403")
        log["fetch"].append((a, b))
        return DATA[a:b + 1]
    monkeypatch.setattr(yt, "_resolve_raw", resolve)
    monkeypatch.setattr(yt, "_fetch_chunk", fetch)
    return log


async def _wire(client, tok):
    r = await client.get(f"/youtube/{VID}", headers=H(tok))
    assert r.status_code == 200, r.text
    return r.json()


async def test_item_wire_and_signed_stream(client, enabled, admin_token, upstream):
    w = await _wire(client, admin_token)
    assert w["id"] == f"yt:{VID}" and w["source"] == "youtube" and w["title"] == "Enchule"
    assert w["artists"][0]["name"] == "Rauw Alejandro" and w["duration"] == 184
    assert "/v1/youtube/" in w["streamUrl"] and "sig=" in w["streamUrl"]
    path = w["streamUrl"].split("/v1", 1)[1]
    # no Authorization header: the signature is enough
    r = await client.get(path)
    assert r.status_code == 200 and r.content == DATA and r.headers["accept-ranges"] == "bytes"
    assert r.headers["content-type"].startswith("audio/mp4")
    bad = await client.get(path.replace("sig=", "sig=0"))
    assert bad.status_code == 403
    expired = path.rsplit("exp=", 1)[0] + "exp=1"
    assert (await client.get(expired)).status_code == 403


async def test_range_proxy(client, enabled, admin_token, upstream):
    path = (await _wire(client, admin_token))["streamUrl"].split("/v1", 1)[1]
    r = await client.get(path, headers={"Range": "bytes=1000-1999"})
    assert r.status_code == 206 and r.content == DATA[1000:2000]
    assert r.headers["content-range"] == f"bytes 1000-1999/{len(DATA)}"
    r = await client.get(path, headers={"Range": "bytes=-100"})
    assert r.status_code == 206 and r.content == DATA[-100:]
    r = await client.get(path, headers={"Range": f"bytes={len(DATA) + 5}-"})
    assert r.status_code == 416
    h = await client.head(path)
    assert h.status_code == 200 and h.headers["content-length"] == str(len(DATA))


async def test_reresolve_on_403(client, enabled, admin_token, upstream):
    path = (await _wire(client, admin_token))["streamUrl"].split("/v1", 1)[1]
    n = upstream["resolve"]
    upstream["expire_once"] = True
    r = await client.get(path, headers={"Range": "bytes=10-19"})
    assert r.status_code == 206 and r.content == DATA[10:20]
    assert upstream["resolve"] == n + 1


async def test_stream_blocked_when_disabled_after_issue(client, enabled, admin_token, upstream):
    path = (await _wire(client, admin_token))["streamUrl"].split("/v1", 1)[1]
    settings_store.put_bool(settings_store.YOUTUBE_STREAMING, False)
    assert (await client.get(path)).status_code == 403


async def test_play_limit_counts_unique_videos(client, enabled, admin_token, upstream, monkeypatch):
    monkeypatch.setattr(config, "YT_PLAYS_PER_DAY", 1)
    assert (await client.get(f"/youtube/{VID}", headers=H(admin_token))).status_code == 200
    assert (await client.get(f"/youtube/{VID}", headers=H(admin_token))).status_code == 200  # refresh is free
    assert (await client.get("/youtube/bcdefghijkl", headers=H(admin_token))).status_code == 429


async def test_disk_cache_serves_and_lru(client, enabled, admin_token, upstream):
    path = (await _wire(client, admin_token))["streamUrl"].split("/v1", 1)[1]
    await client.get(path)
    for _ in range(50):
        if yt.cached_file(VID):
            break
        await asyncio.sleep(0.05)
    assert yt.cached_file(VID) is not None
    upstream["fetch"].clear()
    r = await client.get(path, headers={"Range": "bytes=5-14"})
    assert r.status_code == 206 and r.content == DATA[5:15] and r.headers["x-yt-cache"] == "hit"
    assert upstream["fetch"] == []


def test_cache_lru_eviction(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "YT_CACHE_DIR", str(tmp_path))
    now = time.time()
    for i, name in enumerate(["aaaaaaaaaaa", "bbbbbbbbbbb", "ccccccccccc"]):
        p = tmp_path / f"{name}.m4a"
        p.write_bytes(b"x" * 1000)
        os.utime(p, (now - 100 + i, now - 100 + i))
    yt.cached_file("aaaaaaaaaaa")          # touch: the oldest becomes the newest
    assert yt.evict(max_bytes=2000) == 1
    assert not (tmp_path / "bbbbbbbbbbb.m4a").exists()
    assert (tmp_path / "aaaaaaaaaaa.m4a").exists() and (tmp_path / "ccccccccccc.m4a").exists()


def test_apple_ua_detection():
    assert yt.is_apple("Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit Safari")
    assert not yt.is_apple("Mozilla/5.0 (Linux; Android 14) Chrome/120")
    assert yt.is_apple("Amperfy/2.2 CFNetwork/1568 Darwin/24.0.0")  # native apps of iPhone
    assert yt.choose_fmt(None, "") == "m4a" and yt.choose_fmt("opus", "") == "opus"


# ── save to library ──────────────────────────────────────────────────────────

class FakeDM:
    def __init__(self, track_id="newtrack1", ok=True):
        self.download_queue, self.track_id, self.ok, self.urls = {}, track_id, ok, []
    async def download_youtube(self, url, title="", artist=""):
        self.urls.append(url)
        if self.ok:
            import database as nova_db
            c = nova_db.connect()
            c.execute("INSERT OR REPLACE INTO main.tracks(id,title,artist,album,duration,file_path) VALUES(?,?,?,?,?,?)",
                      (self.track_id, "Unique Song", "Nobody", "", 222, "/tmp/n.mp3"))
            c.commit(); c.close()
        self.download_queue["nj"] = {"id": "nj", "status": "done" if self.ok else "error", "progress": 100,
                                     "track_id": self.track_id, "error": None if self.ok else "boom"}
        return "nj"


async def test_save_dedupes_when_in_library(client, enabled, admin_token, monkeypatch):
    monkeypatch.setattr(yt, "_search_raw", lambda q, n: [entry(VID, "Test Artist - Test Track", "Test Artist", dur=180)])
    await client.get("/youtube/search?q=test", headers=H(admin_token))
    dm = FakeDM()
    from nocturne_api import spotify_import as si
    monkeypatch.setattr(si, "get_download_manager", lambda: dm)
    r = await client.post(f"/youtube/{VID}/save", headers=H(admin_token))
    body = r.json()
    assert r.status_code == 202 and body["inLibrary"] == "track001" and body["job"]["status"] == "done"
    assert dm.urls == []


async def test_save_downloads_and_maps(client, enabled, admin_token, monkeypatch):
    import database as nova_db
    from nocturne_api import spotify_import as si
    vid = "zzzzzzzzzzz"
    monkeypatch.setattr(yt, "_search_raw", lambda q, n: [entry(vid, "Nobody - Unique Song", "Nobody", dur=222)])
    await client.get("/youtube/search?q=unique", headers=H(admin_token))
    dm = FakeDM("newtrack1")
    monkeypatch.setattr(si, "get_download_manager", lambda: dm)
    r = await client.post(f"/youtube/{vid}/save", headers=H(admin_token))
    assert r.status_code == 202 and r.json()["job"]["status"] == "queued"
    jid = r.json()["job"]["id"]
    for _ in range(100):
        j = (await client.get(f"/youtube/jobs/{jid}", headers=H(admin_token))).json()
        if j["job"]["status"] in ("done", "failed"):
            break
        await asyncio.sleep(0.1)
    assert j["job"]["status"] == "done" and j["inLibrary"] == "newtrack1"
    assert dm.urls == [f"https://www.youtube.com/watch?v={vid}"]
    assert yt.library_track_for(vid) == "newtrack1"
    again = await client.post(f"/youtube/{vid}/save", headers=H(admin_token))
    assert again.json()["inLibrary"] == "newtrack1" and len(dm.urls) == 1


async def test_save_failure_reports_error(client, enabled, admin_token, monkeypatch):
    from nocturne_api import spotify_import as si
    vid = "yyyyyyyyyyy"
    monkeypatch.setattr(yt, "_search_raw", lambda q, n: [entry(vid, "Nobody - Broken", "Nobody", dur=100)])
    await client.get("/youtube/search?q=broken", headers=H(admin_token))
    monkeypatch.setattr(si, "get_download_manager", lambda: FakeDM(ok=False))
    jid = (await client.post(f"/youtube/{vid}/save", headers=H(admin_token))).json()["job"]["id"]
    for _ in range(100):
        j = (await client.get(f"/youtube/jobs/{jid}", headers=H(admin_token))).json()["job"]
        if j["status"] in ("done", "failed"):
            break
        await asyncio.sleep(0.1)
    assert j["status"] == "failed" and "boom" in j["error"]


async def test_played_yt_is_noop(client, enabled, admin_token):
    r = await client.post(f"/tracks/yt:{VID}/played", json={"playedSeconds": 30}, headers=H(admin_token))
    assert r.status_code == 204
    with connect() as c:
        assert c.execute("SELECT COUNT(*) FROM v1_plays WHERE track_id LIKE 'yt:%'").fetchone()[0] == 0


async def test_art_square_crop(client, enabled, admin_token, upstream, monkeypatch):
    import io
    from PIL import Image
    buf = io.BytesIO(); Image.new("RGB", (1280, 720), "red").save(buf, "JPEG")
    class R:
        status_code, content = 200, buf.getvalue()
    import requests
    monkeypatch.setattr(requests, "get", lambda *a, **k: R())
    w = await _wire(client, admin_token)
    url = w["artwork"][0]["url"].split("/v1", 1)[1]
    r = await client.get(url)
    assert r.status_code == 200 and r.headers["content-type"] == "image/jpeg"
    assert Image.open(io.BytesIO(r.content)).size == (300, 300)
    assert (await client.get(url.replace("sig=", "sig=0"))).status_code == 403


async def test_track_endpoints_delegate_for_yt_ids(client, enabled, admin_token, user_token, upstream):
    """Native players / Android Auto resolve queue items through /tracks/{id}/stream."""
    r = await client.get(f"/tracks/yt:{VID}/stream", headers=H(admin_token))
    assert r.status_code == 200
    info = r.json()
    assert info["url"].split("/v1", 1)[0] and "/v1/youtube/" in info["url"] and info["mimeType"] == "audio/mp4"
    assert (await client.get(info["url"].split("/v1", 1)[1])).status_code == 200
    t = await client.get(f"/library/tracks/yt:{VID}", headers=H(admin_token))
    assert t.status_code == 200 and t.json()["source"] == "youtube" and t.json()["id"] == f"yt:{VID}"
    assert (await client.get(f"/tracks/yt:{VID}/stream", headers=H(user_token))).status_code == 403


async def test_lyrics_for_yt_by_cleaned_metadata(client, enabled, admin_token, upstream, monkeypatch):
    from nocturne_api import lyrics_auto
    seen = {}
    def fake_lookup(row, **kw):
        seen.update(row)
        return lyrics_auto.LookupResult(lyrics_auto.STATUS_FOUND, synced="[00:01.00] hola", plain="hola")
    monkeypatch.setattr(lyrics_auto, "lookup", fake_lookup)
    monkeypatch.setattr(lyrics_auto, "lookups_enabled", lambda: True)
    r = await client.get(f"/tracks/yt:{VID}/lyrics", headers=H(admin_token))
    assert r.status_code == 200 and r.json()["synced"].startswith("[00:01")
    assert seen["title"] == "Enchule" and seen["artist"] == "Rauw Alejandro" and seen["duration"] == 184


async def test_search_results_carry_square_artwork(client, enabled, admin_token, monkeypatch):
    monkeypatch.setattr(yt, "_search_raw", lambda q, n: [entry(VID, "A - B", "A")])
    res = (await client.get("/youtube/search?q=art", headers=H(admin_token))).json()["results"][0]
    assert res["artwork"][0]["url"].startswith("http://testserver/v1/youtube/") and res["artwork"][1]["width"] == 640


# ── warm-up (resolve the likely picks ahead of the tap) ─────────────────────

async def _drain():
    for _ in range(20):
        if not yt._warming:
            return
        await asyncio.sleep(0.01)


async def test_search_warms_top_results_not_in_library(client, enabled, admin_token, monkeypatch):
    monkeypatch.setattr(yt, "WARM_ENABLED", True)
    ids = ["aaaaaaaaaaa", "bbbbbbbbbbb", "ccccccccccc", "ddddddddddd", "eeeeeeeeeee"]
    monkeypatch.setattr(yt, "_search_raw", lambda q, n: [entry(VID, "Test Artist - Test Track", "Test Artist", dur=180)]
                        + [entry(i, f"Other - Song {i}", "Other", dur=200 + k) for k, i in enumerate(ids)])
    resolved = []
    monkeypatch.setattr(yt, "_resolve_raw", lambda v, fmt: (resolved.append(v), {**fake_info(), "id": v})[1])
    r = await client.get("/youtube/search?q=warm", headers=H(admin_token))
    assert r.status_code == 200
    await _drain()
    # VID is already in the library (plays from disk): skipped. Only the first WARM_TOP others are resolved.
    assert sorted(resolved) == ids[:yt.WARM_TOP]
    # A second identical search does not resolve again (cached and still valid).
    yt._search_cache.clear()
    await client.get("/youtube/search?q=warm", headers=H(admin_token))
    await _drain()
    assert sorted(resolved) == ids[:yt.WARM_TOP]


async def test_stream_info_warms_and_play_reuses_it(client, enabled, admin_token, upstream, monkeypatch):
    monkeypatch.setattr(yt, "WARM_ENABLED", True)
    r = await client.get(f"/tracks/yt:{VID}/stream", headers=H(admin_token))
    assert r.status_code == 200, r.text
    await _drain()
    n = upstream["resolve"]
    assert n >= 1
    url = r.json()["url"]
    s = await client.get(url.split("/v1", 1)[-1] if url.startswith("http") else url.replace("/v1", "", 1), headers={"Range": "bytes=0-1023"})
    assert s.status_code == 206
    assert upstream["resolve"] == n              # the warm resolve was reused


def test_warm_ignores_bad_ids_and_respects_limit():
    assert yt.warm(["../etc", 5, "short"]) == 0


def test_spotify_match_accepts_title_first_youtube_titles(monkeypatch):
    from nocturne_api import routes_youtube as ry, spotify_download as sd, spotify_import as si
    monkeypatch.setattr(config, "SPOTIFY_CLIENT_ID", "id")
    monkeypatch.setattr(config, "SPOTIFY_CLIENT_SECRET", "secret")
    item = {"id": "sp1", "name": "Te Imagino", "artists": [{"name": "Myke Towers"}], "duration_ms": 251_000,
            "album": {"name": "Single", "images": []}}

    async def fake_get(path, params):
        return {"tracks": {"items": [item]}}
    done = []
    monkeypatch.setattr(sd, "_cc_get", fake_get)
    monkeypatch.setattr(si, "_map_put", lambda *a: None)
    monkeypatch.setattr(si, "postprocess_track", lambda tid, meta: done.append((tid, meta["name"], meta["artists"])))
    # what the old parser produced for "TE IMAGINO - MYKE TOWERS": artist and title swapped
    assert asyncio.run(ry.spotify_enrich("t1", "TE IMAGINO", "MYKE TOWERS", 251)) is True
    assert done == [("t1", "Te Imagino", ["Myke Towers"])]
    # a different song is still refused
    assert asyncio.run(ry.spotify_enrich("t2", "Otra", "Cosa", 251)) is False


# ── video (watch the clip while the audio plays) ─────────────────────────────

VDATA = bytes(range(255, -1, -1)) * 3000   # ~750 KB of "video"


def vfmt(h, fps=30, tbr=500, vcodec="avc1.4d401f", acodec="none", ext="mp4", proto="https", size=len(VDATA)):
    return {"url": f"https://rr.googlevideo.com/videoplayback?itag={h}{fps}{vcodec[:3]}&clen={size}&expire={int(time.time()) + 20000}",
            "height": h, "fps": fps, "tbr": tbr, "vcodec": vcodec, "acodec": acodec, "ext": ext, "protocol": proto,
            "http_headers": {"User-Agent": "x"}}


def test_pick_renditions_keeps_one_h264_video_only_per_height():
    fmts = [
        vfmt(360, tbr=300), vfmt(360, tbr=600),                # the higher bitrate wins
        vfmt(720, fps=60, tbr=2000), vfmt(720, fps=30, tbr=1200),   # 30 fps preferred over 60
        vfmt(1080, fps=60, tbr=4000),                          # only 60 fps exists: kept
        vfmt(480, vcodec="vp09.00.40.08"),                     # VP9: skipped
        vfmt(240, acodec="mp4a.40.2"),                         # muxed: skipped
        vfmt(144, ext="webm"),                                 # not mp4: skipped
        vfmt(480, proto="m3u8_native"),                        # HLS: skipped
        vfmt(1440),                                            # not a standard height: skipped
        {**vfmt(240), "url": "https://rr.googlevideo.com/videoplayback?expire=1"},   # unknown size: skipped
    ]
    got = [(r.height, r.fps, r.bitrate) for r in yt.pick_renditions(fmts)]
    assert got == [(360, 30, 600), (720, 30, 1200), (1080, 60, 4000)]


@pytest.fixture
def vupstream(monkeypatch):
    log = {"resolve": 0, "fetch": [], "expire_once": False, "formats": [vfmt(360, tbr=400), vfmt(720, tbr=1500)]}
    def resolve(v):
        log["resolve"] += 1
        return {"id": v, "formats": log["formats"]}
    async def fetch(url, headers, a, b):
        if log["expire_once"]:
            log["expire_once"] = False
            raise yt.UpstreamExpired("403")
        log["fetch"].append((url, a, b))
        return VDATA[a:b + 1]
    monkeypatch.setattr(yt, "_resolve_video_raw", resolve)
    monkeypatch.setattr(yt, "_fetch_chunk", fetch)
    return log


async def test_video_info_lists_signed_renditions(client, enabled, admin_token, vupstream):
    r = await client.get(f"/tracks/yt:{VID}/video", headers=H(admin_token))
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["videoId"] == VID and body["expiresAt"]
    assert [(x["height"], x["bitrateKbps"]) for x in body["renditions"]] == [(360, 400), (720, 1500)]
    assert all(f"/v1/youtube/{VID}/video/{x['height']}?" in x["url"] and "sig=" in x["url"] for x in body["renditions"])
    # cached: a second call does not run yt-dlp again
    await client.get(f"/tracks/yt:{VID}/video", headers=H(admin_token))
    assert vupstream["resolve"] == 1


async def test_video_info_needs_permission_and_a_video(client, enabled, admin_token, user_token, vupstream):
    assert (await client.get(f"/tracks/yt:{VID}/video")).status_code == 401
    assert (await client.get(f"/tracks/yt:{VID}/video", headers=H(user_token))).status_code == 403
    assert (await client.get("/tracks/track001/video", headers=H(admin_token))).status_code == 404
    assert (await client.get("/tracks/yt:bad/video", headers=H(admin_token))).status_code == 400
    vupstream["formats"] = [vfmt(720, vcodec="vp09")]
    yt._videos.clear()
    r = await client.get(f"/tracks/yt:{VID}/video", headers=H(admin_token))
    assert r.status_code == 404 and r.json()["code"] == "no_video"


async def test_video_info_for_a_saved_library_track(client, enabled, admin_token, vupstream):
    yt.map_video(VID, "track001")
    r = await client.get("/tracks/track001/video", headers=H(admin_token))
    assert r.status_code == 200 and r.json()["videoId"] == VID


async def test_video_proxy_ranges_signature_and_reresolve(client, enabled, admin_token, vupstream):
    body = (await client.get(f"/tracks/yt:{VID}/video", headers=H(admin_token))).json()
    path = next(x["url"] for x in body["renditions"] if x["height"] == 720).split("/v1", 1)[1]
    r = await client.get(path)
    assert r.status_code == 200 and r.content == VDATA and r.headers["content-type"] == "video/mp4"
    assert all("itag=720" in u for u, _, _ in vupstream["fetch"])
    r = await client.get(path, headers={"Range": "bytes=100-199"})
    assert r.status_code == 206 and r.content == VDATA[100:200]
    assert r.headers["content-range"] == f"bytes 100-199/{len(VDATA)}"
    assert (await client.get(path, headers={"Range": f"bytes={len(VDATA) + 1}-"})).status_code == 416
    h = await client.head(path)
    assert h.status_code == 200 and h.headers["content-length"] == str(len(VDATA))
    # an expired googlevideo URL is re-resolved transparently
    n = vupstream["resolve"]
    vupstream["expire_once"] = True
    r = await client.get(path, headers={"Range": "bytes=0-9"})
    assert r.status_code == 206 and r.content == VDATA[:10] and vupstream["resolve"] == n + 1
    # the signature binds the height: reusing it for another quality is refused
    assert (await client.get(path.replace("/video/720", "/video/360"))).status_code == 403
    assert (await client.get(path.replace("sig=", "sig=0"))).status_code == 403
    settings_store.put_bool(settings_store.YOUTUBE_STREAMING, False)
    assert (await client.get(path)).status_code == 403


async def test_video_proxy_unknown_height_is_404(client, enabled, admin_token, vupstream):
    from nocturne_api.signing import sign_youtube_video_url
    body = (await client.get(f"/tracks/yt:{VID}/video", headers=H(admin_token))).json()
    u = body["renditions"][0]["url"].split("u=", 1)[1].split("&", 1)[0]
    url, _ = sign_youtube_video_url(VID, 1080, u)
    assert (await client.get(url.split("/v1", 1)[1])).status_code == 404


async def test_info_advertises_youtube_video(client, admin_token):
    r = await client.get("/info")
    assert r.json()["capabilities"].get("youtubeVideo") is True


def test_extract_skips_a_client_whose_urls_are_refused(monkeypatch):
    """Seen live on 2026-12-22: the default client mix returned URLs that googlevideo answered with 403."""
    import yt_dlp
    made = []

    class FakeYDL:
        def __init__(self, opts):
            self.client = (opts["extractor_args"]["youtube"].get("player_client") or ["default"])[0]
            made.append(self.client)

        def extract_info(self, url, download):
            return {"url": f"https://x/{self.client}", "http_headers": {}}

    monkeypatch.setattr(yt_dlp, "YoutubeDL", FakeYDL)
    monkeypatch.setattr(yt, "_tl", type("TL", (), {})())
    monkeypatch.setattr(yt, "CLIENTS", (("bad",), ("good",), None))
    monkeypatch.setattr(yt, "_probe", lambda url, h: url.endswith("good"))
    assert yt._resolve_raw(VID, "m4a")["url"] == "https://x/good" and made == ["bad", "good"]
    monkeypatch.setattr(yt, "_probe", lambda url, h: False)
    with pytest.raises(yt.YoutubeError):
        yt._resolve_raw(VID, "m4a")


# ── Refused videos ───────────────────────────────────────────────────────────

OTHER = "otherUPLD01"
BOT = "ERROR: [youtube] x: Sign in to confirm you’re not a bot. This helps protect our community."
AGE = "ERROR: [youtube] x: Sign in to confirm your age. This video may be inappropriate for some users."


@pytest.fixture
def refusing(monkeypatch, upstream):
    """VID is refused by YouTube with `why`; every other video plays. `asked` lists what was resolved."""
    state = {"why": BOT, "asked": [], "found": []}

    def resolve(v, fmt):
        state["asked"].append(v)
        if v == VID:
            raise RuntimeError(state["why"])
        return {**fake_info(), "id": v}
    monkeypatch.setattr(yt, "_resolve_raw", resolve)
    monkeypatch.setattr(yt, "_search_raw", lambda q, n: state["found"])
    for store in (yt._refused, yt._substitutes, yt._resolved, yt._search_cache, yt._meta):
        store.clear()
    yt._remember([{"id": VID, "title": "Some Song", "artist": "Some Singer", "durationMs": 184_000,
                   "thumbnail": "", "isOfficial": True}])
    yield state
    for store in (yt._refused, yt._substitutes, yt._resolved, yt._search_cache, yt._meta):
        store.clear()


def test_refusal_reasons():
    assert yt.refusal(RuntimeError(BOT)).code == "yt_blocked"
    assert yt.refusal(RuntimeError(AGE)).code == "yt_age"
    assert yt.refusal(RuntimeError("Video unavailable")).code == "unresolvable"


async def test_refused_video_plays_another_upload(client, enabled, admin_token, refusing):
    refusing["found"] = [entry(OTHER, "Some Singer - Some Song", "Some Singer", dur=185)]
    path = (await _wire(client, admin_token))["streamUrl"].split("/v1", 1)[1]
    r = await client.get(path, headers={"Range": "bytes=0-99"})
    assert r.status_code == 206 and r.content == DATA[:100]
    r = await client.get(path, headers={"Range": "bytes=100-199"})
    assert r.status_code == 206 and r.content == DATA[100:200]
    assert refusing["asked"].count(VID) == 1 and OTHER in refusing["asked"]
    # The retry of the player is not told off: there is something to play.
    assert (await client.get(f"/tracks/yt:{VID}/stream", headers=H(admin_token))).status_code == 200


async def test_refused_video_without_another_upload_says_why(client, enabled, admin_token, refusing):
    refusing["why"] = AGE
    refusing["found"] = [entry(OTHER, "Some Singer - Some Song (Live)", "Some Singer", dur=260),
                         entry("coverSONG01", "Someone Else - Some Song", "Someone Else", dur=184)]
    path = (await _wire(client, admin_token))["streamUrl"].split("/v1", 1)[1]
    r = await client.get(path)
    assert r.status_code == 502 and r.json()["code"] == "yt_age"
    again = await client.get(f"/tracks/yt:{VID}/stream", headers=H(admin_token))
    assert again.status_code == 502 and again.json()["code"] == "yt_age"
    assert refusing["asked"] == [VID]   # YouTube is asked once, not once per retry


async def test_no_swap_in_the_middle_of_a_song(client, enabled, admin_token, refusing):
    refusing["found"] = [entry(OTHER, "Some Singer - Some Song", "Some Singer", dur=184)]
    path = (await _wire(client, admin_token))["streamUrl"].split("/v1", 1)[1]
    r = await client.get(path, headers={"Range": "bytes=5000-5099"})
    assert r.status_code == 502 and OTHER not in refusing["asked"]
