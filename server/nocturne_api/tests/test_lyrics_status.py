"""Admin lyrics coverage / missing list: a track has lyrics if ANY source the player serves has them."""
from __future__ import annotations

import os
import sqlite3
import tempfile
from pathlib import Path

from nocturne_api import lyrics_status as lst
from .test_lyrics_auto import _add_track

REAL = "[00:01.50] a\n[00:04.25] b\n[00:09.10] c"
FAKE = "[by:NOVA Music Server]\n[00:00] a\n[00:10] b\n[00:20] c"


def H(t):
    return {"Authorization": f"Bearer {t}"}


def _auto(tid, status="found", synced=None, plain=None):
    from nocturne_api.db import connect
    with connect() as c:
        c.execute("INSERT OR REPLACE INTO v1_lyrics_auto (track_id,status,synced,plain,fetched_at) VALUES (?,?,?,?,?)",
                  (tid, status, synced, plain, "2026-01-01T00:00:00+00:00"))


def _stored(tid, fmt, content="x"):
    from nocturne_api.db import connect
    with connect() as c:
        c.execute("INSERT OR REPLACE INTO v1_lyrics (track_id,format,content,updated_at) VALUES (?,?,?,?)",
                  (tid, fmt, content, "now"))


def _tracks(ids):
    c = sqlite3.connect(os.environ["_NOVA_TEST_DB"])
    c.row_factory = sqlite3.Row
    rows = [dict(c.execute("SELECT * FROM tracks WHERE id=?", (i,)).fetchone()) for i in ids]
    c.close()
    return rows


def test_status_priority_and_sources(app):
    t = {k: _add_track(lrc=l) for k, l in {
        "stored_lrc": None, "stored_plain": None, "user_lrc": REAL, "auto_synced": None, "auto_plain": None,
        "nova_synced": "[by:NOVA Music Server]\n[00:01.50] a\n[00:04.25] b", "fake": FAKE,
        "instr": None, "notfound": None, "none": None, "plain_lrc": "just words\nno stamps"}.items()}
    _stored(t["stored_lrc"], "lrc"); _stored(t["stored_plain"], "plain")
    _auto(t["auto_synced"], synced="[00:01.00] x"); _auto(t["auto_plain"], plain="x")
    _auto(t["instr"], status="instrumental"); _auto(t["notfound"], status="not_found")
    st = lst.compute(_tracks(list(t.values())))
    got = {k: st[v] for k, v in t.items()}
    assert got == {
        "stored_lrc": ("synced", "stored"), "stored_plain": ("plain", "stored"),
        "user_lrc": ("synced", "lrcFile"), "auto_synced": ("synced", "auto"), "auto_plain": ("plain", "auto"),
        "nova_synced": ("synced", "novaLrc"), "fake": ("plain", "novaLrc"),
        "instr": ("instrumental", "auto"), "notfound": ("none", None), "none": ("none", None),
        "plain_lrc": ("plain", "novaLrc"),
    }


def test_fake_lrc_does_not_beat_auto_and_prefer_auto(app):
    a = _add_track(lrc=FAKE); b = _add_track(lrc=REAL)
    _auto(a, synced="[00:01.00] x"); _auto(b, synced="[00:01.00] auto")
    st = lst.compute(_tracks([a, b]))
    assert st[a] == ("synced", "auto") and st[b] == ("synced", "lrcFile")
    from nocturne_api.db import connect
    with connect() as c:
        c.execute("INSERT INTO v1_lyrics_prefs (track_id,prefer_auto,reason,decided_at) VALUES (?,1,'t','x')", (b,))
    assert lst.compute(_tracks([b]))[b] == ("synced", "auto")


def test_lrc_cache_only_rereads_changed_files(app, monkeypatch):
    tid = _add_track(lrc=REAL)
    rows = _tracks([tid])
    calls = []
    orig = lst.lyrics_auto.read_lrc
    monkeypatch.setattr(lst.lyrics_auto, "read_lrc", lambda fp: (calls.append(fp), orig(fp))[1])
    lst.compute(rows); lst.compute(rows); lst.compute(rows)
    assert len(calls) == 1
    p = Path(rows[0]["file_path"]).with_suffix(".lrc")
    p.write_text(FAKE)
    os.utime(p, (p.stat().st_atime, p.stat().st_mtime + 5))
    assert lst.compute(rows)[tid] == ("plain", "novaLrc") and len(calls) == 2


async def test_endpoints_coverage_and_filters(client, admin_token, user_token):
    ids = {"s": _add_track(lrc=REAL), "p": _add_track(), "n": _add_track(), "i": _add_track()}
    _auto(ids["p"], plain="words"); _auto(ids["i"], status="instrumental")
    r = await client.get("/admin/lyrics/coverage", headers=H(user_token))
    assert r.status_code == 403
    cov = (await client.get("/admin/lyrics/coverage", headers=H(admin_token))).json()
    assert cov["synced"] >= 1 and cov["plain"] >= 1 and cov["none"] >= 1 and cov["instrumental"] >= 1
    assert cov["total"] == cov["synced"] + cov["plain"] + cov["none"] + cov["instrumental"]
    assert cov["withLyrics"] == cov["synced"] + cov["plain"]
    assert set(cov["bySource"]) == {"stored", "lrcFile", "auto", "novaLrc"}

    async def ids_for(flt):
        out = []
        for off in range(0, 2000, 200):
            r = (await client.get(f"/admin/tracks?lyrics={flt}&limit=200&offset={off}", headers=H(admin_token))).json()
            out += r["items"]
            if off + 200 >= r["total"]:
                break
        return out
    missing = {t["id"] for t in await ids_for("missing")}
    assert ids["n"] in missing and not ({ids["s"], ids["p"], ids["i"]} & missing)
    present = {t["id"] for t in await ids_for("present")}
    assert {ids["s"], ids["p"]} <= present and not ({ids["n"], ids["i"]} & present)
    unsynced = {t["id"] for t in await ids_for("unsynced")}
    assert ids["p"] in unsynced and ids["s"] not in unsynced
    row = next(t for t in await ids_for("present") if t["id"] == ids["s"])
    assert (row["lyricsStatus"], row["lyricsSource"]) == ("synced", "lrcFile")
    assert (await client.get("/admin/tracks?lyrics=bogus", headers=H(admin_token))).status_code == 400
