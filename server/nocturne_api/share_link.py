"""
GET /v1/tracks/{id}/share-link: a public, universal link for sharing a song (never audio or server links).

1. Spotify id: from v1_spotify_track_map (imports) or, failing that, a Spotify search by title + artist
   (+ duration within DURATION_TOLERANCE_S) with the server's client credentials.
2. Optionally the public Odesli (song.link) API turns the Spotify URL into a universal page plus per-platform
   links. It is optional: a timeout / error / rate-limit keeps the plain Spotify link.
3. Nothing found -> {"found": false}; the app then shares just "Title - Artist".

Results are cached in nocturne.db (v1_share_links). Misses and Odesli failures are cached briefly so the
upstream APIs are not hammered. Tests replace `spotify._transport` with an httpx.MockTransport.
"""
from __future__ import annotations

import json
import logging
import re
import time
import unicodedata
from collections import deque
from datetime import datetime, timezone
from typing import Any, Optional
from urllib.parse import urlsplit

import httpx
from fastapi import APIRouter, Depends, HTTPException

from . import config, spotify
from .auth import require_user
from .db import connect

import database as nova_db

logger = logging.getLogger("nocturne.share")
router = APIRouter(tags=["share"])

ODESLI_URL = "https://api.song.link/v1-alpha.1/links"
ODESLI_TIMEOUT = 4.0
ODESLI_COUNTRY = "ES"
ODESLI_MAX_PER_MIN = 8            # polite: well below the keyless 10/min limit
DURATION_TOLERANCE_S = 3
TTL_FOUND = 30 * 86400
TTL_MISS = 86400
TTL_ODESLI_RETRY = 600            # Spotify id known, Odesli failed: retry the universal link later
PLATFORMS = ("spotify", "appleMusic", "youtubeMusic", "youtube", "deezer", "tidal", "amazonMusic")
_SPOTIFY_ID = re.compile(r"^[A-Za-z0-9]{22}$")

_odesli_calls: deque[float] = deque()
_cc_token: dict[str, Any] = {"value": None, "exp": 0.0}


def _now_ts() -> float:
    return time.time()


def _iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def _norm(s: str) -> str:
    s = unicodedata.normalize("NFKD", s or "").lower()
    s = "".join(c for c in s if not unicodedata.combining(c))
    s = re.sub(r"\(.*?\)|\[.*?\]", " ", s)               # (feat. x), [Remastered]
    s = re.sub(r"\b(feat|ft|featuring|with)\b.*$", " ", s)
    return re.sub(r"[^a-z0-9]+", " ", s).strip()


def _spotify_url(sid: str) -> str:
    return f"https://open.spotify.com/track/{sid}"


def _https(url: Any) -> Optional[str]:
    if isinstance(url, str) and url.startswith("https://") and urlsplit(url).hostname:
        return url[:500]
    return None


# --- cache ---------------------------------------------------------------

def _cache_get(track_id: str) -> Optional[dict]:
    with connect() as conn:
        row = conn.execute("SELECT * FROM v1_share_links WHERE track_id=?", (track_id,)).fetchone()
    return dict(row) if row else None


def _cache_put(track_id: str, spotify_id: Optional[str], payload: Optional[dict], odesli_ok: bool) -> None:
    with connect() as conn:
        conn.execute(
            "INSERT OR REPLACE INTO v1_share_links(track_id, spotify_id, payload, odesli_ok, checked_at, updated_at)"
            " VALUES (?,?,?,?,?,?)",
            (track_id, spotify_id, json.dumps(payload) if payload else None, 1 if odesli_ok else 0, _now_ts(), _iso()),
        )
        conn.commit()


def _fresh(row: dict) -> bool:
    age = _now_ts() - float(row["checked_at"])
    if not row["spotify_id"]:
        return age < TTL_MISS
    if row["odesli_ok"]:
        return age < TTL_FOUND
    return age < TTL_ODESLI_RETRY


# --- Spotify -------------------------------------------------------------

def mapped_spotify_id(track_id: str) -> Optional[str]:
    with connect() as conn:
        row = conn.execute(
            "SELECT spotify_track_id FROM v1_spotify_track_map WHERE track_id=? ORDER BY created_at LIMIT 1", (track_id,)
        ).fetchone()
    sid = row[0] if row else None
    return sid if isinstance(sid, str) and _SPOTIFY_ID.match(sid) else None


async def _cc_access_token() -> str:
    if _cc_token["value"] and _cc_token["exp"] > _now_ts() + 30:
        return _cc_token["value"]
    tok = await spotify._token_request({"grant_type": "client_credentials"})
    _cc_token["value"] = tok["access_token"]
    _cc_token["exp"] = _now_ts() + float(tok.get("expires_in") or 3600)
    return _cc_token["value"]


