"""Daily mixes: clustering, composition, cache, covers, endpoints, home shelf."""
from __future__ import annotations

import random
import secrets
import threading
from collections import Counter
from datetime import datetime, timedelta, timezone

import pytest

from nocturne_api import lifecycle, mixes as M
from nocturne_api.auth import create_account

NOW = datetime(2026, 11, 18, 12, tzinfo=timezone.utc)


def H(t):
    return {"Authorization": f"Bearer {t}"}


def T(i, artist, **kw):
    return {"id": i, "title": i, "artist": artist, "album": "Al-" + artist, "duration": 100, "cover_path": None, **kw}


def test_subtitle():
    assert M.subtitle(["A"]) == "Con A"
    assert M.subtitle(["A", "B"]) == "Con A y B"
    assert M.subtitle(["A", "B", "C", "D"]) == "Con A, B y C"


def test_sessionize_and_cooccurrence_and_clusters():
    t0 = NOW
    plays = [("a", t0), ("b", t0 + timedelta(minutes=5)), ("c", t0 + timedelta(hours=5)), ("d", t0 + timedelta(hours=5, minutes=3))]
    assert M.sessionize(plays) == [["a", "b"], ["c", "d"]]
    edges = M.artist_cooccurrence([["x", "y"], ["z", "w"]], [["x", "y", "q"]])
    assert edges["x"]["y"] == 2 and edges["x"]["q"] == 1 and "z" not in edges["x"]
    w = Counter({"x": 10, "z": 8, "y": 5, "w": 4})
    cl = M.cluster_artists(w, edges, max_clusters=2)
    assert cl[0][:2] == ["x", "y"]
    assert "z" in cl[1]
    assert sorted(a for c in cl for a in c) == ["w", "x", "y", "z"]


def test_build_daily_mix_ratio_and_order():
    rng = random.Random(1)
    by_artist = {"a": [T(f"a{i}", "A") for i in range(30)], "b": [T(f"b{i}", "B") for i in range(30)]}
    pool = by_artist["a"] + by_artist["b"] + [T(f"z{i}", "Z") for i in range(30)]
    plays = Counter({f"a{i}": 10 - i % 10 for i in range(20)})
    plays.update({f"b{i}": 3 for i in range(10)})
    rows = M.build_daily(["a", "b"], by_artist, pool, plays=plays, liked=set(), used=set(),
                         playlist_co=Counter(), play_co=Counter(), recent=Counter(), rng=rng)
    ids = [r["id"] for r in rows]
    assert 30 <= len(ids) <= 50 and len(set(ids)) == len(ids)
    fav = [i for i in ids if plays.get(i, 0) > 0]
    assert 0.5 <= len(fav) / len(ids) <= 0.75


def _uid(username):
    from nocturne_api.db import connect
    with connect() as c:
        return c.execute("SELECT id FROM v1_accounts WHERE username=?", (username,)).fetchone()["id"]


def _wait_rebuild(uid):
    for thread in threading.enumerate():
        if thread.name == f"mixes-{uid}":
            thread.join(10)
            assert not thread.is_alive()


def _seed_library(n_artists=3, per=20):
    import database as nova_db
    conn = nova_db.connect()
    conn.execute("DELETE FROM tracks WHERE id LIKE 'mx%'")
    rows = []
    for a in range(n_artists):
        for i in range(per):
            rows.append((f"mx{a}_{i}", f"Song {a}-{i}", f"Artist{a}", f"Album{a}", 180, "/tmp/x.mp3", None,
                         f"2026-0{1 + a}-0{1 + i % 9}T00:00:00+00:00", None, None, None, None, i, None))
    conn.executemany("INSERT INTO tracks VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)", rows)
    conn.commit()
    conn.close()


def _seed_plays(uid, rows):
    from nocturne_api.db import connect
    with connect() as c:
        c.execute("DELETE FROM v1_plays WHERE user_id=?", (uid,))
        c.execute("DELETE FROM v1_likes WHERE user_id=?", (uid,))
        c.execute("DELETE FROM v1_mixes WHERE user_id=?", (uid,))
        c.executemany("INSERT INTO v1_plays(user_id,track_id,played_at,seconds) VALUES (?,?,?,?)",
                      [(uid, t, d.isoformat(), 30) for t, d in rows])


