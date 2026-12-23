"""
Artist photos, cached in v1_artist_images.

  1. Spotify, through a song of the library whose Spotify track is known: that names the exact artist, not a
     namesake. Then a search by name, accepting only the same name.
  2. Deezer's public API (no key), also only for the same name. The only source on servers without Spotify keys.

A wrong photo is worse than none: nothing is taken from a result with another name. Photos are looked up again
after POSITIVE_TTL_S, misses after NEGATIVE_TTL_S, failures after ERROR_TTL_S (the photo known until then stays).
Both image CDNs send `Access-Control-Allow-Origin: *`, so URLs are served as-is (canvas export works).

`python -m nocturne_api.artist_images` looks up every artist of the library ahead of time.
"""
from __future__ import annotations

import asyncio
import json
import logging
import re
import time
import unicodedata
from datetime import datetime, timezone
from typing import Optional

import httpx

from .catalog import VARIOUS_ARTISTS
from .db import connect
from .ids import artist_id, _normalise

log = logging.getLogger("nocturne.artist_images")

SEARCH_URL = "https://api.deezer.com/search/artist"
TIMEOUT_S = 4.0
POSITIVE_TTL_S = 90 * 24 * 3600
NEGATIVE_TTL_S = 7 * 24 * 3600
ERROR_TTL_S = 3600
MIN_INTERVAL_S = 0.25          # Deezer allows ~50 req / 5 s; stay well below
_CONCURRENCY = 3

# Tests inject an httpx.MockTransport here.
_TRANSPORT: Optional[httpx.AsyncBaseTransport] = None

_last_call = 0.0
_sem: Optional[asyncio.Semaphore] = None
_sem_loop = None


def _semaphore() -> asyncio.Semaphore:
    global _sem, _sem_loop
    loop = asyncio.get_running_loop()
    if _sem is None or _sem_loop is not loop:
        _sem, _sem_loop = asyncio.Semaphore(_CONCURRENCY), loop
    return _sem


def _cached(aid: str) -> Optional[dict]:
    with connect() as conn:
        row = conn.execute("SELECT * FROM v1_artist_images WHERE artist_id=?", (aid,)).fetchone()
    return dict(row) if row else None


def _store(aid: str, name: str, url: Optional[str], source: str) -> None:
    with connect() as conn:
        conn.execute(
            "INSERT OR REPLACE INTO v1_artist_images(artist_id,name,url,found,fetched_at,source) VALUES (?,?,?,?,?,?)",
            (aid, name, url, 1 if url else 0, datetime.now(timezone.utc).isoformat(), source),
        )


def _fresh(row: dict) -> bool:
    if not row.get("source"):
        return False                # stored before sources were recorded: may be a namesake
    try:
        age = time.time() - datetime.fromisoformat(row["fetched_at"]).timestamp()
    except ValueError:
        return False
    if row["source"] == "error":
        return age < ERROR_TTL_S
    return age < (POSITIVE_TTL_S if row["found"] else NEGATIVE_TTL_S)


def _fold(name: str) -> str:
    """Case, accents and spacing do not tell two artists apart."""
    s = unicodedata.normalize("NFKD", _normalise(name))
    return " ".join("".join(c for c in s if not unicodedata.combining(c)).split())


def pick_picture(results: list[dict], name: str) -> Optional[str]:
    """Deezer: the photo of the first result with the same name."""
    want = _fold(name)
    for r in results:
        if _fold(r.get("name") or "") == want:
            url = r.get("picture_xl") or r.get("picture_big") or r.get("picture_medium")
            # Artists without a photo get a generic grey placeholder (empty hash).
            if url and "/images/artist//" not in url:
                return url
    return None


# ── Spotify ──────────────────────────────────────────────────────────────────

_SPOTIFY_ID = re.compile(r"^[A-Za-z0-9]{22}$")


