"""
Search by lyric phrase: an FTS5 index (nocturne.db, `v1_lyrics_fts`, tokenizer
`unicode61 remove_diacritics 2`: accent-insensitive) over the lyrics text the player
would serve for every track: stored lyrics (admin / user / tap-sync), a real `.lrc`
next to the audio, automatic lyrics (LRCLIB / Genius / LyricsMania) and NOVA-made `.lrc`
text. Timestamps are not indexed; `lineStart` is found afterwards in the synced text.

Kept in sync by `reindex(track_id)` (called on save / delete / revert and when an
automatic lookup stores lyrics); `backfill()` indexes whatever is missing (run in a
background thread at startup; it is incremental, so it is also the "backfilled once").
"""
from __future__ import annotations

import hashlib
import logging
import math
import re
from datetime import datetime, timezone
from typing import Optional

import database as nova_db

from . import lifecycle, lyrics_auto, lyrics_search
from .db import connect

logger = logging.getLogger(__name__)

MIN_QUERY_CHARS = 3
_TAG_RE = re.compile(r"<[^>]+>")


def _strip_ttml(ttml: str) -> str:
    lines = [re.sub(r"\s+", " ", _TAG_RE.sub("", m)).strip()
             for m in re.findall(r"<p\b[^>]*>(.*?)</p>", ttml, flags=re.S)]
    return "\n".join(l for l in lines if l)


def lyrics_sources(conn, track_id: str, file_path: Optional[str]) -> tuple[Optional[str], Optional[str]]:
    """(plain text, synced LRC text | None) of what the player would serve, in
    lyrics_status / media._lyrics_payload priority order."""
    st = conn.execute("SELECT format, content FROM v1_lyrics WHERE track_id=?", (track_id,)).fetchone()
    if st:
        if st["format"] == "lrc":
            return lyrics_auto.lrc_plain_text(st["content"]), st["content"]
        if st["format"] == "ttml":
            return _strip_ttml(st["content"]) or None, None
        return st["content"], None
    lrc = lyrics_auto.read_lrc(file_path)
    if lrc and lrc[0] == lyrics_auto.LRC_USER:
        return lyrics_auto.lrc_plain_text(lrc[1]), lrc[1]
    a = conn.execute("SELECT status, synced, plain FROM v1_lyrics_auto WHERE track_id=?", (track_id,)).fetchone()
    if a and a["status"] == lyrics_auto.STATUS_FOUND and (a["synced"] or a["plain"]):
        if a["synced"]:
            return lyrics_auto.lrc_plain_text(a["synced"]), a["synced"]
        return a["plain"], None
    if lrc:
        if lrc[0] == lyrics_auto.LRC_NOVA_SYNCED:
            return lyrics_auto.lrc_plain_text(lrc[1]), lrc[1]
        return lyrics_auto.lrc_plain_text(lrc[1]), None
    return None, None


def _write(conn, track_id: str, text: Optional[str]) -> None:
    sig = hashlib.sha1((text or "").encode()).hexdigest()
    conn.execute("DELETE FROM v1_lyrics_fts WHERE track_id=?", (track_id,))
    if text and text.strip():
        conn.execute("INSERT INTO v1_lyrics_fts(track_id, text) VALUES (?,?)", (track_id, text))
    conn.execute("INSERT OR REPLACE INTO v1_lyrics_fts_meta(track_id, sig, indexed_at) VALUES (?,?,?)",
                 (track_id, sig, datetime.now(timezone.utc).isoformat()))


def reindex(track_id: str) -> None:
    row = nova_db.get_track(track_id)
    conn = connect()
    try:
        text = None
        if row:
            text, _ = lyrics_sources(conn, track_id, row.get("file_path"))
        _write(conn, track_id, text)
        conn.commit()
    finally:
        conn.close()


def backfill(limit: int = 0) -> int:
    """Index every library track that has no index entry yet. Returns how many were done."""
    rows = nova_db.get_all_tracks()
    conn = connect()
    done = 0
    try:
        have = {r[0] for r in conn.execute("SELECT track_id FROM v1_lyrics_fts_meta")}
        for t in rows:
            if lifecycle.stop_event.is_set():
                break
            if t["id"] in have:
                continue
            text, _ = lyrics_sources(conn, t["id"], t.get("file_path"))
            _write(conn, t["id"], text)
            done += 1
            if done % 200 == 0:
                conn.commit()
            if limit and done >= limit:
                break
        conn.commit()
    finally:
        conn.close()
    return done


def query_tokens(q: str) -> list[str]:
    return re.findall(r"\w+", lyrics_search.fold(q))[:12]


def line_start(synced: Optional[str], toks: list[str]) -> Optional[float]:
    """Start (seconds) of the synced line that best contains the query tokens."""
    if not synced or not toks:
        return None
    need = max(1, math.ceil(0.6 * len(toks)))
    best: tuple[int, float] | None = None
    for secs, text in lyrics_search.parse_lrc(synced):
        have = set(re.findall(r"\w+", lyrics_search.fold(text)))
        n = sum(1 for t in toks if t in have)
        if n >= need and (best is None or n > best[0]):
            best = (n, secs)
    return round(best[1], 2) if best else None


def search(q: str, limit: int = 20, hidden: frozenset[str] = frozenset()) -> list[dict]:
    """[{track_id, snippet, lineStart}] best matches first: the exact phrase, then all words. `hidden` songs are left out."""
    toks = query_tokens(q)
    if len(q.strip()) < MIN_QUERY_CHARS or not toks:
        return []
    limit = max(1, min(int(limit), 50))
    exprs = ['"' + " ".join(toks) + '" *']
    if len(toks) > 1:
        exprs.append(" AND ".join(f'"{t}"' for t in toks[:-1]) + f' AND "{toks[-1]}" *')
    conn = connect()
    out: list[dict] = []
    seen: set[str] = set()
    try:
        for expr in exprs:
            try:
                rows = conn.execute(
                    "SELECT track_id, snippet(v1_lyrics_fts, 1, '«', '»', '…', 14) AS snip "
                    "FROM v1_lyrics_fts WHERE v1_lyrics_fts MATCH ? ORDER BY rank LIMIT ?",
                    (expr, limit * 2 + len(hidden))).fetchall()
            except Exception as exc:
                logger.warning("lyrics_fts: bad query: %s", type(exc).__name__)
                continue
            for r in rows:
                if r["track_id"] in seen or r["track_id"] in hidden:
                    continue
                row = nova_db.get_track(r["track_id"])
                if not row:
                    continue
                seen.add(r["track_id"])
                _, synced = lyrics_sources(conn, r["track_id"], row.get("file_path"))
                out.append({"track": row, "snippet": " ".join(r["snip"].split()),
                            "lineStart": line_start(synced, toks)})
                if len(out) >= limit:
                    return out
    finally:
        conn.close()
    return out
