"""
The music video of a library song: which YouTube clip it is and how the two line up.

  GET /v1/tracks/{id}/clip -> {videoId, sync: [[songSeconds, offsetSeconds], ...]}   404 when there is none

The song keeps playing from the library; the app shows the clip muted at `song position + offset`. Clips have
intros, outros and scenes in the middle, so candidates are not trusted by title or length: their sound is
compared with the song's. That proves it is the same recording and says where every part of it falls.
Results (found or not) are remembered; nothing of the clip is kept.
"""
from __future__ import annotations

import asyncio
import json
import logging
import os
import re
import subprocess
import tempfile
import time
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Response

from . import config, playlists as _playlists, youtube as yt  # noqa: F401  (playlists puts NOVA's modules on sys.path)
from .auth import require_user
from .db import connect

import cover_art as ca
import database as nova_db

logger = logging.getLogger("nocturne.clips")
router = APIRouter(tags=["youtube"])

SR = 4000
WINDOW_S = 12
MIN_COEF = 0.45            # normalised correlation of one window for it to count as "the same sound"
MIN_COVERAGE = 0.6         # share of the song that must be found in the clip
MAX_CANDIDATES = 3
MAX_AUDIO_BYTES = 24 * 1024 * 1024
RETRY_AFTER_S = 30 * 86400  # look again for a song without a clip after this long
WAIT_S = 20                # a request waits this long before answering "still looking"

_OFFICIAL_RE = re.compile(r"official\s+(music\s+)?video|video\s*clip|videoclip|video\s+oficial|\bm/?v\b", re.I)
_NOT_A_CLIP_RE = re.compile(r"\b(lyrics?|letra|audio|visuali[sz]er|cover|karaoke|instrumental|reaction|reacci[oó]n|live|en\s+vivo|"
                            r"directo|slowed|sped\s*up|nightcore|remix|8d|tutorial|teaser|trailer|behind\s+the\s+scenes)\b", re.I)


# ── Alignment ────────────────────────────────────────────────────────────────

