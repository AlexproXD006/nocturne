"""
Publish a user's synced lyrics to LRCLIB (opt-in): POST /v1/tracks/{id}/lyrics/publish-lrclib.

LRCLIB's flow (https://lrclib.net/docs):
  1. POST /api/request-challenge            -> {prefix, target}
  2. find a nonce such that sha256(prefix + nonce) <= target (the digest compared as a
     big-endian number with the hex `target`) - proof of work, solved in a thread
  3. POST /api/publish  with header  X-Publish-Token: {prefix}:{nonce}  and the body
     {trackName, artistName, albumName, duration (seconds), plainLyrics, syncedLyrics}

Nothing is sent unless a user (who saved the synced lyrics) or an admin asks for it.
"""
from __future__ import annotations

import asyncio
import hashlib
import logging
import os
import time
from typing import Optional

import httpx

from . import lyrics_search

logger = logging.getLogger(__name__)

BASE_URL = "https://lrclib.net"
HTTP_TIMEOUT_S = 15.0
SOLVE_MAX_S = 240.0
MIN_TEXT_LINES = 4

_TRANSPORT: Optional[httpx.AsyncBaseTransport] = None   # tests inject a MockTransport


class PublishError(Exception):
    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


def enabled() -> bool:
    if _TRANSPORT is not None:
        return True
    if os.getenv("NOCTURNE_TESTING", "").strip().lower() in ("1", "true"):
        return False
    return os.getenv("NOCTURNE_LRCLIB_PUBLISH", "1").strip().lower() not in ("0", "false", "no", "off")


def verify_nonce(prefix: str, nonce: int, target_hex: str) -> bool:
    return hashlib.sha256(f"{prefix}{nonce}".encode()).digest() <= bytes.fromhex(target_hex.zfill(64))


def solve_challenge(prefix: str, target_hex: str, max_seconds: float = SOLVE_MAX_S) -> int:
    """Smallest nonce with sha256(prefix + nonce) <= target. CPU bound: call from a thread."""
    target = bytes.fromhex(target_hex.zfill(64))
    base = hashlib.sha256(prefix.encode())
    deadline = time.monotonic() + max_seconds
    n = 0
    while True:
        h = base.copy()
        h.update(str(n).encode())
        if h.digest() <= target:
            return n
        n += 1
        if n % 50000 == 0 and time.monotonic() > deadline:
            raise PublishError("challenge_timeout", "could not solve the LRCLIB challenge in time")


async def publish(track_name: str, artist_name: str, album_name: str, duration_s: int,
                  plain: str, synced: str) -> None:
    headers = {"User-Agent": lyrics_search.USER_AGENT, "Accept": "application/json"}
    try:
        async with httpx.AsyncClient(base_url=BASE_URL, timeout=HTTP_TIMEOUT_S, headers=headers,
                                     transport=_TRANSPORT) as c:
            r = await c.post("/api/request-challenge")
            if r.status_code != 200:
                raise PublishError("lrclib_error", f"challenge request failed (HTTP {r.status_code})")
            ch = r.json()
            prefix, target = str(ch["prefix"]), str(ch["target"])
            nonce = await asyncio.to_thread(solve_challenge, prefix, target)
            r = await c.post("/api/publish", headers={"X-Publish-Token": f"{prefix}:{nonce}"}, json={
                "trackName": track_name, "artistName": artist_name, "albumName": album_name,
                "duration": int(duration_s), "plainLyrics": plain, "syncedLyrics": synced})
    except PublishError:
        raise
    except (httpx.HTTPError, KeyError, ValueError) as exc:
        raise PublishError("lrclib_error", f"LRCLIB unreachable or invalid response ({type(exc).__name__})") from None
    if r.status_code not in (200, 201):
        try:
            detail = str(r.json().get("message") or r.json().get("name") or "")[:120]
        except Exception:
            detail = ""
        raise PublishError("lrclib_rejected", f"LRCLIB rejected the lyrics (HTTP {r.status_code}) {detail}".strip())
