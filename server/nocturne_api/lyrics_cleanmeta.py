"""
Clean metadata for LYRICS LOOKUPS (Spotify), for tracks that are NOT mapped to Spotify.

Tracks imported from YouTube often have messy titles ("Artist - Song (Official Video)
[HD]") that make LRCLIB / Genius / LyricsMania miss. For tracks that are not in
v1_spotify_track_map this module finds the best Spotify match with the server's
client credentials and stores the clean values in `v1_lyrics_lookup_meta` (migration 18).
library.db metadata is NEVER modified; the clean values are only used to look lyrics up
(lyrics_auto.lookup, lyrics_auto._fallback, GET /v1/tracks/{id}/lyrics/search).

Matching: the query is cleaned with lyrics_search.clean_query and every Spotify
candidate is scored with the token coverage of lyrics_search:
  * the candidate title's tokens must be (almost) all present in the messy text,
  * one of its artists must be present,
  * the duration must be within +-3 s when both are known.
A track with no acceptable match gets a row with spotify_id NULL (not asked again for
RECHECK_DAYS days; get_meta() ignores it).

Batch CLI (dry-run by default; Spotify is read-only, ~5 requests / second):
    runuser -u musicserver -- venv/bin/python -m nocturne_api.lyrics_cleanmeta [--apply] [--limit N]
With --apply the matches are stored and the lyrics of the tracks that still have none are
looked up again (disable with --no-lookup).
"""
from __future__ import annotations

import argparse
import asyncio
import json
import logging
import re
import sqlite3
import sys
import threading
import time
from datetime import datetime, timedelta, timezone
from typing import Any, Optional

from . import lyrics_search as ls

logger = logging.getLogger(__name__)

MAX_DURATION_DELTA_S = 3
MIN_TITLE_COVER = 0.9            # share of the Spotify title's tokens present in the messy text
MIN_CONFIDENCE = 0.75
RECHECK_DAYS = 30
SPOTIFY_MIN_INTERVAL_S = 0.2     # ~5 requests / second
SEARCH_LIMIT = 10

_VERSION_TAIL_RE = re.compile(r"\s+-\s+(?:\d{4}\s+)?(?:remaster(?:ed)?|single version|radio edit|"
                              r"album version|mono|stereo)\b.*$", re.I)

# ─────────────────────────────────────────────────────────────────────────────
# Storage
# ─────────────────────────────────────────────────────────────────────────────


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _db():
    from .db import connect
    return connect()


def get_meta(track_id: str) -> Optional[dict]:
    """The stored clean metadata of a track (None without a Spotify match)."""
    conn = _db()
    try:
        r = conn.execute("SELECT * FROM v1_lyrics_lookup_meta WHERE track_id=?", (track_id,)).fetchone()
    finally:
        conn.close()
    if not r or not r["spotify_id"] or not (r["clean_title"] or "").strip():
        return None
    return dict(r)


def _row(conn, track_id: str) -> Optional[sqlite3.Row]:
    return conn.execute("SELECT * FROM v1_lyrics_lookup_meta WHERE track_id=?", (track_id,)).fetchone()


def is_mapped(conn, track_id: str) -> bool:
    try:
        return conn.execute("SELECT 1 FROM v1_spotify_track_map WHERE track_id=? LIMIT 1",
                            (track_id,)).fetchone() is not None
    except sqlite3.OperationalError:
        return False


def store_meta(track_id: str, m: Optional[dict], confidence: float = 0.0, conn=None) -> None:
    own = conn is None
    conn = conn or _db()
    try:
        conn.execute(
            """INSERT OR REPLACE INTO v1_lyrics_lookup_meta
               (track_id, clean_title, clean_artist, clean_album, duration_ms, spotify_id, confidence, checked_at)
               VALUES (?,?,?,?,?,?,?,?)""",
            (track_id, m and m["clean_title"], m and m["clean_artist"], m and m.get("clean_album"),
             m and m.get("duration_ms"), m and m["spotify_id"], round(confidence, 3), _now_iso()))
        conn.commit()
    finally:
        if own:
            conn.close()


def _recent(row: Optional[sqlite3.Row]) -> bool:
    if not row:
        return False
    try:
        at = datetime.fromisoformat(row["checked_at"])
    except (TypeError, ValueError):
        return False
    if at.tzinfo is None:
        at = at.replace(tzinfo=timezone.utc)
    return datetime.now(timezone.utc) - at < timedelta(days=RECHECK_DAYS)


# ─────────────────────────────────────────────────────────────────────────────
# Spotify (client credentials, read only)
# ─────────────────────────────────────────────────────────────────────────────

_tok_lock = threading.Lock()
_token: dict[str, Any] = {"value": None, "exp": 0.0}
_slot_lock = threading.Lock()
_next_slot = [0.0]