def _known_track(name: str) -> Optional[str]:
    """Spotify id of a library song by this artist."""
    want = _fold(name)
    with connect() as conn:
        rows = conn.execute(
            "SELECT m.spotify_track_id AS sid, m.artists AS artists FROM v1_spotify_track_map t "
            "JOIN v1_spotify_track_meta m ON m.spotify_track_id = t.spotify_track_id ORDER BY m.spotify_track_id").fetchall()
    guest = None
    for r in rows:
        if not _SPOTIFY_ID.match(r["sid"]):
            continue
        try:
            names = [_fold(str(n)) for n in json.loads(r["artists"] or "[]")]
        except ValueError:
            continue
        if want in names:
            if names[0] == want:
                return r["sid"]
            guest = guest or r["sid"]
    return guest


async def _spotify(name: str) -> tuple[Optional[str], bool]:
    """(url, True when that is the exact artist: having no photo is then the answer)."""
    from . import spotify
    want = _fold(name)
    sid = await asyncio.to_thread(_known_track, name)
    if sid:
        track = await spotify.app_get(f"/tracks/{sid}")
        found = next((a for a in track.get("artists") or [] if _fold(a.get("name") or "") == want), None)
        if found and _SPOTIFY_ID.match(found.get("id") or ""):
            artist = await spotify.app_get(f"/artists/{found['id']}")
            return spotify.best_image(artist.get("images")), True
    data = await spotify.app_get("/search", {"q": name, "type": "artist", "limit": 5})
    for a in (data.get("artists") or {}).get("items") or []:
        if a and _fold(a.get("name") or "") == want and a.get("images"):
            return spotify.best_image(a["images"]), False
    return None, False


async def _lookup(name: str) -> tuple[Optional[str], str]:
    """(url, source). Raises only when no source could be asked."""
    from . import spotify
    failed: Optional[Exception] = None
    if spotify.configured():
        try:
            async with _semaphore():
                url, exact = await _spotify(name)
            if url or exact:
                return url, "spotify"
        except Exception as e:  # noqa: BLE001 - the other source may still answer
            log.warning("spotify artist lookup failed for %r: %s", name, type(e).__name__)
            failed = e
    url = await _search(name)
    if not url and failed:
        raise failed
    return url, "deezer"


async def _search(name: str) -> Optional[str]:
    global _last_call
    async with _semaphore():
        wait = MIN_INTERVAL_S - (time.monotonic() - _last_call)
        if wait > 0:
            await asyncio.sleep(wait)
        _last_call = time.monotonic()
        kwargs: dict = {"timeout": TIMEOUT_S, "follow_redirects": True,
                        "headers": {"User-Agent": "Nocturne-Server"}}
        if _TRANSPORT is not None:
            kwargs["transport"] = _TRANSPORT
        async with httpx.AsyncClient(**kwargs) as client:
            resp = await client.get(SEARCH_URL, params={"q": name, "limit": 5})
            resp.raise_for_status()
            data = resp.json()
    return pick_picture(data.get("data") or [], name)


async def get_artist_image(name: str, *, lookup: bool = True) -> Optional[str]:
    """Photo URL for an artist name, or None. Never raises."""
    name = (name or "").strip()
    if not name or name == VARIOUS_ARTISTS:  # nobody's face
        return None
    aid = artist_id(name)
    row = _cached(aid)
    if row and _fresh(row):
        return row["url"] if row["found"] else None
    if not lookup:
        return None
    try:
        url, source = await _lookup(name)
    except Exception as e:  # network / rate limit / bad JSON: keep what there was and try again soon
        log.warning("artist photo lookup failed for %r: %s", name, type(e).__name__)
        url, source = (row["url"] if row and row.get("source") else None), "error"
    _store(aid, name, url, source)
    return url


async def get_artist_images(names: list[str]) -> dict[str, Optional[str]]:
    uniq = list(dict.fromkeys(names))
    urls = await asyncio.gather(*(get_artist_image(n) for n in uniq))
    return dict(zip(uniq, urls))


async def warm() -> tuple[int, int]:
    """Looks up every artist of the library. (artists, with photo)"""
    with connect() as conn:
        names = [r[0] for r in conn.execute("SELECT name FROM v1_entities WHERE kind='artist' ORDER BY name")]
    found = 0
    for i in range(0, len(names), 20):
        found += sum(1 for u in (await get_artist_images(names[i:i + 20])).values() if u)
    return len(names), found


if __name__ == "__main__":
    total, ok = asyncio.run(warm())
    print(f"{total} artists, {ok} with a photo")