def pick_match(items: list[dict], title: str, artist: str, duration: Optional[float]) -> Optional[str]:
    """Best Spotify search hit: same normalised title, a shared artist, duration within tolerance."""
    want_t = _norm(title)
    want_a = {_norm(a) for a in re.split(r",|;|&| feat\.? | ft\.? | x ", artist or "") if _norm(a)}
    best: Optional[tuple[int, str]] = None
    for it in items or []:
        sid = it.get("id")
        if not isinstance(sid, str) or not _SPOTIFY_ID.match(sid):
            continue
        if _norm(it.get("name", "")) != want_t:
            continue
        names = {_norm(a.get("name", "")) for a in it.get("artists") or []}
        if want_a and not (want_a & names):
            continue
        score = 0
        if duration:
            diff = abs((it.get("duration_ms") or 0) / 1000 - float(duration))
            if diff > DURATION_TOLERANCE_S:
                continue
            score -= int(diff)
        if best is None or score > best[0]:
            best = (score, sid)
    return best[1] if best else None


async def search_spotify(title: str, artist: str, duration: Optional[float]) -> Optional[str]:
    if not spotify.configured() or not title:
        return None
    first_artist = re.split(r",|;|&", artist or "")[0].strip()
    q = f'track:"{title}" artist:"{first_artist}"' if first_artist else f'track:"{title}"'
    try:
        token = await _cc_access_token()
        data = await spotify.api_get(token, "/search", {"q": q, "type": "track", "limit": 10}, retries=1)
    except spotify.SpotifyError as e:
        logger.info("share-link: Spotify search failed (%s)", e.status)
        return None
    return pick_match((data.get("tracks") or {}).get("items") or [], title, artist, duration)


# --- Odesli --------------------------------------------------------------

def _odesli_allowed() -> bool:
    now = time.monotonic()
    while _odesli_calls and now - _odesli_calls[0] > 60:
        _odesli_calls.popleft()
    if len(_odesli_calls) >= ODESLI_MAX_PER_MIN:
        return False
    _odesli_calls.append(now)
    return True


async def odesli_links(spotify_url: str) -> Optional[dict]:
    """{"pageUrl": str|None, "links": {platform: url}} or None on any failure."""
    if not _odesli_allowed():
        return None
    try:
        async with httpx.AsyncClient(transport=spotify._transport, timeout=ODESLI_TIMEOUT,
                                     headers={"User-Agent": "Nocturne/1.0 (self-hosted music server)"}) as c:
            resp = await c.get(ODESLI_URL, params={"url": spotify_url, "userCountry": ODESLI_COUNTRY})
        if resp.status_code != 200:
            return None
        d = resp.json()
    except (httpx.HTTPError, ValueError):
        return None
    by = d.get("linksByPlatform") if isinstance(d, dict) else None
    links: dict[str, str] = {}
    for p in PLATFORMS:
        u = _https(((by or {}).get(p) or {}).get("url"))
        if u:
            links[p] = u
    page = _https(d.get("pageUrl")) if isinstance(d, dict) else None
    if not page and not links:
        return None
    return {"pageUrl": page, "links": links}


# --- resolution ----------------------------------------------------------

def _wire(spotify_id: Optional[str], odesli: Optional[dict]) -> dict:
    if not spotify_id:
        return {"found": False}
    surl = _spotify_url(spotify_id)
    links = {"spotify": surl, **((odesli or {}).get("links") or {})}
    links["spotify"] = surl
    page = (odesli or {}).get("pageUrl")
    return {"found": True, "url": page or surl, "pageUrl": page, "spotifyUrl": surl, "links": links}


async def resolve(track: dict) -> dict:
    tid = track["id"]
    row = _cache_get(tid)
    if row and _fresh(row):
        payload = json.loads(row["payload"]) if row["payload"] else None
        return _wire(row["spotify_id"], payload)
    sid = (row or {}).get("spotify_id") or mapped_spotify_id(tid)
    if not sid:
        sid = await search_spotify(track.get("title") or "", track.get("artist") or "", track.get("duration"))
    if not sid:
        _cache_put(tid, None, None, False)
        return _wire(None, None)
    odesli = await odesli_links(_spotify_url(sid))
    _cache_put(tid, sid, odesli, odesli is not None)
    return _wire(sid, odesli)


@router.get("/tracks/{track_id}/share-link")
async def share_link(track_id: str, account: dict = Depends(require_user)):
    track = nova_db.get_track(track_id)
    if not track:
        raise HTTPException(status_code=404, detail={"message": "Track not found.", "code": "not_found"})
    return await resolve(track)