def spotify_available() -> bool:
    from . import config
    return bool(config.SPOTIFY_CLIENT_ID and config.SPOTIFY_CLIENT_SECRET)


async def _spotify_get(path: str, params: dict) -> dict:
    from . import spotify
    with _tok_lock:
        tok = _token["value"] if _token["exp"] > time.time() + 60 else None
    if tok is None:
        data = await spotify._token_request({"grant_type": "client_credentials"})
        tok = data["access_token"]
        with _tok_lock:
            _token.update(value=tok, exp=time.time() + float(data.get("expires_in") or 3600))
    if SPOTIFY_MIN_INTERVAL_S > 0:
        with _slot_lock:
            now = time.monotonic()
            slot = max(now, _next_slot[0])
            _next_slot[0] = slot + SPOTIFY_MIN_INTERVAL_S
        if slot > now:
            await asyncio.sleep(slot - now)
    return await spotify.api_get(tok, path, params)


def clean_spotify_title(name: str) -> str:
    return _VERSION_TAIL_RE.sub("", name or "").strip() or (name or "").strip()


def score(track: dict, cand: dict) -> tuple[float, dict]:
    """(confidence, details) of a Spotify track object against a library track row."""
    title, artist = str(track.get("title") or ""), str(track.get("artist") or "")
    messy = ls.clean_query(f"{artist} - {title}") if artist else ls.clean_query(title)
    name = clean_spotify_title(str(cand.get("name") or ""))
    artists = [str(a.get("name") or "") for a in cand.get("artists") or [] if isinstance(a, dict)]
    mt = set(ls.tokens(messy))
    nt = list(dict.fromkeys(ls.tokens(name)))
    if not nt or not artists:
        return 0.0, {}
    title_cover = sum(1 for t in nt if t in mt) / len(nt)
    art_cover = max((sum(1 for t in set(ls.tokens(a)) if t in mt) / max(1, len(set(ls.tokens(a))))
                     for a in artists), default=0.0)
    q_cover = ls.coverage(messy, f"{' '.join(artists)} {name}")[0]
    dur_s = track.get("duration")
    c_ms = cand.get("duration_ms")
    delta = abs(float(dur_s) - c_ms / 1000.0) if dur_s and c_ms else None
    info = {"title_cover": round(title_cover, 2), "artist_cover": round(art_cover, 2),
            "query_cover": round(q_cover, 2), "duration_delta": None if delta is None else round(delta, 1)}
    if title_cover < MIN_TITLE_COVER or art_cover < 0.5:
        return 0.0, info
    if delta is not None and delta > MAX_DURATION_DELTA_S:
        return 0.0, info
    if delta is None and (title_cover < 1.0 or q_cover < 0.7):
        return 0.0, info
    dur_part = 1.0 if delta is not None else 0.5
    return round(0.4 * title_cover + 0.25 * art_cover + 0.15 * q_cover + 0.2 * dur_part, 3), info


def pick(track: dict, cands: list[dict]) -> tuple[Optional[dict], float, dict]:
    best, best_s, best_i = None, 0.0, {}
    for c in cands:
        if not isinstance(c, dict):
            continue
        s, info = score(track, c)
        if s > best_s or (s == best_s and s > 0 and (c.get("popularity") or 0) > ((best or {}).get("popularity") or 0)):
            best, best_s, best_i = c, s, info
    if best is None or best_s < MIN_CONFIDENCE:
        return None, best_s, best_i
    return best, best_s, best_i


def to_meta(c: dict) -> dict:
    return {"clean_title": clean_spotify_title(str(c.get("name") or "")),
            "clean_artist": ", ".join(str(a.get("name")) for a in c.get("artists") or [] if a.get("name")),
            "clean_album": str((c.get("album") or {}).get("name") or "") or None,
            "duration_ms": c.get("duration_ms"), "spotify_id": c.get("id")}


async def resolve_track(track: dict) -> tuple[Optional[dict], float, dict]:
    """(meta | None, confidence, details). Raises spotify.SpotifyError on API trouble."""
    title, artist = str(track.get("title") or "").strip(), str(track.get("artist") or "").strip()
    if not title:
        return None, 0.0, {}
    q = ls.clean_query(f"{artist} {title}" if artist else title)
    queries = [q]
    m = re.match(r"^.+?\s+[-–—]\s+(.+)$", ls.clean_query(title))
    if m:
        queries.append(f"{artist} {m.group(1)}".strip())      # "Artist - Song" inside the title
    best: tuple[Optional[dict], float, dict] = (None, 0.0, {})
    for qq in queries:
        data = await _spotify_get("/search", {"q": qq, "type": "track", "limit": SEARCH_LIMIT})
        cand, s, info = pick(track, (data.get("tracks") or {}).get("items") or [])
        if cand:
            return to_meta(cand), s, info
        if s > best[1]:
            best = (None, s, info)
    return best


