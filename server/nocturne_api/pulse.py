"""
Pulse map of a track: when its beats fall and how strong the bass is, so the apps can animate in time with
the music on every platform (native players do not expose the audio to the web view).

  GET /v1/tracks/{id}/pulse -> {bpm, beats: [ms, ...], hz, bass: base64(uint8 per frame)}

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

import database as nova_db  # NOVA's database module (on sys.path via the package)

logger = logging.getLogger("nocturne.pulse")
router = APIRouter(tags=["media"])

SR = 8000
HOP = 160           # 20 ms
WIN = 1024
HZ = SR // HOP      # 50 frames per second
MAX_SECONDS = 20 * 60
VERSION = 1
CACHE_DIR = Path(config.MUSIC_ROOT) / ".pulse"

_sem: Optional[asyncio.Semaphore] = None
_inflight: dict[str, asyncio.Task] = {}


def _decode(path: str):
    import numpy as np
    out = subprocess.run(
        ["ffmpeg", "-v", "error", "-nostdin", "-i", path, "-vn", "-ac", "1", "-ar", str(SR), "-t", str(MAX_SECONDS), "-f", "f32le", "-"],
        capture_output=True, timeout=120, check=True).stdout
    return np.frombuffer(out, dtype=np.float32)


def _spectrogram(x):
    """Magnitudes (frames x bins); frame i is centred on i * HOP samples."""
    import numpy as np
    pad = np.pad(x, (WIN // 2, WIN // 2))
    n = 1 + (len(pad) - WIN) // HOP
    win = np.hanning(WIN).astype(np.float32)
    out = np.empty((n, WIN // 2 + 1), dtype=np.float32)
    for a in range(0, n, 2000):
        b = min(n, a + 2000)
        idx = np.arange(WIN)[None, :] + HOP * np.arange(a, b)[:, None]
        out[a:b] = np.abs(np.fft.rfft(pad[idx] * win, axis=1))
    return out


def _tempo(onset) -> float:
    """Frames per beat: the autocorrelation peak, weighted towards ~115 BPM to settle octave ties."""
    import numpy as np
    x = onset - onset.mean()
    size = 1 << int(np.ceil(np.log2(2 * len(x))))
    ac = np.fft.irfft(np.abs(np.fft.rfft(x, size)) ** 2)[:len(x)]
    lags = np.arange(int(HZ * 60 / 200), min(int(HZ * 60 / 55) + 1, len(ac) - 1))
    if len(lags) < 3 or ac[0] <= 0:
        return 0.0
    prior = np.exp(-0.5 * (np.log2((HZ * 60 / lags) / 115.0) / 0.9) ** 2)
    k = int(np.argmax(ac[lags] * prior))
    lag = float(lags[k])
    if 0 < k < len(lags) - 1:           # parabolic interpolation around the peak
        a, b, c = ac[lags[k] - 1], ac[lags[k]], ac[lags[k] + 1]
        d = a - 2 * b + c
        if d < 0:
            lag += float(0.5 * (a - c) / d)
    return lag


def _track_beats(onset, period: float, tightness: float = 100.0) -> list[int]:
    """Dynamic-programming beat tracking (Ellis 2007): strong onsets, evenly spaced."""
    import numpy as np
    n = len(onset)
    lo, hi = max(1, int(round(period / 2))), int(round(period * 2))
    steps = np.arange(-hi, -lo + 1)
    cost = -tightness * np.log(-steps / period) ** 2
    score, back = onset.astype(np.float64).copy(), np.full(n, -1)
    for i in range(lo, n):
        prev = i + steps
        ok = prev >= 0
        if not ok.any():
            continue
        cand = score[prev[ok]] + cost[ok]
        j = int(np.argmax(cand))
        if cand[j] > 0:
            score[i] += cand[j]
            back[i] = prev[ok][j]
    i = max(0, n - hi) + int(np.argmax(score[max(0, n - hi):]))
    beats = []
    while i >= 0:
        beats.append(int(i))
        i = int(back[i])
    return beats[::-1]


def analyze(samples) -> dict:
    import numpy as np
    empty = {"bpm": None, "beats": [], "hz": HZ // 2, "bass": ""}
    if len(samples) < SR * 2 or float(np.abs(samples).max(initial=0)) < 1e-4:
        return empty
    mag = _spectrogram(samples)
    freqs = np.fft.rfftfreq(WIN, 1 / SR)
    low = mag[:, (freqs >= 30) & (freqs <= 160)].mean(axis=1)
    top = np.percentile(low, 98) or 1.0
    bass = np.clip(low / top, 0, 1) ** 0.8
    logm = np.log1p(10 * mag / (np.percentile(mag, 99) or 1.0))
    flux = np.maximum(0, np.diff(logm, axis=0, prepend=logm[:1]))
    # Kicks lead (they are what one feels); the rest of the spectrum fills in for songs without them.
    lowf, full = flux[:, (freqs >= 30) & (freqs <= 180)].mean(axis=1), flux.mean(axis=1)
    onset = lowf / (lowf.std() or 1.0) + 0.35 * full / (full.std() or 1.0)
    onset = np.maximum(0, onset - np.convolve(onset, np.ones(HZ) / HZ, mode="same"))   # local mean removed
    std = float(onset.std())
    if std <= 1e-9:
        return empty
    onset /= std
    period = _tempo(onset)
    beats = _track_beats(onset, period) if period else []
    # Drop the evenly spaced beats the tracker lays over silence at either end.
    level = np.convolve(mag.sum(axis=1), np.ones(5) / 5, mode="same")
    gate = 0.02 * float(np.percentile(level, 95))
    while beats and level[beats[0]] < gate:
        beats.pop(0)
    while beats and level[beats[-1]] < gate:
        beats.pop()
    pairs = bass[:len(bass) // 2 * 2].reshape(-1, 2).max(axis=1)
    return {
        "bpm": round(60 * HZ / period, 1) if period and len(beats) > 3 else None,
        "beats": [round(b * 1000 / HZ) for b in beats] if len(beats) > 3 else [],
        "hz": HZ // 2,
        "bass": base64.b64encode((pairs * 255).astype(np.uint8).tobytes()).decode(),
    }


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
    data = gzip.compress(json.dumps(analyze(_decode(path)), separators=(",", ":")).encode(), mtime=0)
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