@pytest.mark.asyncio
async def test_mixes_endpoints_and_cache(client, user_token):
    _seed_library()
    uid = _uid("testuser")
    now = datetime.now(timezone.utc)
    plays = []
    for a in range(3):
        for i in range(12):  # recent plays (this month), grouped in sessions per artist
            plays.append((f"mx{a}_{i}", now - timedelta(days=a + 1, minutes=i * 3)))
    for i in range(12, 16):  # old plays -> "Redescubre"
        plays.append((f"mx0_{i}", now - timedelta(days=80)))
    plays += [(f"mx1_{i}", now - timedelta(days=100 + i)) for i in range(12, 16)]
    _seed_plays(uid, plays)

    r = await client.get("/mixes", headers=H(user_token))
    assert r.status_code == 200
    items = r.json()["items"]
    ids = [m["id"] for m in items]
    assert ids[0] == "daily-1" and "month" in ids
    assert items[0]["name"] == "Mix diario 1" and items[0]["description"].startswith("Con ")
    assert items[0]["mix"] is True and items[0]["trackCount"] >= M.MIN_TRACKS

    d = await client.get("/mixes/daily-1", headers=H(user_token))
    assert d.status_code == 200
    body = d.json()
    assert len(body["tracks"]) == body["trackCount"] and body["tracks"][0]["id"]
    assert len({t["id"] for t in body["tracks"]}) == len(body["tracks"])
    assert (await client.get("/mixes/nope", headers=H(user_token))).status_code == 404

    # cache: same generated_at until forced or older than 24 h
    gen = items[0]["generatedAt"]
    assert (await client.get("/mixes", headers=H(user_token))).json()["items"][0]["generatedAt"] == gen
    r2 = await client.post("/mixes/refresh", headers=H(user_token))
    assert r2.status_code == 200 and r2.json()["items"][0]["generatedAt"] != gen
    from nocturne_api.db import connect
    with connect() as c:
        c.execute("UPDATE v1_mixes SET generated_at=? WHERE user_id=?", ((now - timedelta(hours=25)).isoformat(), uid))
    old = (await client.get("/mixes", headers=H(user_token))).json()["items"][0]["generatedAt"]
    assert old == (now - timedelta(hours=25)).isoformat()     # answered at once with the old ones
    _wait_rebuild(uid)
    new = (await client.get("/mixes", headers=H(user_token))).json()["items"][0]["generatedAt"]
    assert new > (now - timedelta(hours=1)).isoformat()

    assert (await client.get("/mixes")).status_code == 401


@pytest.mark.asyncio
async def test_home_shelf_and_hidden_when_small(client, user_token):
    _seed_library()
    uid = _uid("testuser")
    now = datetime.now(timezone.utc)
    _seed_plays(uid, [(f"mx0_{i}", now - timedelta(days=1, minutes=i)) for i in range(12)]
                + [(f"mx1_{i}", now - timedelta(days=2, minutes=i)) for i in range(12)])
    h = (await client.get("/home", headers=H(user_token))).json()
    shelf = next(s for s in h["sections"] if s["id"] == "made-for-you")
    assert shelf["kind"] == "playlists" and shelf["items"][0]["mix"] is True
    assert h["sections"][0]["id"] == "made-for-you"

    # Tiny library, no history -> shelf hidden
    import database as nova_db
    conn = nova_db.connect()
    saved = [tuple(r) for r in conn.execute("SELECT * FROM tracks")]
    conn.execute("DELETE FROM tracks")
    conn.commit()
    conn.close()
    try:
        _seed_plays(uid, [])
        h = (await client.get("/home", headers=H(user_token))).json()
        assert all(s["id"] != "made-for-you" for s in h["sections"])
    finally:
        conn = nova_db.connect()
        conn.executemany(f"INSERT OR REPLACE INTO tracks VALUES ({','.join('?' * len(saved[0]))})", saved)
        conn.commit()
        conn.close()
        _seed_plays(uid, [])


