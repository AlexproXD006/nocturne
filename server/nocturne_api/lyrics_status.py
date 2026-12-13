"""
Which tracks have lyrics, from ANY source the player would serve (admin "Lyrics" tab).

Mirrors the priority of `media._lyrics_payload`:
  1. stored lyrics (`v1_lyrics`: admin / user-saved; TTML and LRC count as synced)
  2. a real user `.lrc` next to the audio (unless `prefer_auto` and LRCLIB synced exist)
  3. `v1_lyrics_auto` with status found (synced, else plain)
  4. NOVA-made `.lrc`: real timestamps = synced, fake 10-s grid / no stamps = plain
  5. `v1_lyrics_auto` instrumental
  6. none

The `.lrc` classification is cached in `v1_lrc_cache` and refreshed only when the file's
mtime / size change (one stat per track per request, a read only for new / changed files).
"""
from __future__ import annotations

import os
from pathlib import Path
from typing import Iterable, Optional

from . import lyrics_auto
from .db import connect

SYNCED, PLAIN, INSTRUMENTAL, NONE = "synced", "plain", "instrumental", "none"
SRC_STORED, SRC_LRC, SRC_AUTO, SRC_NOVA = "stored", "lrcFile", "auto", "novaLrc"


def _lrc_signature(file_path: Optional[str]) -> tuple[Optional[str], Optional[float], Optional[int]]:
    if not file_path:
        return None, None, None
    try:
        p = Path(file_path).with_suffix(".lrc")
        st = p.stat()
        return str(p), st.st_mtime, st.st_size
    except (OSError, ValueError):
        return None, None, None


def refresh_lrc_cache(conn, tracks: Iterable[dict]) -> dict[str, dict]:
    """Returns {track_id: {kind, has_plain}} (kind 'none' without a .lrc), re-reading only
    files that are new or whose mtime / size changed."""
    cached = {r["track_id"]: r for r in conn.execute("SELECT * FROM v1_lrc_cache").fetchall()}
    out: dict[str, dict] = {}
    changed = False
    for t in tracks:
        tid = t["id"]
        path, mtime, size = _lrc_signature(t.get("file_path"))
        c = cached.get(tid)
        if c and c["path"] == path and c["mtime"] == mtime and c["size"] == size:
            out[tid] = {"kind": c["kind"], "has_plain": bool(c["has_plain"])}
            continue
        kind, has_plain = "none", 0
        if path:
            r = lyrics_auto.read_lrc(t.get("file_path"))
            if r:
                kind, has_plain = r[0], int(bool(lyrics_auto.lrc_plain_text(r[1])))
        conn.execute("INSERT OR REPLACE INTO v1_lrc_cache(track_id,path,mtime,size,kind,has_plain) VALUES (?,?,?,?,?,?)",
                     (tid, path, mtime, size, kind, has_plain))
        out[tid] = {"kind": kind, "has_plain": bool(has_plain)}
        changed = True
    if changed:
        conn.commit()
    return out


def compute(tracks: list[dict]) -> dict[str, tuple[str, Optional[str]]]:
    """{track_id: (status, source)} with status in synced / plain / instrumental / none."""
    conn = connect()
    try:
        stored = {r["track_id"]: r["format"] for r in conn.execute("SELECT track_id, format FROM v1_lyrics")}
        auto = {r["track_id"]: r for r in conn.execute("SELECT track_id, status, synced, plain FROM v1_lyrics_auto")}
        prefer = {r["track_id"] for r in conn.execute("SELECT track_id FROM v1_lyrics_prefs WHERE prefer_auto=1")}
        lrc = refresh_lrc_cache(conn, tracks)
    finally:
        conn.close()
    out: dict[str, tuple[str, Optional[str]]] = {}
    for t in tracks:
        tid = t["id"]
        a = auto.get(tid)
        a_found = a is not None and a["status"] == lyrics_auto.STATUS_FOUND and bool(a["synced"] or a["plain"])
        l = lrc.get(tid) or {"kind": "none", "has_plain": False}
        if tid in stored:
            out[tid] = (PLAIN if stored[tid] == "plain" else SYNCED, SRC_STORED)
        elif l["kind"] == lyrics_auto.LRC_USER and tid in prefer and a_found and a["synced"]:
            out[tid] = (SYNCED, SRC_AUTO)
        elif l["kind"] == lyrics_auto.LRC_USER:
            out[tid] = (SYNCED, SRC_LRC)
        elif a_found:
            out[tid] = (SYNCED if a["synced"] else PLAIN, SRC_AUTO)
        elif l["kind"] == lyrics_auto.LRC_NOVA_SYNCED:
            out[tid] = (SYNCED, SRC_NOVA)
        elif l["kind"] == lyrics_auto.LRC_FAKE and l["has_plain"]:
            out[tid] = (PLAIN, SRC_NOVA)
        elif a is not None and a["status"] == lyrics_auto.STATUS_INSTRUMENTAL:
            out[tid] = (INSTRUMENTAL, SRC_AUTO)
        else:
            out[tid] = (NONE, None)
    return out


def coverage(tracks: list[dict], statuses: Optional[dict] = None) -> dict:
    st = statuses if statuses is not None else compute(tracks)
    res = {"total": len(tracks), SYNCED: 0, PLAIN: 0, INSTRUMENTAL: 0, NONE: 0,
           "bySource": {SRC_STORED: 0, SRC_LRC: 0, SRC_AUTO: 0, SRC_NOVA: 0}}
    for t in tracks:
        status, src = st.get(t["id"], (NONE, None))
        res[status] += 1
        if src and status in (SYNCED, PLAIN):
            res["bySource"][src] += 1
    res["withLyrics"] = res[SYNCED] + res[PLAIN]
    return res


def matches(status: str, flt: str) -> bool:
    if flt == "missing":
        return status == NONE
    if flt == "present":
        return status in (SYNCED, PLAIN)
    if flt == "unsynced":
        return status == PLAIN
    if flt == "instrumental":
        return status == INSTRUMENTAL
    return True