def ensure_meta(track: dict) -> Optional[dict]:
    """Sync (worker thread, no event loop). Find + store the clean metadata of an unmapped
    track that has none yet (or whose check is older than RECHECK_DAYS). Returns it or None.
    Never raises for API trouble (nothing is stored then)."""
    tid = str(track.get("id") or "")
    if not tid or not spotify_available():
        return None
    conn = _db()
    try:
        row = _row(conn, tid)
        if _recent(row):
            return get_meta(tid)
        if is_mapped(conn, tid):
            return None
    finally:
        conn.close()
    try:
        meta, conf, _ = asyncio.run(resolve_track(track))
    except Exception as exc:
        logger.warning("lyrics_cleanmeta: Spotify lookup failed for %s: %s", tid, type(exc).__name__)
        return None
    store_meta(tid, meta, conf)
    return get_meta(tid)


# ─────────────────────────────────────────────────────────────────────────────
# Batch CLI
# ─────────────────────────────────────────────────────────────────────────────

def run(apply: bool, limit: int = 0, lookup: bool = True, only_missing: bool = True) -> dict:
    import database as nova_db
    from . import lyrics_auto, lyrics_status
    rows = nova_db.get_all_tracks()
    st = lyrics_status.compute(rows)
    todo = [r for r in rows if (st[r["id"]][0] == lyrics_status.NONE or not only_missing)]
    conn = _db()
    try:
        mapped = {r[0] for r in conn.execute("SELECT track_id FROM v1_spotify_track_map")}
    finally:
        conn.close()
    if limit:
        todo = todo[:limit]
    rep: dict[str, Any] = {"mode": "apply" if apply else "dry-run", "tracks_without_lyrics": len(todo),
                           "mapped_to_spotify": 0, "matched": 0, "no_match": 0, "spotify_errors": 0,
                           "examples": [], "lyrics_found_after": 0, "lyrics_lookups": 0,
                           "found_via_new_meta": 0, "retry_later": 0}
    new_meta: set[str] = set()
    for t in todo:
        tid = t["id"]
        if tid in mapped:
            rep["mapped_to_spotify"] += 1
            continue
        try:
            meta, conf, info = asyncio.run(resolve_track(t))
        except Exception as exc:
            rep["spotify_errors"] += 1
            logger.warning("Spotify lookup failed for %s: %s", tid, type(exc).__name__)
            continue
        if meta:
            rep["matched"] += 1
            new_meta.add(tid)
            if len(rep["examples"]) < 25:
                rep["examples"].append({"track_id": tid, "from": f"{t.get('artist')} | {t.get('title')}",
                                        "to": f"{meta['clean_artist']} | {meta['clean_title']}",
                                        "confidence": conf, **info})
        else:
            rep["no_match"] += 1
        if apply:
            store_meta(tid, meta, conf)
    if apply and lookup:
        for t in todo:                       # retry every track that still has no lyrics
            res = lyrics_auto.lookup(t)
            rep["lyrics_lookups"] += 1
            if res.storable:
                lyrics_auto.store(t["id"], res)
            if res.status == lyrics_auto.STATUS_FOUND:
                rep["lyrics_found_after"] += 1
                rep["found_via_new_meta"] += t["id"] in new_meta
            elif res.status == lyrics_auto.STATUS_RETRY_LATER:
                rep["retry_later"] += 1
    return rep


def main(argv: Optional[list[str]] = None) -> int:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--apply", action="store_true", help="store the matches (and look the lyrics up again)")
    ap.add_argument("--limit", type=int, default=0, help="process at most N tracks")
    ap.add_argument("--no-lookup", action="store_true", help="with --apply: only store the metadata")
    ap.add_argument("--all", action="store_true", help="every unmapped track, not just those without lyrics")
    ap.add_argument("--env-file")
    ap.add_argument("--report", help="write the JSON report here")
    args = ap.parse_args(argv)
    from . import spotify_catalog as sc
    sc.bootstrap_env(args.env_file)
    logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(message)s")
    logging.getLogger("httpx").setLevel(logging.WARNING)
    if not spotify_available():
        print("Spotify client credentials are not configured.", file=sys.stderr)
        return 2
    from .db import migrate
    migrate()
    rep = run(args.apply, args.limit, lookup=not args.no_lookup, only_missing=not args.all)
    out = json.dumps(rep, ensure_ascii=False, indent=1)
    if args.report:
        open(args.report, "w").write(out)
    print(out)
    return 0


if __name__ == "__main__":
    sys.exit(main())