@pytest.mark.asyncio
async def test_low_history_fallback_and_cover(client, user_token, tmp_path):
    from PIL import Image
    import database as nova_db
    _seed_library(2, 15)
    covers = []
    for i in range(4):
        p = tmp_path / f"c{i}.png"
        Image.new("RGB", (50, 80), (40 * i, 90, 200 - 40 * i)).save(p)
        covers.append(str(p))
    conn = nova_db.connect()
    for i, p in enumerate(covers):
        conn.execute("UPDATE tracks SET cover_path=? WHERE id=?", (p, f"mx{i % 2}_{i}"))
    conn.commit()
    conn.close()
    uid = _uid("testuser")
    _seed_plays(uid, [])  # no history
    items = (await client.get("/mixes", headers=H(user_token))).json()["items"]
    assert [m["id"] for m in items] == ["daily-1", "unplayed"]
    art = items[0]["artwork"]
    assert art and "/v1/media/mix-art/" in art[0]["url"]
    path = art[0]["url"].replace("http://testserver/v1", "")
    r = await client.get(path)
    assert r.status_code == 200 and r.headers["content-type"] == "image/jpeg"
    import io
    assert Image.open(io.BytesIO(r.content)).size == (640, 640)
    # tampered signature / traversal rejected
    assert (await client.get(path.replace("sig=", "sig=0"))).status_code == 403
    assert (await client.get("/media/mix-art/..%2f..%2fetc%2fpasswd?sig=a&exp=1")).status_code in (403, 404)
    conn = nova_db.connect()
    conn.execute("UPDATE tracks SET cover_path=NULL WHERE id LIKE 'mx%'")
    conn.commit()
    conn.close()


def _png(path, color, size=(40, 40)):
    from PIL import Image
    Image.new("RGB", size, color).save(path)
    return str(path)


def test_cover_collage_uses_distinct_covers_only(tmp_path, monkeypatch):
    from PIL import Image
    monkeypatch.setattr(M.config, "MUSIC_ROOT", str(tmp_path))
    # Same album: three copies of identical art under different paths, plus one distinct cover.
    a1 = _png(tmp_path / "a1.png", (200, 10, 10))
    a2 = _png(tmp_path / "a2.png", (200, 10, 10))
    a3 = _png(tmp_path / "a3.png", (200, 10, 10))
    b = _png(tmp_path / "b.png", (10, 200, 10))
    rows = [{"cover_path": p} for p in (a1, a2, a3, a1, b)]
    assert M._distinct_covers(rows, Image) == [a1, b]
    # Fewer than four distinct -> one big cover, no repeated tiles.
    name = M._cover_collage(rows, "k1")
    with Image.open(M.covers_dir() / name) as im:
        assert im.getpixel((5, 5)) == im.getpixel((600, 5)) == im.getpixel((5, 600)) == (200, 10, 10)
    # Four distinct -> a real 2x2 collage.
    cs = [_png(tmp_path / f"c{i}.png", c) for i, c in enumerate([(250, 0, 0), (0, 250, 0), (0, 0, 250), (250, 250, 0)])]
    name = M._cover_collage([{"cover_path": p} for p in cs + [a1]], "k2")
    with Image.open(M.covers_dir() / name) as im:
        px = {im.getpixel(xy)[:3] for xy in ((5, 5), (600, 5), (5, 600), (600, 600))}
        assert len(px) == 4


# ---------------------------------------------------------------------------
# Background rebuild
# ---------------------------------------------------------------------------

def _account():
    name = "mixer_" + secrets.token_hex(4)
    return {"id": create_account(name, "mixertest12345!"), "username": name}


def _fake_mixes(title):
    return [{"id": "daily-1", "title": title, "subtitle": "", "tracks": [{"id": "track001"}]}]


def _fake_generate(monkeypatch, title="new", gate=None, error=None):
    """Replaces the generation; returns the list of calls."""
    calls = []

    def generate(account, now=None):
        calls.append(account["id"])
        if gate:
            assert gate.wait(10)
        if error:
            raise error
        return _fake_mixes(title)

    monkeypatch.setattr(M, "generate", generate)
    return calls


