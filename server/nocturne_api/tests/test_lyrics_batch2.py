"""
Lyrics batch 2: Genius cool-down / official API (A), reports + e-mail digest (B),
clean lookup metadata (C), search by lyric phrase (D), translation (E), retry scheduler (F),
LRCLIB publish (G), tap-sync save (H), /info capabilities (I).
No network (httpx.MockTransport), no SMTP (fake mailer / fake smtplib).
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import os
import sqlite3
from datetime import datetime, timedelta, timezone

import httpx
import pytest

from nocturne_api import config, mailer
from nocturne_api import lyrics_auto as la
from nocturne_api import lyrics_cleanmeta as lcm
from nocturne_api import lyrics_fts, lyrics_publish as lp, lyrics_reports as lr, lyrics_retry as lrt
from nocturne_api import lyrics_search as ls
from nocturne_api import lyrics_translate as lt
from .test_lyrics_auto import FakeLrclib, _add_track, _auto_row, lrclib, rec  # noqa: F401
from .test_lyrics_search import GENIUS_PAGE, GENIUS_SEARCH, LM_PAGE, LM_SEARCH, _NoLrclib  # noqa: F401

TOKEN_SECRET = "gtok-SECRET-0123456789"


def H(token):
    return {"Authorization": f"Bearer {token}"}


def db():
    from nocturne_api.db import connect
    return connect()


@pytest.fixture(autouse=True)
def _clean(monkeypatch):
    ls.reset_cooldowns()
    monkeypatch.delenv("GENIUS_ACCESS_TOKEN", raising=False)
    yield
    ls.reset_cooldowns()


@pytest.fixture
def empty_lrclib(monkeypatch):
    monkeypatch.setattr(la, "_TRANSPORT", _NoLrclib().t)
    monkeypatch.setattr(la, "_client", None)
    monkeypatch.setattr(la, "MIN_INTERVAL_S", 0)
    monkeypatch.setattr(la, "_sleep", lambda s: None)
    la._LIMITER.min_interval = 0
    la._LIMITER.reset()
    la._inflight.clear()
    yield
    la._LIMITER.min_interval = la.MIN_INTERVAL_S


class Net2:
    """genius.com, api.genius.com and www.lyricsmania.com."""

    def __init__(self):
        self.genius_status = 200
        self.genius_headers: dict = {}
        self.api_status = 200
        self.genius_search = GENIUS_SEARCH
        self.genius_page = GENIUS_PAGE
        self.lm_search = LM_SEARCH
        self.lm_page = LM_PAGE
        self.calls: list[httpx.Request] = []

    def paths(self):
        return [f"{r.url.host}{r.url.path}" for r in self.calls]

    async def handler(self, req: httpx.Request) -> httpx.Response:
        self.calls.append(req)
        assert req.headers["user-agent"].startswith("Nocturne/")          # honest UA, never spoofed
        if req.url.host == "api.genius.com":
            if self.api_status != 200:
                return httpx.Response(self.api_status, json={"error": "x"}, headers=self.genius_headers)
            hits = [h for sec in self.genius_search["response"]["sections"] for h in sec["hits"]]
            return httpx.Response(200, json={"response": {"hits": hits}})
        if req.url.host == "genius.com":
            if self.genius_status != 200:
                return httpx.Response(self.genius_status, text="slow down", headers=self.genius_headers)
            if req.url.path == "/api/search/multi":
                return httpx.Response(200, json=self.genius_search)
            return httpx.Response(200, text=self.genius_page)
        if req.url.path == "/search.php":
            return httpx.Response(200, text=self.lm_search)
        return httpx.Response(200, text=self.lm_page)


@pytest.fixture
def net2(monkeypatch):
    n = Net2()
    monkeypatch.setattr(ls, "_TRANSPORT", httpx.MockTransport(n.handler))
    monkeypatch.setattr(ls, "MIN_INTERVAL_S", 0)
    return n


async def second_user(client, name="seconduser"):
    from nocturne_api.auth import create_account
    with db() as c:
        ex = c.execute("SELECT id FROM v1_accounts WHERE username=?", (name,)).fetchone()
    if not ex:
        create_account(name, "second-user-pass-1!", role="user")
    r = await client.post("/auth/login", json={"username": name, "password": "second-user-pass-1!"})
    return r.json()["accessToken"]


# ═════════════════════════════════════════════════════════════════════ A. Genius cool-down

def test_429_retry_after_starts_shared_cooldown_and_skips(net2):
    net2.genius_status, net2.genius_headers = 429, {"Retry-After": "120"}
    before = ls._now()
    with pytest.raises(ls.RateLimited) as e:
        asyncio.run(ls.search_genius("Rosalía - Despechá", raise_errors=True))
    assert 119 <= e.value.until - before <= 125                         # Retry-After honoured
    n = len(net2.calls)
    with pytest.raises(ls.RateLimited):                                  # cooling down: no request at all
        asyncio.run(ls.search_genius("Rosalía - Despechá", raise_errors=True))
    assert len(net2.calls) == n
    assert asyncio.run(ls.search_genius("Rosalía - Despechá")) == []     # interactive search: just empty
    assert ls.cooldown_until("genius.com") > 0 and ls.cooldown_until("lyricsmania.com") == 0
    # the other sources keep working during the Genius cool-down
    assert asyncio.run(ls.search_lyricsmania("Tití Me Preguntó - Bad Bunny"))


def test_cooldown_backoff_cap_and_expiry(monkeypatch):
    t = [1000.0]
    monkeypatch.setattr(ls, "_now", lambda: t[0])
    assert ls.start_cooldown("genius.com") == 1060                       # 60 s
    assert ls.start_cooldown("genius.com") == 1120                       # 120 s, exponential
    assert ls.start_cooldown("genius.com", retry_after=900) == 1900      # Retry-After wins when longer
    assert ls.start_cooldown("genius.com", retry_after=10 ** 7) == 1000 + ls.RETRY_AFTER_MAX_S
    t[0] = 1000 + ls.RETRY_AFTER_MAX_S + 1
    assert ls.cooldown_until("genius.com") == 0                          # expired
    assert ls.parse_retry_after("30") == 30 and ls.parse_retry_after("") is None
    assert ls.parse_retry_after("Wed, 21 Oct 2099 07:28:00 GMT") > 1000


async def test_auto_fallback_429_is_retry_later_not_not_found(client, user_token, net2, empty_lrclib):
    net2.genius_status, net2.genius_headers = 429, {"Retry-After": "600"}
    net2.lm_search = "<html></html>"
    tid = _add_track(title="Despechá", artist="ROSALÍA", duration=190)
    r = await client.get(f"/tracks/{tid}/lyrics", headers=H(user_token))
    assert r.status_code == 200 and r.json()["plain"] is None
    row = _auto_row(tid)
    assert row["status"] == "retry_later" and row["attempts"] == 0
    end = datetime.fromisoformat(row["retry_at"])
    assert timedelta(seconds=590) < end - datetime.now(timezone.utc) < timedelta(seconds=700)
    n = len(net2.calls)
    r = await client.get(f"/tracks/{tid}/lyrics", headers=H(user_token))   # still fresh: no new requests
    assert r.status_code == 200 and len(net2.calls) == n
    assert la.is_fresh(_auto_row(tid)) and not la.is_fresh(_auto_row(tid), datetime.now(timezone.utc) + timedelta(hours=1))


async def test_auto_fallback_genius_blocked_but_lyricsmania_found(client, user_token, net2, empty_lrclib):
    net2.genius_status = 403
    tid = _add_track(title="Tití Me Preguntó", artist="Bad Bunny", duration=240)
    body = (await client.get(f"/tracks/{tid}/lyrics", headers=H(user_token))).json()
    assert body["plain"].startswith("¿Tití me preguntó")
    assert _auto_row(tid)["source"] == "lyricsmania"
    assert ls.cooldown_until("genius.com") > 0


def test_retry_later_row_found_after_cooldown(net2, empty_lrclib):
    net2.genius_status = 429
    net2.lm_search = "<html></html>"
    tid = _add_track(title="Despechá", artist="ROSALÍA", duration=190)
    t = {"id": tid, "title": "Despechá", "artist": "ROSALÍA", "album": None, "duration": 190}
    res = la.lookup(t)
    assert res.status == la.STATUS_RETRY_LATER and res.retry_at
    la.store(tid, res)
    net2.genius_status = 200
    ls.reset_cooldowns()
    res2 = la.lookup(t)
    assert res2.status == la.STATUS_FOUND
    la.store(tid, res2)
    assert _auto_row(tid)["status"] == "found" and _auto_row(tid)["retry_at"] is None


def test_genius_official_api_with_token_and_public_without(net2, monkeypatch, caplog):
    caplog.set_level(logging.DEBUG)
    monkeypatch.setenv("GENIUS_ACCESS_TOKEN", TOKEN_SECRET)
    hits = asyncio.run(ls.search_genius("ROSALÍA - Despechá", raise_errors=True))
    assert hits and hits[0].source == "genius" and hits[0].title == "Despechá"      # translation filtered
    first = net2.calls[0]
    assert first.url.host == "api.genius.com" and first.url.path == "/search"
    assert first.headers["authorization"] == f"Bearer {TOKEN_SECRET}"
    assert net2.calls[1].url.host == "genius.com" and "authorization" not in net2.calls[1].headers
    assert "api/search/multi" not in " ".join(net2.paths())
    monkeypatch.delenv("GENIUS_ACCESS_TOKEN")
    net2.calls.clear()
    assert asyncio.run(ls.search_genius("ROSALÍA - Despechá", raise_errors=True))
    assert net2.paths()[0] == "genius.com/api/search/multi"
    assert all("authorization" not in r.headers for r in net2.calls)
    assert TOKEN_SECRET not in caplog.text


def test_genius_token_rejected_falls_back_to_public(net2, monkeypatch, caplog):
    monkeypatch.setenv("GENIUS_ACCESS_TOKEN", TOKEN_SECRET)
    net2.api_status = 401
    assert asyncio.run(ls.search_genius("ROSALÍA - Despechá", raise_errors=True))
    assert net2.paths()[:2] == ["api.genius.com/search", "genius.com/api/search/multi"]
    assert TOKEN_SECRET not in caplog.text


def test_genius_api_429_uses_the_same_cooldown(net2, monkeypatch):
    monkeypatch.setenv("GENIUS_ACCESS_TOKEN", TOKEN_SECRET)
    net2.api_status, net2.genius_headers = 429, {"Retry-After": "300"}
    with pytest.raises(ls.RateLimited):
        asyncio.run(ls.search_genius("ROSALÍA - Despechá", raise_errors=True))
    with pytest.raises(ls.RateLimited):                       # the site page is skipped too
        asyncio.run(ls._get("https://genius.com/Rosalia-despecha-lyrics"))


def test_fallback_spaces_genius_requests_3s(net2, monkeypatch):
    seen = []

    async def polite(site, interval=None):
        seen.append((site, interval))

    monkeypatch.setattr(ls, "MIN_INTERVAL_S", 1.0)
    monkeypatch.setattr(ls, "_polite", polite)
    ls.fallback_lookup("ROSALÍA", "Despechá", 190)
    assert ("genius.com", 3.0) in seen
    seen.clear()
    asyncio.run(ls.search_genius("ROSALÍA - Despechá"))            # interactive: the normal 1 s
    assert seen and all(i is None for _, i in seen)


# ═════════════════════════════════════════════════════════════════════ B. reports

@pytest.fixture
def notify(monkeypatch):
    sent = []
    monkeypatch.setattr(config, "ADMIN_NOTIFY_EMAIL", "admin@example.test")
    monkeypatch.setattr(mailer, "is_configured", lambda: True)
    monkeypatch.setattr(mailer, "send_mail", lambda to, subject, text, html=None, reply_to=None:
                        sent.append({"to": to, "subject": subject, "text": text, "html": html}))
    with db() as c:
        c.execute("DELETE FROM v1_lyrics_report_queue")
        c.execute("DELETE FROM v1_lyrics_report_mail")
    return sent


def _uid(name="testuser"):
    from nocturne_api.auth import create_account
    with db() as c:
        r = c.execute("SELECT id FROM v1_accounts WHERE username=?", (name,)).fetchone()
    if r:
        return r["id"]
    return create_account(name, f"{name}12345!", role="user")


async def test_report_flow_and_admin_list(client, user_token, admin_token):
    tid = _add_track(title="Reported One", artist="Rep Artist")
    r = await client.post(f"/tracks/{tid}/lyrics/report", json={"reason": "wrong_song", "comment": "es otra"},
                          headers=H(user_token))
    assert r.status_code == 201 and r.json()["status"] == "open"
    rid = r.json()["id"]
    assert (await client.post(f"/tracks/{tid}/lyrics/report", json={"reason": "other"},
                              headers=H(user_token))).status_code == 409                # one open per user+track
    assert (await client.post(f"/tracks/{tid}/lyrics/report", json={"reason": "bogus"},
                              headers=H(user_token))).status_code == 400
    assert (await client.post("/tracks/nope/lyrics/report", json={"reason": "other"},
                              headers=H(user_token))).status_code == 404
    assert (await client.get("/admin/lyrics/reports", headers=H(user_token))).status_code == 403
    items = (await client.get("/admin/lyrics/reports?status=open", headers=H(admin_token))).json()
    it = next(i for i in items if i["id"] == rid)
    assert it["track"]["id"] == tid and it["track"]["title"] == "Reported One" and it["track"]["artist"] == "Rep Artist"
    assert it["user"] == {"id": _uid("testuser"), "name": "testuser"}
    assert it["reason"] == "wrong_song" and it["comment"] == "es otra" and it["status"] == "open" and it["createdAt"]
    with db() as c:
        snap = json.loads(c.execute("SELECT lyrics_snapshot FROM v1_lyrics_reports WHERE id=?", (rid,)).fetchone()[0])
    assert snap["source"] == "none"
    # resolve
    assert (await client.post(f"/admin/lyrics/reports/{rid}/resolve", json={"action": "nope"},
                              headers=H(admin_token))).status_code == 400
    assert (await client.post(f"/admin/lyrics/reports/{rid}/resolve", json={"action": "resolved"},
                              headers=H(user_token))).status_code == 403
    ok = await client.post(f"/admin/lyrics/reports/{rid}/resolve", json={"action": "resolved", "note": "fixed"},
                           headers=H(admin_token))
    assert ok.status_code == 200 and ok.json()["status"] == "resolved"
    assert (await client.post(f"/admin/lyrics/reports/{rid}/resolve", json={"action": "dismissed"},
                              headers=H(admin_token))).status_code == 409
    assert (await client.post("/admin/lyrics/reports/zzz/resolve", json={"action": "dismissed"},
                              headers=H(admin_token))).status_code == 404
    assert rid not in [i["id"] for i in (await client.get("/admin/lyrics/reports", headers=H(admin_token))).json()]
    done = (await client.get("/admin/lyrics/reports?status=resolved", headers=H(admin_token))).json()
    assert [i for i in done if i["id"] == rid][0]["status"] == "resolved"
    # after closing, the same user can report again
    assert (await client.post(f"/tracks/{tid}/lyrics/report", json={"reason": "incomplete"},
                              headers=H(user_token))).status_code == 201


async def test_report_rate_limit_10_per_hour(client, user_token):
    codes = []
    for i in range(11):
        tid = _add_track(title=f"RL {i}", artist="RL")
        codes.append((await client.post(f"/tracks/{tid}/lyrics/report", json={"reason": "other"},
                                        headers=H(user_token))).status_code)
    assert codes[:10] == [201] * 10 and codes[10] == 429


async def test_report_snapshot_records_source(client, user_token, admin_token):
    tid = _add_track(title="Snap", artist="S")
    await client.put(f"/tracks/{tid}/lyrics", json={"format": "plain", "content": "a\nb", "source": "manual"},
                     headers=H(admin_token))
    await client.post(f"/tracks/{tid}/lyrics/report", json={"reason": "other"}, headers=H(user_token))
    with db() as c:
        snap = json.loads(c.execute("SELECT lyrics_snapshot FROM v1_lyrics_reports WHERE track_id=?", (tid,)).fetchone()[0])
    assert snap["source"] == "stored" and snap["origin"] == "manual" and "historyId" in snap


def test_report_email_digest_debounce(notify, monkeypatch):
    clock = [datetime(2026, 12, 13, 10, 0, tzinfo=timezone.utc)]
    monkeypatch.setattr(lr, "_now", lambda: clock[0])
    uid = _uid("testuser")
    t1, t2, t3 = (_add_track(title=f"Digest {i}", artist=f"Art {i}") for i in range(3))
    lr.create_report(t1, uid, "wrong_song", "no es esta")
    assert lr.flush_due_sync() == 1                                  # nothing sent recently: at once
    assert len(notify) == 1
    m = notify[0]
    assert m["to"] == "admin@example.test" and "Digest 0" in m["subject"]
    assert "Digest 0 - Art 0" in m["text"] and "testuser" in m["text"] and "no es esta" in m["text"]
    assert "Letra de otra canción" in m["text"] and "11:00" in m["text"]          # Europe/Madrid (winter: UTC+1)
    assert f"{config.PUBLIC_URL}/app/" in m["text"] and f"{config.PUBLIC_URL}/app/" in m["html"]
    clock[0] += timedelta(minutes=3)
    lr.create_report(t2, uid, "out_of_sync")
    clock[0] += timedelta(minutes=3)
    lr.create_report(t3, uid, "incomplete", "<b>x</b>")
    assert lr.flush_due_sync() == 0 and len(notify) == 1             # inside the 10-minute window
    clock[0] += timedelta(minutes=5)                                 # window over -> ONE digest
    assert lr.flush_due_sync() == 2 and len(notify) == 2
    d = notify[1]
    assert "2 letras reportadas" in d["subject"] and "Digest 1" in d["text"] and "Digest 2" in d["text"]
    assert "&lt;b&gt;x&lt;/b&gt;" in d["html"] and "<b>x</b>" not in d["html"]
    assert lr.flush_due_sync() == 0                                  # queue empty
    with db() as c:
        assert c.execute("SELECT COUNT(*) FROM v1_lyrics_report_queue").fetchone()[0] == 0


def test_report_email_failures_never_raise_and_retry_next_window(notify, monkeypatch):
    clock = [datetime(2026, 12, 13, 10, 0, tzinfo=timezone.utc)]
    monkeypatch.setattr(lr, "_now", lambda: clock[0])
    uid = _uid("testuser")
    tid = _add_track(title="Capped", artist="C")

    def capped(*a, **k):
        raise mailer.MailError("daily_limit", "daily e-mail limit reached (1)")

    monkeypatch.setattr(mailer, "send_mail", capped)
    lr.create_report(tid, uid, "other")
    assert lr.flush_due_sync() == 0                                  # cap reached: kept, not raised
    with db() as c:
        assert c.execute("SELECT COUNT(*) FROM v1_lyrics_report_queue").fetchone()[0] == 1
    monkeypatch.setattr(mailer, "send_mail", lambda *a, **k: (_ for _ in ()).throw(RuntimeError("boom")))
    clock[0] += timedelta(minutes=11)
    assert lr.flush_due_sync() == 0                                  # unexpected errors are swallowed too
    monkeypatch.setattr(mailer, "send_mail", lambda to, s, t, h=None, reply_to=None: notify.append(s))
    clock[0] += timedelta(minutes=11)
    assert lr.flush_due_sync() == 1 and len(notify) == 1                # the next window delivers it


async def test_report_api_unaffected_by_mail_failure_and_no_queue_when_disabled(client, user_token, monkeypatch):
    monkeypatch.setattr(config, "ADMIN_NOTIFY_EMAIL", "")
    tid = _add_track(title="NoMail", artist="N")
    assert (await client.post(f"/tracks/{tid}/lyrics/report", json={"reason": "other"},
                              headers=H(user_token))).status_code == 201
    with db() as c:
        assert c.execute("SELECT COUNT(*) FROM v1_lyrics_report_queue WHERE report_id IN "
                         "(SELECT id FROM v1_lyrics_reports WHERE track_id=?)", (tid,)).fetchone()[0] == 0
    monkeypatch.setattr(config, "ADMIN_NOTIFY_EMAIL", "admin@example.test")
    monkeypatch.setattr(mailer, "is_configured", lambda: True)
    monkeypatch.setattr(mailer, "send_mail", lambda *a, **k: (_ for _ in ()).throw(RuntimeError("smtp down")))
    tid2 = _add_track(title="MailDown", artist="N")
    assert (await client.post(f"/tracks/{tid2}/lyrics/report", json={"reason": "other"},
                              headers=H(user_token))).status_code == 201
    await asyncio.sleep(0.2)


def test_report_email_through_fake_smtp_without_leaking(notify, monkeypatch, caplog):
    from .test_mailer import FakeSMTP
    caplog.set_level(logging.DEBUG)
    monkeypatch.undo()                                  # real mailer.send_mail + fake smtplib below
    import smtplib
    monkeypatch.setattr(smtplib, "SMTP", FakeSMTP)
    monkeypatch.setattr(config, "SMTP_HOST", "smtp.example.test")
    monkeypatch.setattr(config, "SMTP_USER", "login@example.test")
    monkeypatch.setattr(config, "SMTP_PASSWORD", "smtp-pass-SECRET")
    monkeypatch.setattr(config, "SMTP_FROM", "no-reply@example.test")
    monkeypatch.setattr(config, "SMTP_DAILY_LIMIT", 100)
    monkeypatch.setattr(config, "ADMIN_NOTIFY_EMAIL", "someone.private@example.test")
    FakeSMTP.instances.clear()
    with db() as c:
        c.execute("DELETE FROM v1_lyrics_report_mail")
        c.execute("DELETE FROM v1_lyrics_report_queue")
    tid = _add_track(title="Smtp", artist="S")
    lr.create_report(tid, _uid("testuser"), "other")
    assert lr.flush_due_sync() == 1
    msg = FakeSMTP.instances[-1].sent[0]
    assert msg["To"] == "someone.private@example.test"
    assert "smtp-pass-SECRET" not in caplog.text and "someone.private" not in caplog.text


# ═════════════════════════════════════════════════════════════════════ C. clean metadata

SP = {"id": "sp1", "name": "Monaco - Remastered 2022", "duration_ms": 244000,
      "artists": [{"name": "Bad Bunny"}], "album": {"name": "Nadie Sabe"}, "popularity": 80}
MESSY = {"id": "m1", "title": "Bad Bunny - Monaco (Official Video) [HD]", "artist": "BadBunnyVEVO", "duration": 245}


def test_cleanmeta_scoring():
    cand, conf, info = lcm.pick(MESSY, [SP, dict(SP, id="x", name="Other Song")])
    assert cand["id"] == "sp1" and conf >= lcm.MIN_CONFIDENCE
    assert lcm.to_meta(cand) == {"clean_title": "Monaco", "clean_artist": "Bad Bunny", "clean_album": "Nadie Sabe",
                                 "duration_ms": 244000, "spotify_id": "sp1"}
    assert lcm.pick(dict(MESSY, duration=260), [SP])[0] is None                      # > 3 s apart
    assert lcm.pick(MESSY, [dict(SP, duration_ms=247900)])[0] is not None            # within 3 s
    assert lcm.pick(MESSY, [dict(SP, artists=[{"name": "Someone Else"}])])[0] is None
    assert lcm.pick(dict(MESSY, duration=None), [SP])[0] is not None                 # exact title tokens, no duration


@pytest.fixture
def spotify_mock(monkeypatch):
    calls = []
    results = {"items": [SP]}

    async def fake_get(path, params):
        calls.append((path, params))
        return {"tracks": results}

    monkeypatch.setattr(lcm, "_spotify_get", fake_get)
    monkeypatch.setattr(lcm, "spotify_available", lambda: True)
    fake_get.results = results
    fake_get.calls = calls
    return fake_get


def test_ensure_meta_stores_and_skips_mapped(spotify_mock):
    tid = _add_track(title=MESSY["title"], artist=MESSY["artist"], duration=245)
    meta = lcm.ensure_meta({**MESSY, "id": tid})
    assert meta["clean_title"] == "Monaco" and meta["spotify_id"] == "sp1"
    assert lcm.get_meta(tid)["clean_artist"] == "Bad Bunny"
    n = len(spotify_mock.calls)
    assert lcm.ensure_meta({**MESSY, "id": tid}) and len(spotify_mock.calls) == n    # cached
    # no match: a row without spotify_id; not asked again, get_meta ignores it
    tid2 = _add_track(title="zzz qqq", artist="nobody", duration=100)
    assert lcm.ensure_meta({"id": tid2, "title": "zzz qqq", "artist": "nobody", "duration": 100}) is None
    n = len(spotify_mock.calls)
    assert lcm.ensure_meta({"id": tid2, "title": "zzz qqq", "artist": "nobody", "duration": 100}) is None
    assert len(spotify_mock.calls) == n and lcm.get_meta(tid2) is None
    # mapped to Spotify: library metadata is already clean, nothing is looked up
    tid3 = _add_track(title="Monaco", artist="Bad Bunny", duration=244)
    with db() as c:
        c.execute("INSERT OR REPLACE INTO v1_spotify_track_map VALUES (?,?,?,?)", ("sp1", tid3, "match", "2026-01-01"))
    n = len(spotify_mock.calls)
    assert lcm.ensure_meta({"id": tid3, "title": "Monaco", "artist": "Bad Bunny", "duration": 244}) is None
    assert len(spotify_mock.calls) == n


def test_ensure_meta_spotify_failure_stores_nothing(monkeypatch):
    async def boom(path, params):
        raise RuntimeError("down")

    monkeypatch.setattr(lcm, "_spotify_get", boom)
    monkeypatch.setattr(lcm, "spotify_available", lambda: True)
    tid = _add_track(title="x y", artist="z", duration=100)
    assert lcm.ensure_meta({"id": tid, "title": "x y", "artist": "z", "duration": 100}) is None
    with db() as c:
        assert c.execute("SELECT 1 FROM v1_lyrics_lookup_meta WHERE track_id=?", (tid,)).fetchone() is None


def test_lookup_uses_clean_values_and_library_untouched(spotify_mock, lrclib):
    tid = _add_track(title=MESSY["title"], artist=MESSY["artist"], duration=245)
    lcm.ensure_meta({**MESSY, "id": tid})
    lrclib.records = [rec(1, "Monaco", "Bad Bunny", 244, synced="[00:01.00] a\n[00:05.00] b")]
    res = la.lookup({"id": tid, "title": MESSY["title"], "artist": MESSY["artist"], "album": None, "duration": 245})
    assert res.status == la.STATUS_FOUND and res.guess_label == "spotify"
    assert any("Monaco" in str(r.url) and "Official" not in str(r.url) for r in lrclib.calls[:1])
    conn = sqlite3.connect(os.environ["_NOVA_TEST_DB"])
    row = conn.execute("SELECT title, artist FROM tracks WHERE id=?", (tid,)).fetchone()
    conn.close()
    assert row == (MESSY["title"], MESSY["artist"])                                   # library.db unchanged


async def test_track_lyrics_search_query_uses_clean_values(client, user_token, spotify_mock, monkeypatch):
    seen = []

    async def fake_all(q):
        seen.append(q)
        return []

    monkeypatch.setattr(ls, "search_all", fake_all)
    tid = _add_track(title=MESSY["title"], artist=MESSY["artist"], duration=245)
    r = await client.get(f"/tracks/{tid}/lyrics/search", headers=H(user_token))
    assert r.status_code == 200 and seen == ["Bad Bunny - Monaco"]


def test_cleanmeta_batch_dry_run_then_apply(spotify_mock, lrclib, monkeypatch):
    tid = _add_track(title=MESSY["title"], artist=MESSY["artist"], duration=245)
    lrclib.records = [rec(1, "Monaco", "Bad Bunny", 244, synced="[00:01.00] a\n[00:05.00] b")]
    rep = lcm.run(False, limit=0)
    assert rep["mode"] == "dry-run" and rep["matched"] >= 1 and lcm.get_meta(tid) is None
    assert any(e["track_id"] == tid for e in rep["examples"])
    assert _auto_row(tid) is None
    rep = lcm.run(True, limit=0)
    assert lcm.get_meta(tid)["clean_title"] == "Monaco"
    assert rep["lyrics_found_after"] >= 1 and _auto_row(tid)["status"] == "found"


# ═════════════════════════════════════════════════════════════════════ D. search by lyric phrase

SYNCED = "[00:01.00] Quiero verte otra vez\n[00:05.50] mi corazón no te olvida\n[00:10.25] bajo la luna llena\n[00:14.00] oh oh oh"


async def test_search_by_phrase_accent_insensitive(client, user_token, admin_token):
    tid = _add_track(title="Luna Song", artist="Lunar")
    r = await client.put(f"/tracks/{tid}/lyrics", json={"format": "lrc", "content": SYNCED}, headers=H(user_token))
    assert r.status_code == 200
    r = await client.get("/search/lyrics", params={"q": "corazon no te olvida"}, headers=H(user_token))
    assert r.status_code == 200
    hit = [h for h in r.json() if h["track"]["id"] == tid][0]
    assert "«" in hit["snippet"] and "»" in hit["snippet"] and "corazón" in hit["snippet"]
    assert hit["lineStart"] == 5.5 and hit["track"]["title"] == "Luna Song" and "artists" in hit["track"]
    # all words, any order within the song; prefix of the last word
    assert tid in [h["track"]["id"] for h in (await client.get("/search/lyrics", params={"q": "luna olvid"},
                                                               headers=H(user_token))).json()]
    assert (await client.get("/search/lyrics", params={"q": "zzzzqqqq"}, headers=H(user_token))).json() == []
    assert (await client.get("/search/lyrics", params={"q": "ab"}, headers=H(user_token))).json() == []
    # /search gets an extra `lyrics` key, nothing else changes
    s = (await client.get("/search", params={"q": "corazon"}, headers=H(user_token))).json()
    assert {"tracks", "albums", "artists", "playlists", "lyrics"} <= set(s)
    assert tid in [h["track"]["id"] for h in s["lyrics"]]
    short = (await client.get("/search", params={"q": "co"}, headers=H(user_token))).json()
    assert "lyrics" not in short and "tracks" in short
    # delete -> removed from the index
    assert (await client.delete(f"/tracks/{tid}/lyrics", headers=H(user_token))).status_code == 204
    assert tid not in [h["track"]["id"] for h in (await client.get("/search/lyrics", params={"q": "corazon"},
                                                                   headers=H(user_token))).json()]
    assert (await client.get("/search/lyrics", params={"q": "corazon"})).status_code == 401


async def test_fts_index_follows_auto_lookup_and_backfill(client, user_token):
    tid = _add_track(title="Auto Song", artist="Auto")
    la.store(tid, la.LookupResult(la.STATUS_FOUND, plain="zumbido de abejas en primavera\nsegunda linea"))
    hits = lyrics_fts.search("abejas primavera", 5)
    assert [h["track"]["id"] for h in hits] == [tid] and hits[0]["lineStart"] is None
    # backfill indexes tracks that have no index entry yet (e.g. lyrics that existed before the feature)
    tid2 = _add_track(title="Old Song", artist="Old")
    with db() as c:
        c.execute("INSERT INTO v1_lyrics(track_id,format,content,updated_at,updated_by) VALUES (?,?,?,?,?)",
                  (tid2, "plain", "antigua cancion de mariposas nocturnas", "2026-01-01", "x"))
        c.execute("DELETE FROM v1_lyrics_fts_meta WHERE track_id=?", (tid2,))
    assert not lyrics_fts.search("mariposas", 5)
    assert lyrics_fts.backfill() >= 1
    assert [h["track"]["id"] for h in lyrics_fts.search("mariposas", 5)] == [tid2]
    assert lyrics_fts.backfill() == 0                                   # incremental: nothing left


# ═════════════════════════════════════════════════════════════════════ E. translation

ES_LINES = ["Quiero verte otra vez", "mi corazón no te olvida", "bajo la luna llena", "y el amor que sentimos"]
ES_SYNCED = "\n".join(f"[00:{i * 4 + 1:02d}.00] {l}" for i, l in enumerate(ES_LINES))
TR_SEARCH = {"response": {"sections": [{"type": "song", "hits": [
    {"type": "song", "result": {"url": "https://genius.com/Genius-english-translations-lunar-luna-song-english-translation-lyrics",
                                "title": "Lunar - Luna Song (English Translation)",
                                "artist_names": "Genius English Translations",
                                "primary_artist": {"name": "Genius English Translations"}}},
    {"type": "song", "result": {"url": "https://genius.com/Genius-english-translations-other-thing-english-translation-lyrics",
                                "title": "Other - Thing (English Translation)", "artist_names": "Genius English Translations",
                                "primary_artist": {"name": "Genius English Translations"}}},
    {"type": "song", "result": {"url": "https://genius.com/Lunar-luna-song-lyrics", "title": "Luna Song",
                                "artist_names": "Lunar", "primary_artist": {"name": "Lunar"}}}]}]}}


def tr_page(lines):
    return '<html><body><div data-lyrics-container="true">' + "<br>".join(lines) + "</div></body></html>"


@pytest.fixture
def tr_env(net2, monkeypatch):
    net2.genius_search = TR_SEARCH
    net2.genius_page = tr_page(["I want to see you again", "my heart does not forget you",
                                "under the full moon", "and the love we feel"])
    calls = []

    def fake_argos(texts, src, dst):
        calls.append((src, dst, list(texts)))
        return [f"[{dst}] {t}" if t.strip() else "" for t in texts]

    monkeypatch.setattr(lt, "argos_translate", fake_argos)
    monkeypatch.setattr(lt, "nllb_available", lambda: False)          # never touch the real model in tests
    fake_argos.calls = calls
    return net2, fake_argos


async def test_translation_prefers_genius_and_aligns(client, user_token, tr_env):
    net2, argos = tr_env
    tid = _add_track(title="Luna Song", artist="Lunar")
    await client.put(f"/tracks/{tid}/lyrics", json={"format": "lrc", "content": ES_SYNCED}, headers=H(user_token))
    r = await client.get(f"/tracks/{tid}/lyrics/translation", params={"to": "en"}, headers=H(user_token))
    assert r.status_code == 200
    b = r.json()
    assert b["source"] == "genius" and b["lang"] == "en" and len(b["lines"]) == 4
    assert b["lines"][1] == {"text": "my heart does not forget you", "start": 5.0}
    assert not argos.calls
    again = await client.get(f"/tracks/{tid}/lyrics/translation", params={"to": "en"}, headers=H(user_token))
    assert again.json() == b                                              # cached


async def test_translation_falls_back_to_argos_and_keeps_alignment(client, user_token, tr_env):
    net2, argos = tr_env
    net2.genius_page = tr_page(["only", "three", "lines"])               # does not line up
    tid = _add_track(title="Luna Song", artist="Lunar")
    synced = ES_SYNCED + "\n[00:30.00] "                                  # an empty timed line stays empty
    await client.put(f"/tracks/{tid}/lyrics", json={"format": "lrc", "content": synced}, headers=H(user_token))
    b = (await client.get(f"/tracks/{tid}/lyrics/translation", params={"to": "en"}, headers=H(user_token))).json()
    assert b["source"] == "argos" and len(b["lines"]) == 5
    assert b["lines"][0]["text"] == "[en] Quiero verte otra vez" and b["lines"][0]["start"] == 1.0
    assert b["lines"][4] == {"text": "", "start": 30.0}
    assert argos.calls[0][:2] == ("es", "en")
    # the original changes -> the cache is dropped
    await client.put(f"/tracks/{tid}/lyrics", json={"format": "lrc", "content": ES_SYNCED + "\n[00:40.00] nueva linea"},
                     headers=H(user_token))
    b2 = (await client.get(f"/tracks/{tid}/lyrics/translation", params={"to": "en"}, headers=H(user_token))).json()
    assert len(b2["lines"]) == 5 and len(argos.calls) == 2


async def test_translation_errors(client, user_token, tr_env, monkeypatch):
    net2, argos = tr_env
    tid = _add_track(title="Luna Song", artist="Lunar")
    assert (await client.get(f"/tracks/{tid}/lyrics/translation", params={"to": "xx"}, headers=H(user_token))).status_code == 400
    assert (await client.get(f"/tracks/{tid}/lyrics/translation", params={"to": "en"}, headers=H(user_token))).status_code == 404
    assert (await client.get("/tracks/nope/lyrics/translation", params={"to": "en"}, headers=H(user_token))).status_code == 404
    await client.put(f"/tracks/{tid}/lyrics", json={"format": "lrc", "content": ES_SYNCED}, headers=H(user_token))
    assert (await client.get(f"/tracks/{tid}/lyrics/translation", params={"to": "es"}, headers=H(user_token))).status_code == 422
    net2.genius_status = 429                                              # Genius cooling down: Argos still works
    ok = await client.get(f"/tracks/{tid}/lyrics/translation", params={"to": "en"}, headers=H(user_token))
    assert ok.status_code == 200 and ok.json()["source"] == "argos"

    def none(texts, src, dst):
        raise lt.TranslationUnavailable("no model")

    monkeypatch.setattr(lt, "argos_translate", none)
    with db() as c:
        c.execute("DELETE FROM v1_lyrics_translations")
    bad = await client.get(f"/tracks/{tid}/lyrics/translation", params={"to": "en"}, headers=H(user_token))
    assert bad.status_code == 422 and bad.json()["code"] == "translation_unavailable"


async def test_same_language_reports_detected(client, user_token, tr_env):
    tid = _add_track(title="Luna Song", artist="Lunar")
    await client.put(f"/tracks/{tid}/lyrics", json={"format": "lrc", "content": ES_SYNCED}, headers=H(user_token))
    r = await client.get(f"/tracks/{tid}/lyrics/translation", params={"to": "es"}, headers=H(user_token))
    assert r.status_code == 422 and r.json()["code"] == "same_language" and r.json()["detected"] == "es"


async def test_nllb_path_aligns_and_beats_argos(client, user_token, tr_env, monkeypatch):
    net2, argos = tr_env
    net2.genius_page = tr_page(["only", "three", "lines"])               # Genius does not line up
    monkeypatch.setattr(lt, "nllb_available", lambda: True)
    calls = []

    def fake_nllb(texts, src, dst):
        calls.append((src, dst, list(texts)))
        return [f"<{dst}> {t}" if t.strip() else "" for t in texts]

    monkeypatch.setattr(lt, "nllb_translate", fake_nllb)
    tid = _add_track(title="Luna Song", artist="Lunar")
    await client.put(f"/tracks/{tid}/lyrics", json={"format": "lrc", "content": ES_SYNCED + "\n[00:30.00] "},
                     headers=H(user_token))
    b = (await client.get(f"/tracks/{tid}/lyrics/translation", params={"to": "pt"}, headers=H(user_token))).json()
    assert b["source"] == b["engine"] == "nllb" and b["detected"] == "es" and len(b["lines"]) == 5
    assert b["lines"][0] == {"text": "<pt> Quiero verte otra vez", "start": 1.0}
    assert b["lines"][4] == {"text": "", "start": 30.0}
    assert len(calls) == 1 and calls[0][:2] == ("es", "pt") and not argos.calls
    again = (await client.get(f"/tracks/{tid}/lyrics/translation", params={"to": "pt"}, headers=H(user_token))).json()
    assert again["lines"] == b["lines"] and again["detected"] == "es" and len(calls) == 1      # cached


async def test_nllb_failure_falls_back_to_argos(client, user_token, tr_env, monkeypatch):
    net2, argos = tr_env
    net2.genius_page = tr_page(["only"])
    monkeypatch.setattr(lt, "nllb_available", lambda: True)

    def boom(texts, src, dst):
        raise RuntimeError("cuda oom")

    monkeypatch.setattr(lt, "nllb_translate", boom)
    tid = _add_track(title="Luna Song", artist="Lunar")
    await client.put(f"/tracks/{tid}/lyrics", json={"format": "lrc", "content": ES_SYNCED}, headers=H(user_token))
    b = (await client.get(f"/tracks/{tid}/lyrics/translation", params={"to": "en"}, headers=H(user_token))).json()
    assert b["engine"] == "argos" and len(b["lines"]) == 4


async def test_languages_endpoint_and_capability(client, user_token, monkeypatch):
    monkeypatch.setattr(lt, "gpu_available", lambda: True)
    monkeypatch.setattr(lt, "nllb_available", lambda: True)
    r = await client.get("/lyrics/translation/languages", headers=H(user_token))
    b = r.json()
    codes = [l["code"] for l in b["languages"]]
    assert r.status_code == 200 and b["gpu"] is True
    assert {"es", "en", "pt", "fr", "it", "de", "ca", "ja", "ko", "zh"} <= set(codes)
    assert all(l["name"] for l in b["languages"])
    monkeypatch.setattr(lt, "nllb_available", lambda: False)
    assert (await client.get("/lyrics/translation/languages", headers=H(user_token))).json()["gpu"] is False
    info = (await client.get("/info")).json()
    assert info["capabilities"]["lyricsTranslation"] and info["capabilities"]["lyricsTranslationTargets"] is True


def test_nllb_translate_batches_once_and_keeps_blanks(monkeypatch):
    seen = {}

    class R:
        def __init__(self, h): self.hypotheses = [h]

    class FakeTr:
        def translate_batch(self, batch, **kw):
            seen["batch"], seen["kw"] = batch, kw
            return [R([kw["target_prefix"][0][0], "▁hola", "</s>"]) for _ in batch]

    class FakeSp:
        def encode(self, t, out_type=str): return ["▁" + w for w in t.split()]
        def decode(self, toks): return "".join(toks).replace("▁", " ").strip()

    monkeypatch.setattr(lt, "nllb_available", lambda: True)
    monkeypatch.setitem(lt._nllb, "tr", FakeTr())
    monkeypatch.setitem(lt._nllb, "sp", FakeSp())
    out = lt.nllb_translate(["hello (oh)", "", "bye"], "en", "es")
    assert out == ["hola", "", "hola"] and len(seen["batch"]) == 2
    assert seen["batch"][0][0] == "eng_Latn" and seen["batch"][0][-1] == "</s>" and "▁(oh)" in seen["batch"][0]
    assert seen["kw"]["target_prefix"] == [["spa_Latn"]] * 2


def test_detect_lang_and_align():
    assert lt.detect_lang(["Quiero verte otra vez", "mi corazón no te olvida", "bajo la luna llena de amor"]) == "es"
    assert lt.detect_lang(["I want to see you again", "my heart does not forget you", "love is all you need"]) == "en"
    assert lt.detect_lang(["la la la", "oh"]) is None
    assert lt.detect_lang(["Eu te amo muito meu amor", "você é tudo pra mim", "não consigo viver sem você"]) == "pt"
    o = [{"text": "a", "start": 1.0}, {"text": "", "start": None}, {"text": "b", "start": 2.0}]
    assert lt.align(o, ["x", "", "y"]) == [{"text": "x", "start": 1.0}, {"text": "", "start": None}, {"text": "y", "start": 2.0}]
    assert lt.align(o, ["x"]) is None


def test_argos_route_pivots_through_english(monkeypatch):
    have = {("es", "en"), ("en", "es"), ("pt", "en")}
    monkeypatch.setattr(lt, "_package", lambda a, b: object() if (a, b) in have else None)
    assert lt._route("es", "en") == [("es", "en")]
    assert lt._route("pt", "es") == [("pt", "en"), ("en", "es")]
    with pytest.raises(lt.TranslationUnavailable):
        lt._route("fr", "es")


@pytest.mark.skipif(not {("es", "en"), ("en", "es")} <= set(lt.installed_pairs()), reason="Argos models not installed")
def test_argos_real_models_es_en():
    out = lt.argos_translate(["Yo te quiero tanto", "", "Bailando bajo la luna"], "es", "en")
    assert out[1] == "" and "love" in out[0].lower() and "moon" in out[2].lower()
    assert lt.argos_translate(["I love you so much"], "en", "es")[0]


# ═════════════════════════════════════════════════════════════════════ F. retry scheduler

def _set_auto(tid, status, fetched_at, attempts=1, retry_at=None):
    with db() as c:
        c.execute("INSERT OR REPLACE INTO v1_lyrics_auto(track_id,status,source,fetched_at,retry_at,attempts) "
                  "VALUES (?,?,?,?,?,?)", (tid, status, "lrclib", fetched_at.isoformat(), retry_at, attempts))


def test_retry_backoff_schedule_and_candidates(monkeypatch):
    now = datetime.now(timezone.utc)
    assert [lrt.backoff_for(n) for n in (1, 2, 3, 4, 9)] == [timedelta(hours=h) for h in (6, 24, 72, 168, 168)]
    ids = {k: _add_track(title=f"Retry {k}", artist="R") for k in "abcdefg"}
    _set_auto(ids["a"], "not_found", now - timedelta(hours=7), 1)          # due
    _set_auto(ids["b"], "not_found", now - timedelta(hours=5), 1)          # not yet
    _set_auto(ids["c"], "not_found", now - timedelta(hours=30), 2)         # due (24 h)
    _set_auto(ids["d"], "not_found", now - timedelta(hours=30), 3)         # not yet (3 d)
    _set_auto(ids["e"], "retry_later", now - timedelta(hours=1), 0, (now - timedelta(minutes=1)).isoformat())   # due
    _set_auto(ids["f"], "retry_later", now - timedelta(hours=1), 0, (now + timedelta(hours=1)).isoformat())     # cooling
    _set_auto(ids["g"], "not_found", now - timedelta(hours=40), 1)
    with db() as c:                                                        # g has stored lyrics: skipped
        c.execute("INSERT OR REPLACE INTO v1_lyrics(track_id,format,content,updated_at,updated_by) VALUES (?,?,?,?,?)",
                  (ids["g"], "plain", "x\ny", "2026", "u"))
    got = {t["id"] for t in lrt.candidates(1000)}
    mine = set(ids.values())
    assert got & mine == {ids["a"], ids["c"], ids["e"]}
    assert len(lrt.candidates(2)) == 2                                     # max per run


async def test_retry_run_finds_lyrics_and_reports_status(client, admin_token, user_token, lrclib):
    now = datetime.now(timezone.utc)
    tid = _add_track(title="Happy Monday", artist="W Sound", duration=188)
    _set_auto(tid, "not_found", now - timedelta(hours=8), 1)
    lrclib.records = [rec(1, "Happy Monday", "W Sound", 188, synced="[00:01.00] Oye\n[00:03.00] Happy Monday")]
    # only this track is due: park the other fixtures' rows
    with db() as c:
        c.execute("UPDATE v1_lyrics_auto SET fetched_at=? WHERE status='not_found' AND track_id<>?",
                  (now.isoformat(), tid))
        c.execute("UPDATE v1_lyrics_auto SET retry_at=? WHERE status='retry_later'", ((now + timedelta(days=1)).isoformat(),))
    res = await asyncio.to_thread(lrt.run_once, 150, "test")
    assert res["found"] == 1 and res["checked"] == 1 and _auto_row(tid)["status"] == "found"
    st = (await client.get("/admin/lyrics/retry-status", headers=H(admin_token))).json()
    assert st["lastRun"]["checked"] == 1 and st["lastRun"]["found"] == 1 and st["lastRun"]["trigger"] == "test"
    assert st["intervalHours"] == 6 and st["maxPerRun"] == 150 and "nextRunAt" in st and "pending" in st
    assert (await client.get("/admin/lyrics/retry-status", headers=H(user_token))).status_code == 403


def test_retry_not_found_again_increments_attempts_and_rate_limit_keeps_retry_later(lrclib, net2):
    now = datetime.now(timezone.utc)
    tid = _add_track(title="Nothing Here", artist="Nobody", duration=100)
    _set_auto(tid, "not_found", now - timedelta(hours=7), 1)
    lrclib.records = []
    net2.lm_search = "<html></html>"
    net2.genius_search = {"response": {"sections": []}}
    with db() as c:
        c.execute("UPDATE v1_lyrics_auto SET fetched_at=? WHERE status='not_found' AND track_id<>?", (now.isoformat(), tid))
        c.execute("UPDATE v1_lyrics_auto SET retry_at=? WHERE status='retry_later'", ((now + timedelta(days=1)).isoformat(),))
    lrt.run_once(10, "test")
    row = _auto_row(tid)
    assert row["status"] == "not_found" and row["attempts"] == 2
    assert tid not in [r["track_id"] for r in lrt.due_rows(now + timedelta(hours=7))]       # 24 h backoff now
    assert tid in [r["track_id"] for r in lrt.due_rows(now + timedelta(hours=25))]


# ═════════════════════════════════════════════════════════════════════ G. publish to LRCLIB

def test_solve_challenge_small_target():
    target = "00" + "ff" * 31                         # about 1 in 256
    n = lp.solve_challenge("abc123", target)
    assert lp.verify_nonce("abc123", n, target)
    assert int(hashlib.sha256(f"abc123{n}".encode()).hexdigest(), 16) <= int(target, 16)
    assert all(not lp.verify_nonce("abc123", k, target) for k in range(n))              # the smallest nonce
    with pytest.raises(lp.PublishError):
        lp.solve_challenge("abc123", "00" * 32, max_seconds=-1)


class FakeLrclibPublish:
    def __init__(self):
        self.calls, self.publish_status = [], 201
        self.target = "00" + "ff" * 31

    async def handler(self, req: httpx.Request) -> httpx.Response:
        self.calls.append(req)
        assert req.headers["user-agent"].startswith("Nocturne/")
        if req.url.path == "/api/request-challenge":
            return httpx.Response(200, json={"prefix": "pfx", "target": self.target})
        if req.url.path == "/api/publish":
            prefix, nonce = req.headers["x-publish-token"].split(":")
            assert lp.verify_nonce(prefix, int(nonce), self.target)
            return httpx.Response(self.publish_status, json={"message": "bad"} if self.publish_status >= 400 else {})
        return httpx.Response(404)


@pytest.fixture
def publish_net(monkeypatch):
    f = FakeLrclibPublish()
    monkeypatch.setattr(lp, "_TRANSPORT", httpx.MockTransport(f.handler))
    return f


async def test_publish_flow_uses_clean_metadata(client, user_token, publish_net, spotify_mock):
    tid = _add_track(title=MESSY["title"], artist=MESSY["artist"], duration=245)
    await asyncio.to_thread(lcm.ensure_meta, {**MESSY, "id": tid})
    synced = "\n".join(f"[00:{i * 3:02d}.{i * 7 % 100:02d}] line number {i}" for i in range(6))
    await client.put(f"/tracks/{tid}/lyrics", json={"format": "lrc", "content": synced, "source": "tap-sync"},
                     headers=H(user_token))
    r = await client.post(f"/tracks/{tid}/lyrics/publish-lrclib", headers=H(user_token))
    assert r.status_code == 200 and r.json() == {"published": True, "trackName": "Monaco", "artistName": "Bad Bunny"}
    pub = [c for c in publish_net.calls if c.url.path == "/api/publish"][0]
    body = json.loads(pub.content)
    assert body == {"trackName": "Monaco", "artistName": "Bad Bunny", "albumName": "Nadie Sabe", "duration": 245,
                    "plainLyrics": "\n".join(f"line number {i}" for i in range(6)), "syncedLyrics": synced}
    again = await client.post(f"/tracks/{tid}/lyrics/publish-lrclib", headers=H(user_token))
    assert again.status_code == 409 and again.json()["code"] == "already_published"


async def test_publish_permissions_and_errors(client, user_token, admin_token, publish_net):
    synced = "\n".join(f"[00:{i * 3:02d}.00] words {i}" for i in range(6))
    tid = _add_track(title="Pub Song", artist="Pub Artist", duration=120)
    assert (await client.post(f"/tracks/{tid}/lyrics/publish-lrclib", headers=H(user_token))).status_code == 400   # nothing saved
    await client.put(f"/tracks/{tid}/lyrics", json={"format": "plain", "content": "a\nb\nc\nd\ne"}, headers=H(user_token))
    assert (await client.post(f"/tracks/{tid}/lyrics/publish-lrclib", headers=H(user_token))).status_code == 400   # not synced
    await client.put(f"/tracks/{tid}/lyrics", json={"format": "lrc", "content": synced}, headers=H(user_token))
    other = await second_user(client)
    assert (await client.post(f"/tracks/{tid}/lyrics/publish-lrclib", headers=H(other))).status_code == 403
    assert (await client.post(f"/tracks/{tid}/lyrics/publish-lrclib")).status_code == 401
    publish_net.publish_status = 400
    bad = await client.post(f"/tracks/{tid}/lyrics/publish-lrclib", headers=H(user_token))
    assert bad.status_code == 502 and bad.json()["code"] == "lrclib_rejected"
    publish_net.publish_status = 201
    assert (await client.post(f"/tracks/{tid}/lyrics/publish-lrclib", headers=H(admin_token))).status_code == 200     # admin may


async def test_publish_rate_limit_5_per_day_and_disabled_without_transport(client, user_token, publish_net, monkeypatch):
    codes = []
    for i in range(6):
        tid = _add_track(title=f"Rate {i}", artist="R", duration=100)
        synced = "\n".join(f"[00:{k * 3:02d}.00] rate {i} {k}" for k in range(6))
        await client.put(f"/tracks/{tid}/lyrics", json={"format": "lrc", "content": synced}, headers=H(user_token))
        codes.append((await client.post(f"/tracks/{tid}/lyrics/publish-lrclib", headers=H(user_token))).status_code)
    assert codes == [200] * 5 + [429]
    monkeypatch.setattr(lp, "_TRANSPORT", None)
    assert (await client.post(f"/tracks/{tid}/lyrics/publish-lrclib", headers=H(user_token))).status_code == 503


# ═════════════════════════════════════════════════════════════════════ H. tap-sync, I. info

async def test_tap_sync_save_accepts_centiseconds_and_500_lines(client, user_token):
    tid = _add_track(title="Tap", artist="T", duration=600)
    lrc = "\n".join(f"[{i // 60:02d}:{i % 60:02d}.{(i * 13) % 100:02d}] tapped line {i}" for i in range(500))
    r = await client.put(f"/tracks/{tid}/lyrics", json={"format": "lrc", "content": lrc, "source": "tap-sync"},
                         headers=H(user_token))
    assert r.status_code == 200 and r.json()["source"] == "tap-sync"
    got = (await client.get(f"/tracks/{tid}/lyrics", headers=H(user_token))).json()
    assert got["synced"] == lrc and got["origin"] == "tap-sync" and got["source"] == "user"
    assert len(got["synced"].splitlines()) == 500


async def test_info_capabilities(client):
    caps = (await client.get("/info")).json()["capabilities"]
    assert caps["lyricsReports"] is True and caps["lyricsSearchByText"] is True
    assert caps["lyricsTranslation"] is True and "lyricsPublish" in caps


def test_mailer_log_masks_recipient():
    assert mailer._mask("someone.private@example.test") == "s***@example.test"


async def test_history_items_and_revert_alias(client, user_token, admin_token):
    tid = _add_track(title="Hist", artist="H")
    await client.put(f"/tracks/{tid}/lyrics", json={"format": "plain", "content": "uno\ndos\n\ntres"}, headers=H(user_token))
    await client.put(f"/tracks/{tid}/lyrics", json={"format": "plain", "content": "nuevo"}, headers=H(admin_token))
    h = (await client.get(f"/admin/tracks/{tid}/lyrics/history", headers=H(admin_token))).json()
    assert h["versions"] and h["current"]                                   # old fields kept
    it = h["items"][0]
    assert it["by"] == "testuser" and it["lines"] == 3 and it["format"] == "plain" and it["source"] == "manual" and it["at"]
    r = await client.post(f"/admin/tracks/{tid}/lyrics/history/{it['id']}/revert", headers=H(admin_token))
    assert r.status_code == 200 and r.json()["revertedFrom"] == it["id"]
    assert (await client.get(f"/tracks/{tid}/lyrics", headers=H(admin_token))).json()["plain"] == "uno\ndos\n\ntres"
    assert (await client.post(f"/admin/tracks/{tid}/lyrics/history/99999/revert", headers=H(admin_token))).status_code == 404
    assert (await client.get("/info")).json()["capabilities"]["lyricsHistory"] is True
