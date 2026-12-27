"""
Pulse map of a track: when its beats fall and how strong the bass is, so the apps can animate in time with
the music on every platform (native players do not expose the audio to the web view).

  GET /v1/tracks/{id}/pulse -> {bpm, beats: [ms, ...], hz, bass: base64(uint8 per frame), wave: base64(uint8 per slice)}

`wave` is the outline of the whole song in WAVE_BARS slices, for the player's progress bar.

Computed once per file (ffmpeg decode + numpy, about a second) and cached as a small gzip in <music>/.pulse.
"""
from __future__ import annotations

import asyncio
import base64
import gzip
import hashlib
import json
import logging
import os
import subprocess
from pathlib import Path
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Response

from . import config
from .auth import require_user
from .rhythm import HOP, HZ, SR, WIN, analyze  # noqa: F401 - the tests read them from here

import database as nova_db  # NOVA's database module (on sys.path via the package)

logger = logging.getLogger("nocturne.pulse")
router = APIRouter(tags=["media"])

MAX_SECONDS = 20 * 60
VERSION = 3
WAVE_BARS = 400
CACHE_DIR = Path(config.MUSIC_ROOT) / ".pulse"

_sem: Optional[asyncio.Semaphore] = None
_inflight: dict[str, asyncio.Task] = {}


def _decode(path: str):
    import numpy as np
    out = subprocess.run(
        ["ffmpeg", "-v", "error", "-nostdin", "-i", path, "-vn", "-ac", "1", "-ar", str(SR), "-t", str(MAX_SECONDS), "-f", "f32le", "-"],
        capture_output=True, timeout=120, check=True).stdout
    return np.frombuffer(out, dtype=np.float32)


def outline(x) -> bytes:
    """How loud every slice of the song is, 0..255 of its loudest one."""
    import numpy as np
    if len(x) < WAVE_BARS:
        return b""
    edges = np.linspace(0, len(x), WAVE_BARS + 1).astype(int)
    power = np.add.reduceat(x.astype(np.float64) ** 2, edges[:-1]) / np.diff(edges)
    level = np.sqrt(power)
    top = float(np.quantile(level, 0.98))
    if top < 1e-4:
        return b""
    # Records are mastered loud and even: raising it sets the quiet parts apart.
    return (np.clip(level / top, 0, 1) ** 1.6 * 255).round().astype(np.uint8).tobytes()


def _measure(path: str) -> dict:
    x = _decode(path)
    return {**analyze(x), "wave": base64.b64encode(outline(x)).decode()}


def _cache_path(path: str) -> Path:
    st = os.stat(path)
    key = hashlib.sha256(f"{VERSION}|{os.path.realpath(path)}|{st.st_mtime_ns}|{st.st_size}".encode()).hexdigest()[:32]
    return CACHE_DIR / f"{key}.json.gz"


def build(path: str) -> bytes:
    """Gzipped JSON of the map of an audio file, from the cache when it is there."""
    cached = _cache_path(path)
    try:
        return cached.read_bytes()
    except OSError:
        pass
    data = gzip.compress(json.dumps(_measure(path), separators=(",", ":")).encode(), mtime=0)
    try:
        CACHE_DIR.mkdir(parents=True, exist_ok=True)
        part = cached.with_suffix(f".{os.getpid()}.part")
        part.write_bytes(data)
        os.replace(part, cached)
    except OSError as e:
        logger.warning("pulse cache not written: %s", type(e).__name__)
    return data


def available() -> bool:
    try:
        import numpy  # noqa: F401
        return True
    except ImportError:
        return False


def _source(track_id: str) -> Optional[str]:
    if track_id.startswith("yt:"):
        from . import youtube as yt
        f = yt.cached_file(track_id[3:]) if yt.VIDEO_ID_RE.match(track_id[3:]) else None
        return str(f) if f else None
    row = nova_db.get_track(track_id)
    path = (row or {}).get("file_path") or ""
    if not path or not os.path.isfile(path) or not os.path.realpath(path).startswith(config.MUSIC_ROOT):
        return None
    return path


async def _run(path: str) -> bytes:
    global _sem
    if _sem is None:
        _sem = asyncio.Semaphore(2)
    async with _sem:
        return await asyncio.to_thread(build, path)


@router.get("/tracks/{track_id}/pulse")
async def track_pulse(track_id: str, account: dict = Depends(require_user)):
    path = await asyncio.to_thread(_source, track_id) if available() else None
    if not path:
        raise HTTPException(404, detail={"message": "No pulse map for this track.", "code": "not_found"})
    task = _inflight.get(path)
    if task is None:
        task = _inflight[path] = asyncio.create_task(_run(path))
        task.add_done_callback(lambda t: (_inflight.pop(path, None), t.cancelled() or t.exception()))
    try:
        data = await asyncio.shield(task)
    except (subprocess.SubprocessError, OSError, ValueError) as e:
        logger.warning("pulse of %s failed: %s", track_id, type(e).__name__)
        raise HTTPException(404, detail={"message": "No pulse map for this track.", "code": "not_found"}) from None
    return Response(data, media_type="application/json",
                    headers={"Content-Encoding": "gzip", "Cache-Control": "private, max-age=604800"})