def align(song, clip) -> tuple[list[list[float]], float]:
    """([[song second, offset], ...], coverage 0..1) of mono SR samples. offset = clip time - song time."""
    import numpy as np
    n = WINDOW_S * SR
    if len(song) < n or len(clip) < n:
        return [], 0.0
    size = 1 << int(np.ceil(np.log2(len(clip) + n)))
    spec = np.fft.rfft(clip, size)
    csum = np.concatenate([[0.0], np.cumsum(clip.astype(np.float64) ** 2)])
    lags = len(clip) - n + 1
    energy = np.sqrt(np.maximum(csum[n:n + lags] - csum[:lags], 1e-9))
    loud = float(np.sqrt(np.mean(song.astype(np.float64) ** 2)))
    found: list[tuple[float, Optional[float]]] = []
    prev: Optional[float] = None
    for a in range(0, len(song) - n + 1, n):
        w = song[a:a + n].astype(np.float64)
        w = w - w.mean()
        norm = float(np.sqrt((w ** 2).sum()))
        if norm / np.sqrt(n) < 0.05 * loud:
            continue                                     # silence proves nothing
        c = np.fft.irfft(np.conj(np.fft.rfft(w, size)) * spec, size)[:lags] / (norm * energy)
        k = int(np.argmax(np.abs(c)))                    # a master may come with its polarity inverted
        best = abs(float(c[k]))
        if prev is not None:                             # loops repeat: keep the current offset when it fits as well
            p = int(round((a / SR + prev) * SR))
            lo, hi = max(0, p - SR // 20), min(lags, p + SR // 20)
            if lo < hi:
                j = lo + int(np.argmax(np.abs(c[lo:hi])))
                if abs(float(c[j])) >= 0.85 * best:
                    k, best = j, abs(float(c[j]))
        if best >= MIN_COEF:
            prev = (k - a) / SR
            found.append((a / SR, prev))
        else:
            found.append((a / SR, None))
    if not found:
        return [], 0.0
    hits = [(t, o) for t, o in found if o is not None]
    sync: list[list[float]] = []
    for i, (t, o) in enumerate(hits):
        if sync and abs(o - sync[-1][1]) < 0.06:
            continue
        alone = not any(abs(x[1] - o) < 0.06 for x in hits[max(0, i - 1):i] + hits[i + 1:i + 2])
        if alone and len(hits) > 2:
            continue                                     # one stray window is not an edit
        sync.append([0.0 if not sync else round(t, 2), round(o, 3)])
    return sync, len(hits) / len(found)


# ── Candidates ───────────────────────────────────────────────────────────────

def rank_clips(title: str, artist: str, duration: float, results: list[dict]) -> list[dict]:
    """Search results that look like the official video of the song, best first."""
    artists = [a.strip() for a in re.split(r"[;,&]|\bfeat\.?\b|\bft\.?\b", artist or "") if a.strip()]
    want = {w for w in ca.norm(re.sub(r"[(\[].*?[)\]]", " ", title)).split()}
    out: list[tuple] = []
    seen: set[str] = set()
    for r in results or []:
        vid, name, channel = r.get("id") or "", r.get("title") or "", r.get("channel") or r.get("uploader") or ""
        dur = float(r.get("duration") or 0)
        if vid in seen or not yt.VIDEO_ID_RE.match(vid):
            continue
        seen.add(vid)
        chan = ca._compact(channel)
        extra = _NOT_A_CLIP_RE.search(name)
        if chan.endswith("topic") or (extra and not re.search(rf"\b{re.escape(extra.group(0))}\b", title, re.I)):
            continue
        if not dur or dur < 0.6 * duration or dur > duration + 420:
            continue
        words = set(ca.norm(f"{name} {channel}").split())
        if not want or len(want & words) / len(want) < 0.75:
            continue
        own = "vevo" in chan or any(ca._compact(a) and ca._compact(a) in chan for a in artists)
        named = any(set(ca.norm(a).split()) <= words for a in artists)
        if not (own or named):
            continue
        official = bool(_OFFICIAL_RE.search(name))
        if not (own or official):
            continue                                     # someone else's upload with no claim to be the video
        out.append((2 * own + 2 * official, -abs(dur - duration), r))
    out.sort(key=lambda x: (x[0], x[1]), reverse=True)
    return [x[2] for x in out]


def _decode(path: str):
    import numpy as np
    raw = subprocess.run(["ffmpeg", "-v", "error", "-nostdin", "-i", path, "-vn", "-ac", "1", "-ar", str(SR), "-t", "1200", "-f", "f32le", "-"],
                         capture_output=True, timeout=90, check=True).stdout
    return np.frombuffer(raw, dtype=np.float32)


async def _clip_audio(video_id: str):
    r = await yt.resolve(video_id, "m4a")
    if r.size > MAX_AUDIO_BYTES:
        raise yt.YoutubeError("Clip too long.", 502, "too_long")
    with tempfile.NamedTemporaryFile(prefix="nocturne-clip-", suffix="." + r.ext) as f:
        first, rest = await yt.proxy_range(video_id, "m4a", r, 0, r.size - 1)
        f.write(first)
        async for chunk in rest:
            f.write(chunk)
        f.flush()
        return await asyncio.to_thread(_decode, f.name)


async def _find(track: dict) -> Optional[dict]:
    title, artist = (track.get("title") or "").strip(), (track.get("artist") or "").strip()
    lead = re.split(r"[;,]", artist)[0].strip()
    song = await asyncio.to_thread(_decode, track["file_path"])
    duration = len(song) / SR
    results: list[dict] = []
    for q in (f"{lead} - {title} official video", f"{lead} {title} videoclip oficial"):
        results += await asyncio.to_thread(yt._search_raw, q, 8)
        ranked = rank_clips(title, artist, duration, results)
        if len(ranked) >= 2:
            break
    for r in ranked[:MAX_CANDIDATES]:
        try:
            sync, coverage = await asyncio.to_thread(align, song, await _clip_audio(r["id"]))
        except (yt.YoutubeError, subprocess.SubprocessError, OSError, ValueError) as e:
            logger.info("clip %s skipped: %s", r["id"], type(e).__name__)
            continue
        logger.info("clip %s: %d%% of the song found, %d part(s)", r["id"], round(100 * coverage), len(sync))
        if sync and coverage >= MIN_COVERAGE:
            return {"videoId": r["id"], "sync": sync, "coverage": round(coverage, 3)}
    return None


# ── Store ────────────────────────────────────────────────────────────────────

def stored(track_id: str) -> Optional[dict]:
    """{"videoId": id | None, "sync": [...]} or None when it was never looked up (or it is time to look again)."""
    with connect() as c:
        r = c.execute("SELECT * FROM v1_track_clips WHERE track_id=?", (track_id,)).fetchone()
    if not r or (not r["video_id"] and time.time() - r["checked_at"] > RETRY_AFTER_S):
        return None
    return {"videoId": r["video_id"], "sync": json.loads(r["sync"] or "[]")}


def store(track_id: str, found: Optional[dict]) -> None:
    f = found or {}
    with connect() as c:
        c.execute("INSERT OR REPLACE INTO v1_track_clips(track_id,video_id,sync,coverage,checked_at) VALUES(?,?,?,?,?)",
                  (track_id, f.get("videoId"), json.dumps(f.get("sync") or []), f.get("coverage"), int(time.time())))


def forget(track_id: str) -> None:
    with connect() as c:
        c.execute("DELETE FROM v1_track_clips WHERE track_id=?", (track_id,))


def available() -> bool:
    try:
        import numpy  # noqa: F401
        return True
    except ImportError:
        return False


_inflight: dict[str, asyncio.Task] = {}
_sem: Optional[asyncio.Semaphore] = None


async def _lookup(track: dict) -> dict:
    global _sem
    _sem = _sem or asyncio.Semaphore(1)
    async with _sem:
        found = await _find(track)
        await asyncio.to_thread(store, track["id"], found)
    return {"videoId": (found or {}).get("videoId"), "sync": (found or {}).get("sync") or []}


@router.get("/tracks/{track_id}/clip")
async def track_clip(track_id: str, response: Response, account: dict = Depends(require_user)):
    from .routes_youtube import _check_allowed
    _check_allowed(account)
    none = HTTPException(404, detail={"message": "This song has no video.", "code": "no_video"})
    row = nova_db.get_track(track_id)
    path = (row or {}).get("file_path") or ""
    if not row or not available() or not os.path.isfile(path) or not os.path.realpath(path).startswith(config.MUSIC_ROOT):
        raise none
    hit = await asyncio.to_thread(stored, track_id)
    if hit is None:
        task = _inflight.get(track_id)
        if task is None:
            try:
                yt.usage_hit(account["id"], "clip", config.YT_SEARCHES_PER_HOUR, 3600)
            except yt.YoutubeError as e:
                raise HTTPException(e.status, detail={"message": str(e), "code": e.code}) from None
            task = _inflight[track_id] = asyncio.create_task(_lookup(dict(row)))
            task.add_done_callback(lambda t: (_inflight.pop(track_id, None), t.cancelled() or t.exception()))
        try:
            hit = await asyncio.wait_for(asyncio.shield(task), WAIT_S)
        except asyncio.TimeoutError:
            response.status_code = 202
            return {"status": "searching"}
        except Exception as e:                           # YouTube down, unreadable file...: not remembered
            logger.warning("clip lookup of %s failed: %s", track_id, type(e).__name__)
            raise none from None
    if not hit["videoId"]:
        raise none
    return hit