def _stale_account(now=NOW):
    account = _account()
    M._store(account["id"], _fake_mixes("old"), now - timedelta(days=2))
    return account


def _titles(rows):
    return [r["title"] for r in rows]


def test_stale_mixes_are_answered_at_once_and_rebuilt_once(client, monkeypatch):
    account = _stale_account()
    gate = threading.Event()
    calls = _fake_generate(monkeypatch, gate=gate)
    try:
        assert _titles(M.get_mixes(account, now=NOW)) == ["old"]
        assert _titles(M.get_mixes(account, now=NOW)) == ["old"]     # neither waits nor starts another
    finally:
        gate.set()
        _wait_rebuild(account["id"])
    assert calls == [account["id"]]
    assert _titles(M.get_mixes(account, now=NOW)) == ["new"]


def test_failed_rebuild_keeps_old_mixes_and_waits_before_retrying(client, monkeypatch):
    account = _stale_account()
    calls = _fake_generate(monkeypatch, error=RuntimeError("boom"))
    for minutes, expected in ((0, 1), (9, 1), (10, 2)):
        assert _titles(M.get_mixes(account, now=NOW + timedelta(minutes=minutes))) == ["old"]
        _wait_rebuild(account["id"])
        assert len(calls) == expected


def test_force_and_empty_cache_generate_at_once(client, monkeypatch):
    account = _account()
    calls = _fake_generate(monkeypatch)
    assert _titles(M.get_mixes(account, now=NOW)) == ["new"]
    assert _titles(M.get_mixes(account, now=NOW)) == ["new"]
    assert len(calls) == 1
    M._store(account["id"], _fake_mixes("old"), NOW - timedelta(days=2))
    assert _titles(M.get_mixes(account, force=True, now=NOW)) == ["new"]
    assert len(calls) == 2


def test_no_rebuild_while_stopping(client, monkeypatch):
    account = _stale_account()
    calls = _fake_generate(monkeypatch)
    monkeypatch.setattr(lifecycle, "is_stopping", lambda: True)
    assert _titles(M.get_mixes(account, now=NOW)) == ["old"]
    _wait_rebuild(account["id"])
    assert calls == []


def test_rebuild_keeps_the_covers_being_served(client, tmp_path, monkeypatch):
    monkeypatch.setattr(M.config, "MUSIC_ROOT", str(tmp_path))
    account = _account()
    names = []
    for i, color in enumerate([(250, 0, 0), (0, 250, 0), (0, 0, 250)]):
        mix = _fake_mixes("m")
        mix[0]["tracks"] = [{"id": "track001", "cover_path": _png(tmp_path / f"art{i}.png", color)}]
        M._store(account["id"], mix, NOW)
        names.append(M._cached(account["id"])[0]["cover"])
    assert sorted(p.name for p in M.covers_dir().iterdir()) == sorted(names[1:])


def test_updating_brings_redescubre_without_waiting_a_day(tmp_path, monkeypatch):
    import sqlite3
    from nocturne_api import db
    path = str(tmp_path / "before.db")
    every = db._MIGRATIONS
    monkeypatch.setattr(db, "_MIGRATIONS", [m for m in every if m[0] < 27])
    db.migrate(path)
    fresh = datetime.now(timezone.utc).isoformat()
    with sqlite3.connect(path) as c:
        c.execute("INSERT INTO v1_mixes(user_id,mix_id,position,title,subtitle,track_ids,generated_at)"
                  " VALUES ('u','daily-1',0,'Mix diario 1','','[\"a\"]',?)", (fresh,))
    monkeypatch.setattr(db, "_MIGRATIONS", every)
    db.migrate(path)
    with db.connect(path) as c:
        rows = [dict(r) for r in c.execute("SELECT * FROM v1_mixes")]
    assert [r["mix_id"] for r in rows] == ["daily-1"]            # still there to be served meanwhile
    assert M._expired(rows, datetime.now(timezone.utc))
