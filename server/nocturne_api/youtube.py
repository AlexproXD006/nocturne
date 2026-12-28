"""
Optional YouTube streaming: search, resolve + proxy audio, disk cache, save to library.

Honest yt-dlp usage only: default options of the library, `extract_flat` for searches,
no cookies, no spoofed browser headers, no PO-token tricks. The audio of googlevideo URLs
(IP-bound, ~6 h) is PROXIED by this server in Range chunks and cached on disk (LRU).

Everything that touches the network goes through a few small functions
(`_search_raw`, `_resolve_raw`, `_fetch_chunk`) so tests can mock them.
"""
from __future__ import annotations

import asyncio
import logging
import os
import re
import threading
import time
from pathlib import Path
from typing import Any, AsyncIterator, Optional
from urllib.parse import parse_qs, urlparse

from . import config, uploads
from .db import connect

logger = logging.getLogger("nocturne.youtube")

VIDEO_ID_RE = re.compile(r"^[A-Za-z0-9_-]{11}$")
MAX_DURATION_S = 15 * 60
SEARCH_TTL = 600
RESOLVE_MARGIN = 120
CHUNKS = (512 * 1024, 2 * 1024 * 1024, 8 * 1024 * 1024)


class YoutubeError(Exception):
    def __init__(self, message: str, status: int = 502, code: str = "youtube_error"):
        super().__init__(message)
        self.status, self.code = status, code


class UpstreamExpired(Exception):
    """googlevideo answered 403/404/410: the resolved URL is no longer valid."""


# ── Title / channel cleaning ─────────────────────────────────────────────────

_NOISE_WORDS = {
    "official", "oficial", "video", "videoclip", "clip", "music", "musical", "audio", "lyric", "lyrics",
    "letra", "letras", "visualizer", "visualiser", "hd", "hq", "4k", "8k", "1080p", "720p", "2160p",
    "con", "with", "full", "song", "cancion", "canción", "explicit", "version", "versión", "clean",
    "mv", "m", "v", "remastered", "remaster", "subtitulado", "sub", "espanol", "español", "oficial.",
}
_BRACKET_RE = re.compile(r"\s*[\(\[\{]([^\)\]\}]*)[\)\]\}]")
_FEAT_RE = re.compile(r"\b(feat|ft|featuring|prod|remix|mix|version|edit|bootleg|cover|live|acoustic|remaster)\b", re.I)
_TRAIL_RE = re.compile(r"\s+[|/]{1,2}\s+.*$")
_SPLIT_RE = re.compile(r"\s+[-–—]\s+")
_SPACE_RE = re.compile(r"\s{2,}")
_TRAIL_NOISE_RE = re.compile(
    r"\s*[-–—]?\s*\b(official\s+(music\s+)?video|video\s+oficial|official\s+audio|audio\s+oficial|"
    r"lyric\s+video|lyrics?|letra|visualizer|4k)\s*$", re.I)


def _is_noise_group(inner: str) -> bool:
    words = [w for w in re.split(r"[^\w]+", inner.lower()) if w]
    if not words or _FEAT_RE.search(inner):
        return False
    return all(w in _NOISE_WORDS for w in words)


def clean_title(title: str) -> str:
    """Drops "(Official Video)", "[Lyrics]", "4K" ... but keeps "(feat. X)", "(Remix)"."""
    t = title or ""
    t = _BRACKET_RE.sub(lambda m: "" if _is_noise_group(m.group(1)) else m.group(0), t)
    t = _TRAIL_RE.sub("", t)
    for _ in range(2):
        t = _TRAIL_NOISE_RE.sub("", t)
    t = _SPACE_RE.sub(" ", t).strip(" -–—|·")
    return t.strip() or (title or "").strip()


def clean_channel(name: str) -> str:
    n = re.sub(r"\s*-\s*Topic$", "", name or "", flags=re.I)
    n = re.sub(r"VEVO$", "", n, flags=re.I)
    n = re.sub(r"\s*(official|oficial)$", "", n, flags=re.I)
    return n.strip()


def _norm(s: str) -> str:
    return re.sub(r"[^a-z0-9]+", "", (s or "").lower())


def is_topic(channel: str) -> bool:
    return bool(re.search(r"-\s*Topic$", channel or "", re.I))


_ARTISTS_TTL = 600
_artists_cache: tuple[float, frozenset] = (0.0, frozenset())
_ARTIST_SPLIT_RE = re.compile(r"\s*(?:,|&|\bfeat\.?|\bft\.?|\bx\b|\by\b)\s*", re.I)


def reset_cache() -> None:
    """Forget the library's artists (after the database is restored from a backup)."""
    global _artists_cache
    _artists_cache = (0.0, frozenset())


@uploads.as_anybody()     # one answer for everybody
def known_artists() -> frozenset:
    """Normalised artist names in the library (cached 10 min); empty when the library is unavailable."""
    global _artists_cache
    now = time.time()
    if now - _artists_cache[0] < _ARTISTS_TTL:
        return _artists_cache[1]
    names: set[str] = set()
    try:
        import database as nova_db
        lib = nova_db.connect()
        try:
            for row in lib.execute("SELECT DISTINCT artist FROM tracks WHERE artist IS NOT NULL AND artist != ''"):
                for part in _ARTIST_SPLIT_RE.split(row[0] or ""):
                    n = _norm(part)
                    if len(n) >= 3:
                        names.add(n)
        finally:
            lib.close()
    except Exception as e:
        logger.debug("known artists unavailable: %s", type(e).__name__)
    _artists_cache = (now, frozenset(names))
    return _artists_cache[1]


def _looks_like_artist(name: str, channel: str, known: frozenset) -> bool:
    n = _norm(name)
    if not n:
        return False
    if n in known:
        return True
    ch = _norm(clean_channel(channel))
    return bool(ch) and n == ch


def parse_artist_title(raw_title: str, channel: str, known: Optional[frozenset] = None) -> tuple[str, str]:
    """(artist, title): "Artist - Title" when the title has it, else the cleaned channel.
    Labels often post "Title - Artist": when only the second half is a known artist (in the library, or
    the channel's name) the halves are swapped."""
    title = clean_title(raw_title)
    ch = clean_channel(channel)
    if is_topic(channel):
        return ch, title
    parts = _SPLIT_RE.split(title, maxsplit=1)
    if len(parts) == 2 and parts[0].strip() and parts[1].strip():
        first, second = parts[0].strip(), clean_title(parts[1])
        k = known_artists() if known is None else known
        if not _looks_like_artist(first, channel, k) and _looks_like_artist(second, channel, k):
            return second, first
        return first, second
    return ch, title


_BAD_RE = re.compile(
    r"\b(lyrics?|letra|karaoke|cover|reaction|reacci[oó]n|slowed|reverb|sped\s*up|nightcore|8d|"
    r"tutorial|instrumental|live|en\s+vivo|mashup|loop|1\s*hour|hora)\b", re.I)


def is_official(raw_title: str, channel: str, artist: str, verified: bool) -> bool:
    low = (raw_title or "").lower()
    if is_topic(channel) or "vevo" in (channel or "").lower():
        return True
    if "official audio" in low or "audio oficial" in low:
        return True
    return bool(verified and artist and _norm(clean_channel(channel)) == _norm(artist))


def _thumb(entry: dict, vid: str) -> str:
    thumbs = [t for t in (entry.get("thumbnails") or []) if t.get("url")]
    if thumbs:
        best = max(thumbs, key=lambda t: (t.get("width") or 0) * (t.get("height") or 0))
        return best["url"]
    return f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg"


def parse_entry(e: dict) -> Optional[dict]:
    """One flat yt-dlp search entry -> result dict, or None when it must be filtered out."""
    vid = e.get("id") or ""
    if not VIDEO_ID_RE.match(vid):
        return None
    dur = e.get("duration")
    url = e.get("url") or ""
    if not dur or dur > MAX_DURATION_S or dur < 10:
        return None
    if "/shorts/" in url or (dur <= 60 and re.search(r"#shorts?\b", e.get("title") or "", re.I)):
        return None
    if e.get("live_status") in ("is_live", "is_upcoming"):
        return None
    channel = e.get("channel") or e.get("uploader") or ""
    artist, title = parse_artist_title(e.get("title") or "", channel)
    return {
        "id": vid,
        "title": title,
        "artist": artist,
        "durationMs": int(dur * 1000),
        "thumbnail": _thumb(e, vid),
        "isOfficial": is_official(e.get("title") or "", channel, artist, bool(e.get("channel_is_verified"))),
        "_raw": e.get("title") or "",
        "_channel": channel,
        "_verified": bool(e.get("channel_is_verified")),
    }


def score_result(r: dict, position: int, query: str) -> float:
    s = -0.4 * position
    ch = r["_channel"]
    low = (r["_raw"] + " " + ch).lower()
    if is_topic(ch):
        s += 6
    if "vevo" in ch.lower():
        s += 4
    if "official audio" in low or "audio oficial" in low:
        s += 4
    if r["isOfficial"]:
        s += 2
    if r["_verified"]:
        s += 1
    if _norm(clean_channel(ch)) and _norm(clean_channel(ch)) in _norm(query):
        s += 1.5
    q = query.lower()
    for m in _BAD_RE.finditer(low):
        if m.group(0).lower() not in q:
            s -= 4
            break
    return s


def rank(entries: list[dict], query: str, limit: int) -> list[dict]:
    seen: set[str] = set()
    parsed: list[tuple[float, dict]] = []
    for i, e in enumerate(entries):
        r = parse_entry(e)
        if not r or r["id"] in seen:
            continue
        seen.add(r["id"])
        parsed.append((score_result(r, i, query), r))
    parsed.sort(key=lambda x: -x[0])
    out = []
    for _s, r in parsed[:limit]:
        out.append({k: v for k, v in r.items() if not k.startswith("_")})
    return out


# ── yt-dlp access (mocked in tests) ──────────────────────────────────────────

def _ydl_base() -> dict:
    opts: dict[str, Any] = {"quiet": True, "no_warnings": True, "skip_download": True}
    if config.YT_JS_RUNTIME:
        opts["js_runtimes"] = {config.YT_JS_RUNTIME: {}}
    return opts


def _search_raw(query: str, n: int) -> list[dict]:
    import yt_dlp  # type: ignore
    with yt_dlp.YoutubeDL({**_ydl_base(), "extract_flat": True}) as y:
        info = y.extract_info(f"ytsearch{int(n)}:{query}", download=False)
    return list((info or {}).get("entries") or [])


# YouTube answers each of its own apps differently, and some hand out URLs that googlevideo then refuses
# (HTTP 403). So the clients are tried in order and a URL counts only once it has really answered.
CLIENTS: tuple[Optional[tuple[str, ...]], ...] = (("visionos",), None)     # None: yt-dlp's own default mix


def _probe(url: str, headers: dict) -> bool:
    import httpx
    try:
        r = httpx.get(url, headers={**(headers or {}), "Range": "bytes=0-1"}, timeout=8, follow_redirects=True)
        return r.status_code in (200, 206)
    except httpx.HTTPError:
        return False


def _extract(video_id: str, sel: str, url_of: Any) -> dict:
    """Info dict from the first client whose URL (picked by `url_of(info)` -> (url, headers)) really plays."""
    import yt_dlp  # type: ignore
    # One YoutubeDL per worker thread, selection and client, reused (its caches survive between calls), and no
    # DASH/HLS manifests or translated subtitles (only plain formats are used): ~0.3 s faster.
    ydls = getattr(_tl, "ydls", None)
    if ydls is None:
        ydls = _tl.ydls = {}
    error: Optional[Exception] = None
    info: dict = {}
    for client in CLIENTS:
        key = (sel, client)
        y = ydls.get(key)
        if y is None:
            args: dict[str, Any] = {"skip": ["dash", "hls", "translated_subs"]}
            if client:
                args["player_client"] = list(client)
            y = ydls[key] = yt_dlp.YoutubeDL({**_ydl_base(), "format": sel, "extractor_args": {"youtube": args}})
        try:
            info = y.extract_info(f"https://www.youtube.com/watch?v={video_id}", download=False) or {}
        except Exception as e:
            ydls.pop(key, None)   # a failed instance is not reused
            error = e
            continue
        url, headers = url_of(info)
        if url and _probe(url, headers):
            return info
        logger.info("youtube %s: %s URL refused, trying the next client", video_id, client[0] if client else "default")
    if error is not None:
        raise error
    raise YoutubeError("STREAM refused the stream.", 502, "upstream_error")


def _resolve_raw(video_id: str, fmt: str) -> dict:
    """Best audio-only format for `fmt` ("m4a" | "opus" | "any"). Returns the info dict of
    the chosen format plus title/channel/duration."""
    sel = {"m4a": "bestaudio[ext=m4a]/bestaudio", "opus": "bestaudio[ext=webm]/bestaudio"}.get(fmt, "bestaudio")
    return _extract(video_id, sel, lambda i: (i.get("url"), i.get("http_headers")))


_tl = threading.local()


async def _fetch_chunk(url: str, headers: dict, start: int, end: int) -> bytes:
    import httpx
    h = dict(headers or {})
    h["Range"] = f"bytes={start}-{end}"
    async with httpx.AsyncClient(timeout=30, follow_redirects=True) as c:
        r = await c.get(url, headers=h)
    if r.status_code in (403, 404, 410):
        raise UpstreamExpired(str(r.status_code))
    if r.status_code not in (200, 206):
        raise YoutubeError(f"Upstream answered {r.status_code}.", 502, "upstream_error")
    return r.content


# ── Search ───────────────────────────────────────────────────────────────────

_search_cache: dict[tuple, tuple[float, list[dict]]] = {}
_meta: dict[str, dict] = {}


def _remember(results: list[dict]) -> None:
    if len(_meta) > 2000:
        _meta.clear()
    for r in results:
        _meta[r["id"]] = r


async def search(q: str, limit: int = 20) -> list[dict]:
    q = " ".join((q or "").split())
    if not q:
        return []
    limit = max(1, min(int(limit), 30))
    key = (q.lower(), limit)
    hit = _search_cache.get(key)
    now = time.time()
    if hit and now - hit[0] < SEARCH_TTL:
        return [dict(r) for r in hit[1]]
    n = min(40, limit + 12)
    batches = await asyncio.gather(
        asyncio.to_thread(_search_raw, q, n),
        asyncio.to_thread(_search_raw, f"{q} topic", 10),
        return_exceptions=True,
    )
    if isinstance(batches[0], Exception) and isinstance(batches[1], Exception):
        logger.warning("youtube search failed: %s", type(batches[0]).__name__)
        raise YoutubeError("STREAM search is unavailable right now.", 502, "youtube_unavailable")
    entries: list[dict] = []
    for b in batches:
        if not isinstance(b, Exception):
            entries += b
    # keep the plain query's order as position hint; Topic extras follow
    results = rank(entries, q, limit)
    if len(_search_cache) > 300:
        _search_cache.clear()
    _search_cache[key] = (now, results)
    _remember(results)
    return [dict(r) for r in results]


# ── Library mapping ──────────────────────────────────────────────────────────

def library_track_for(video_id: str) -> Optional[str]:
    import database as nova_db
    with connect() as conn:
        row = conn.execute("SELECT track_id FROM v1_yt_map WHERE video_id=?", (video_id,)).fetchone()
    if row and nova_db.get_track(row["track_id"]):
        return row["track_id"]
    return None


def map_video(video_id: str, track_id: str) -> None:
    from datetime import datetime, timezone
    with connect() as conn:
        conn.execute(
            "INSERT INTO v1_yt_map(video_id,track_id,created_at) VALUES(?,?,?) "
            "ON CONFLICT(video_id) DO UPDATE SET track_id=excluded.track_id",
            (video_id, track_id, datetime.now(timezone.utc).isoformat()),
        )


@uploads.as_anybody()     # what comes from outside is never taken for a song that is not public
def _library_index() -> dict[tuple[str, str], list[tuple[str, int]]]:
    import database as nova_db
    idx: dict[tuple[str, str], list[tuple[str, int]]] = {}
    for t in nova_db.get_all_tracks():
        for a in re.split(r"\s*,\s*", t.get("artist") or ""):
            idx.setdefault((_norm(a), _norm(clean_title(t.get("title") or ""))), []).append((t["id"], t.get("duration") or 0))
    return idx


def find_in_library(results: list[dict]) -> dict[str, Optional[str]]:
    """video id -> library track id (explicit map, else same artist + title + duration within 4 s)."""
    out: dict[str, Optional[str]] = {}
    idx: Optional[dict] = None
    for r in results:
        tid = library_track_for(r["id"])
        if not tid:
            if idx is None:
                idx = _library_index()
            dur = round(r["durationMs"] / 1000)
            for tid2, d in idx.get((_norm(r["artist"]), _norm(r["title"])), []):
                if abs((d or 0) - dur) <= 4:
                    tid = tid2
                    break
        out[r["id"]] = tid
    return out


# ── Usage limits ─────────────────────────────────────────────────────────────

def usage_count(user_id: str, kind: str, window_s: int) -> int:
    with connect() as conn:
        return conn.execute(
            "SELECT COUNT(*) FROM v1_yt_usage WHERE user_id=? AND kind=? AND at>?",
            (user_id, kind, int(time.time()) - window_s),
        ).fetchone()[0]


def usage_hit(user_id: str, kind: str, limit: int, window_s: int) -> None:
    """Counts one use or raises a 429 YoutubeError."""
    if usage_count(user_id, kind, window_s) >= limit:
        raise YoutubeError("STREAM usage limit reached. Try again later.", 429, "rate_limited")
    with connect() as conn:
        conn.execute("INSERT INTO v1_yt_usage(user_id,kind,at) VALUES(?,?,?)", (user_id, kind, int(time.time())))
        if time.time() % 50 < 1:
            conn.execute("DELETE FROM v1_yt_usage WHERE at<?", (int(time.time()) - 2 * 86400,))


# ── Resolving ────────────────────────────────────────────────────────────────

class Resolved:
    def __init__(self, url: str, headers: dict, size: int, ext: str, expires: float, meta: dict):
        self.url, self.headers, self.size, self.ext, self.expires, self.meta = url, headers, size, ext, expires, meta

    @property
    def mime(self) -> str:
        return {"m4a": "audio/mp4", "mp4": "audio/mp4", "webm": "audio/webm", "opus": "audio/ogg; codecs=opus"}.get(self.ext, "audio/mp4")


_resolved: dict[tuple[str, str], Resolved] = {}
_locks: dict[tuple[str, str], asyncio.Lock] = {}


def _from_info(info: dict) -> Resolved:
    url = info.get("url") or ""
    if not url:
        raise YoutubeError("Could not resolve the audio of this video.", 502, "unresolvable")
    q = parse_qs(urlparse(url).query)
    size = 0
    for cand in (q.get("clen", [None])[0], info.get("filesize"), info.get("filesize_approx")):
        try:
            size = int(cand) if cand else 0
        except (TypeError, ValueError):
            size = 0
        if size:
            break
    if not size:
        raise YoutubeError("Audio size unknown.", 502, "unresolvable")
    try:
        exp = float(q.get("expire", [0])[0])
    except ValueError:
        exp = 0
    expires = min(exp or time.time() + 5 * 3600, time.time() + 5 * 3600) - RESOLVE_MARGIN
    ext = (info.get("ext") or "m4a").lower()
    dur = info.get("duration") or 0
    channel = info.get("channel") or info.get("uploader") or ""
    artist, title = parse_artist_title(info.get("title") or "", channel)
    meta = {
        "id": info.get("id") or "",
        "title": title, "artist": artist, "durationMs": int(dur * 1000),
        "thumbnail": info.get("thumbnail") or "",
        "isOfficial": is_official(info.get("title") or "", channel, artist, bool(info.get("channel_is_verified"))),
    }
    return Resolved(url, dict(info.get("http_headers") or {}), size, ext, expires, meta)


async def resolve(video_id: str, fmt: str = "m4a", force: bool = False) -> Resolved:
    if not VIDEO_ID_RE.match(video_id):
        raise YoutubeError("Invalid video id.", 400, "bad_request")
    key = (video_id, fmt)
    lock = _locks.setdefault(key, asyncio.Lock())
    async with lock:
        cur = _resolved.get(key)
        if cur and not force and cur.expires > time.time():
            return cur
        try:
            info = await asyncio.to_thread(_resolve_raw, video_id, fmt)
        except YoutubeError:
            raise
        except Exception as e:  # yt-dlp DownloadError & friends
            err = refusal(e)
            logger.warning("resolve %s failed: %s", video_id, err.code)
            _refuse(video_id, err)
            raise err from None
        _refused.pop(video_id, None)
        r = _from_info(info)
        if not r.meta["id"]:
            r.meta["id"] = video_id
        if len(_resolved) > 500:
            _resolved.clear()
        _resolved[key] = r
        _remember([{**r.meta, "id": video_id}])
        return r


# ── Refused videos: say why, and play another upload of the same song ────────
# Some uploads are never served to this server (age limit, "confirm you're not a bot", removed). The refusal is
# remembered for a while so the player's retry gets the reason at once instead of asking YouTube again, and one
# other upload of the same song (same artist, same title, about the same length) is tried in its place.

REFUSED_TTL = {"yt_age": 24 * 3600, "yt_blocked": 600}   # anything else may be a passing failure: 60 s
SUBSTITUTE_TTL = 6 * 3600
SAME_SONG_S = 4
_refused: dict[str, tuple[float, YoutubeError]] = {}
_substitutes: dict[str, tuple[float, str]] = {}


def refusal(e: Exception) -> YoutubeError:
    """What yt-dlp's error means for the listener."""
    text = str(e).lower()
    if "confirm your age" in text or "age-restricted" in text or "inappropriate for some users" in text:
        return YoutubeError("STREAM asks for an age check on this video.", 502, "yt_age")
    if "not a bot" in text or "429" in text or "too many requests" in text:
        return YoutubeError("STREAM is refusing this video right now.", 502, "yt_blocked")
    return YoutubeError("This video cannot be played (unavailable or restricted).", 502, "unresolvable")


def _refuse(video_id: str, err: YoutubeError) -> None:
    if len(_refused) > 500:
        _refused.clear()
    _refused[video_id] = (time.time() + REFUSED_TTL.get(err.code, 60), err)


def refused(video_id: str) -> Optional[YoutubeError]:
    """Why this video was refused a moment ago, if it was."""
    hit = _refused.get(video_id)
    return hit[1] if hit and hit[0] > time.time() else None


def substitute_for(video_id: str) -> Optional[str]:
    hit = _substitutes.get(video_id)
    return hit[1] if hit and hit[0] > time.time() else None


async def find_substitute(video_id: str) -> Optional[str]:
    """Another upload of the song of a refused video, not refused itself."""
    meta = _meta.get(video_id)
    if not meta or not meta.get("artist") or not meta.get("title") or not meta.get("durationMs"):
        return None
    try:
        found = await search(f"{meta['artist']} {meta['title']}", 10)
    except YoutubeError:
        return None
    for r in found:
        if (r["id"] != video_id and not refused(r["id"])
                and _norm(r["artist"]) == _norm(meta["artist"]) and _norm(r["title"]) == _norm(meta["title"])
                and abs(r["durationMs"] - meta["durationMs"]) <= SAME_SONG_S * 1000):
            return r["id"]
    return None


async def resolve_playable(video_id: str, fmt: str = "m4a", starting: bool = True) -> tuple[str, Resolved]:
    """(id really played, its audio). A refused video is replaced by one other upload of the same song, but only
    when the audio is `starting`: bytes of two different files must never be mixed."""
    other = substitute_for(video_id)
    if other:
        try:
            return other, await resolve(other, fmt)
        except YoutubeError:
            _substitutes.pop(video_id, None)
    err = refused(video_id)
    if not err:
        try:
            return video_id, await resolve(video_id, fmt)
        except YoutubeError as e:
            if not refused(video_id):
                raise
            err = e
    if starting and not other:
        other = await find_substitute(video_id)
        if other:
            try:
                r = await resolve(other, fmt)
            except YoutubeError:
                raise err from None
            if len(_substitutes) > 500:
                _substitutes.clear()
            _substitutes[video_id] = (time.time() + SUBSTITUTE_TTL, other)
            logger.info("youtube %s refused (%s): playing %s instead", video_id, err.code, other)
            return other, r
    raise err


# ── Video (watch the clip while the audio keeps playing) ─────────────────────
# The app plays a muted <video> that follows the audio clock, so only VIDEO-ONLY renditions are needed:
# YouTube's adaptive H.264 MP4 streams (avc1 plays everywhere: Chromium/Electron, Android WebView, Safari/iOS).
# Like the audio they are proxied (googlevideo URLs are bound to the server's IP) and re-resolved on expiry.

VIDEO_HEIGHTS = (144, 240, 360, 480, 720, 1080)


class VideoRendition:
    def __init__(self, url: str, headers: dict, size: int, height: int, fps: int, bitrate: int, expires: float):
        self.url, self.headers, self.size = url, headers, size
        self.height, self.fps, self.bitrate, self.expires = height, fps, bitrate, expires

    mime = "video/mp4"


_videos: dict[str, list[VideoRendition]] = {}


def _url_expiry(url: str) -> float:
    try:
        exp = float(parse_qs(urlparse(url).query).get("expire", [0])[0])
    except ValueError:
        exp = 0
    return min(exp or time.time() + 5 * 3600, time.time() + 5 * 3600) - RESOLVE_MARGIN


def pick_renditions(formats: list[dict]) -> list[VideoRendition]:
    """One video-only H.264 MP4 rendition per standard height (the highest bitrate, at most 30 fps unless
    only a 60 fps one exists), sorted by height. Muxed (audio+video) and DASH/HLS formats are ignored."""
    best: dict[int, tuple[tuple, VideoRendition]] = {}
    for f in formats or []:
        url = f.get("url") or ""
        if not url or (f.get("protocol") or "https") not in ("https", "http"):
            continue
        if not str(f.get("vcodec") or "").startswith("avc1") or (f.get("acodec") or "none") != "none":
            continue
        if (f.get("ext") or "") != "mp4":
            continue
        h = int(f.get("height") or 0)
        if h not in VIDEO_HEIGHTS:
            continue
        size = 0
        for cand in (parse_qs(urlparse(url).query).get("clen", [None])[0], f.get("filesize"), f.get("filesize_approx")):
            try:
                size = int(cand) if cand else 0
            except (TypeError, ValueError):
                size = 0
            if size:
                break
        if not size:
            continue
        fps = int(f.get("fps") or 30)
        tbr = int(f.get("tbr") or 0)
        r = VideoRendition(url, dict(f.get("http_headers") or {}), size, h, fps, tbr, _url_expiry(url))
        rank = (fps <= 30, tbr)
        if h not in best or rank > best[h][0]:
            best[h] = (rank, r)
    return [best[h][1] for h in sorted(best)]


def _resolve_video_raw(video_id: str) -> dict:
    def url_of(info: dict) -> tuple[Optional[str], Optional[dict]]:
        r = pick_renditions(info.get("formats") or [])
        return (r[0].url, r[0].headers) if r else (None, None)
    # "bestvideo/best": a selection that always matches; only info["formats"] is used.
    return _extract(video_id, "bestvideo/best", url_of)


async def resolve_video(video_id: str, force: bool = False) -> list[VideoRendition]:
    """Video-only renditions of a YouTube video (cached until the first one expires)."""
    if not VIDEO_ID_RE.match(video_id):
        raise YoutubeError("Invalid video id.", 400, "bad_request")
    lock = _locks.setdefault((video_id, "video"), asyncio.Lock())
    async with lock:
        cur = _videos.get(video_id)
        if cur and not force and min(r.expires for r in cur) > time.time():
            return cur
        try:
            info = await asyncio.to_thread(_resolve_video_raw, video_id)
        except YoutubeError:
            raise
        except Exception as e:  # yt-dlp DownloadError & friends
            logger.warning("video resolve %s failed: %s", video_id, type(e).__name__)
            raise YoutubeError("This video cannot be played (unavailable or restricted).", 502, "unresolvable") from None
        rends = pick_renditions(info.get("formats") or [])
        if len(_videos) > 200:
            _videos.clear()
        _videos[video_id] = rends
        return rends


async def video_rendition(video_id: str, height: int, force: bool = False) -> VideoRendition:
    for r in await resolve_video(video_id, force=force):
        if r.height == height:
            return r
    raise YoutubeError("This video quality is not available.", 404, "not_found")


# ── Warm-up: resolve likely picks ahead of the tap ───────────────────────────
# Resolving a video (yt-dlp extraction) is most of the ~2.7 s before the first byte. After a search the
# first results are resolved in the background (3 at a time) so a tap on one starts in well under a second.
# Only the stream URL is resolved here: no audio is downloaded until the user actually plays it.

WARM_TOP = 5
WARM_ENABLED = True   # tests switch it off unless they exercise it
_warming: set[str] = set()
_warm_sem: Optional[asyncio.Semaphore] = None


def _is_warm(video_id: str, fmt: str) -> bool:
    cur = _resolved.get((video_id, fmt))
    if cur and cur.expires > time.time() + 120:
        return True
    d = Path(config.YT_CACHE_DIR)
    return any((d / f"{video_id}.{e}").exists() for e in ("m4a", "webm", "mp4", "opus"))


async def _warm_one(video_id: str, fmt: str) -> None:
    global _warm_sem
    if _warm_sem is None:
        _warm_sem = asyncio.Semaphore(3)
    try:
        async with _warm_sem:
            if not _is_warm(video_id, fmt) and not refused(video_id):
                await resolve(video_id, fmt)
    except Exception as e:  # best effort: the real request resolves again and reports errors
        logger.debug("warm %s skipped: %s", video_id, type(e).__name__)
    finally:
        _warming.discard(video_id)


def warm(video_ids, fmt: str = "m4a", limit: int = WARM_TOP) -> int:
    """Schedules background resolves of up to `limit` ids. Returns how many were scheduled."""
    n = 0
    if not WARM_ENABLED:
        return 0
    try:
        loop = asyncio.get_running_loop()
    except RuntimeError:
        return 0
    for vid in list(video_ids)[: max(0, limit)]:
        if not isinstance(vid, str) or not VIDEO_ID_RE.match(vid) or vid in _warming or _is_warm(vid, fmt):
            continue
        _warming.add(vid)
        loop.create_task(_warm_one(vid, fmt))
        n += 1
    return n


def meta_for(video_id: str) -> Optional[dict]:
    return _meta.get(video_id)


# ── Disk cache (LRU by last access) ──────────────────────────────────────────

def cache_dir() -> Path:
    p = Path(config.YT_CACHE_DIR)
    p.mkdir(parents=True, exist_ok=True)
    return p


def cache_path(video_id: str, ext: str) -> Path:
    return cache_dir() / f"{video_id}.{ext}"


def cached_file(video_id: str) -> Optional[Path]:
    """Complete cached audio of a video (any ext); touches it (LRU)."""
    d = Path(config.YT_CACHE_DIR)
    if not d.is_dir():
        return None
    for p in d.glob(f"{video_id}.*"):
        if p.suffix not in (".m4a", ".webm", ".mp4", ".opus"):
            continue
        try:
            os.utime(p)
        except OSError:
            pass
        return p
    return None


def evict(max_bytes: Optional[int] = None) -> int:
    """Deletes the least recently used cached audio until the cache fits. Returns files removed."""
    limit = int(config.YT_CACHE_GB * 1024 ** 3) if max_bytes is None else max_bytes
    d = Path(config.YT_CACHE_DIR)
    if not d.is_dir():
        return 0
    files = []
    for p in d.iterdir():
        if p.is_file() and p.suffix != ".part":
            try:
                st = p.stat()
                files.append((st.st_mtime, st.st_size, p))
            except OSError:
                pass
    total = sum(s for _m, s, _p in files)
    removed = 0
    for _m, s, p in sorted(files):
        if total <= limit:
            break
        try:
            p.unlink()
            total -= s
            removed += 1
        except OSError:
            pass
    return removed


_filling: set[str] = set()


async def _fill_cache(video_id: str, fmt: str) -> None:
    """Downloads the whole audio into the cache in the background (once per video)."""
    if video_id in _filling or cached_file(video_id):
        return
    _filling.add(video_id)
    part = cache_path(video_id, "part")
    try:
        r = await resolve(video_id, fmt)
        pos = 0
        with open(part, "wb") as f:
            while pos < r.size:
                end = min(pos + CHUNKS[-1], r.size) - 1
                try:
                    data = await _fetch_chunk(r.url, r.headers, pos, end)
                except UpstreamExpired:
                    r = await resolve(video_id, fmt, force=True)
                    data = await _fetch_chunk(r.url, r.headers, pos, end)
                if not data:
                    raise YoutubeError("Empty chunk.", 502)
                f.write(data)
                pos += len(data)
        os.replace(part, cache_path(video_id, r.ext))
        await asyncio.to_thread(evict)
    except Exception as e:
        logger.info("cache fill of %s aborted: %s", video_id, type(e).__name__)
        try:
            part.unlink()
        except OSError:
            pass
    finally:
        _filling.discard(video_id)


def start_cache_fill(video_id: str, fmt: str) -> None:
    if video_id not in _filling and not cached_file(video_id):
        asyncio.get_running_loop().create_task(_fill_cache(video_id, fmt))


# ── Proxy ────────────────────────────────────────────────────────────────────

async def proxy_range(video_id: str, fmt: str, r: Any, start: int, end: int,
                      refresh: Optional[Any] = None) -> tuple[bytes, AsyncIterator[bytes]]:
    """(first chunk, async iterator of the rest) for bytes start..end inclusive. The first chunk is
    fetched eagerly so an expired URL is re-resolved BEFORE response headers go out. `r` is a Resolved
    (audio) or a VideoRendition; `refresh()` re-resolves it (default: the audio of `fmt`)."""
    state = {"r": r}

    async def fetch(a: int, b: int) -> bytes:
        for attempt in (0, 1):
            cur = state["r"]
            try:
                return await _fetch_chunk(cur.url, cur.headers, a, b)
            except UpstreamExpired:
                if attempt:
                    raise YoutubeError("STREAM refused the stream.", 502, "upstream_error") from None
                state["r"] = await (refresh() if refresh else resolve(video_id, fmt, force=True))
        raise AssertionError

    def span(pos: int, i: int) -> int:
        return min(pos + CHUNKS[min(i, len(CHUNKS) - 1)] - 1, end)

    first_end = span(start, 0)
    first = await fetch(start, first_end)

    async def rest() -> AsyncIterator[bytes]:
        pos, i = start + len(first), 1
        while pos <= end:
            data = await fetch(pos, span(pos, i))
            if not data:
                return
            pos += len(data)
            i += 1
            yield data
    return first, rest()


def is_apple(ua: str) -> bool:
    ua = ua or ""
    return bool(re.search(r"iPhone|iPad|iPod|Macintosh|CFNetwork", ua)) and "Chrome" not in ua and "Chromium" not in ua


def choose_fmt(requested: Optional[str], ua: str) -> str:
    """m4a is playable everywhere (ExoPlayer, Safari/iOS, Chromecast, browsers); opus only on request."""
    if requested in ("m4a", "opus"):
        return requested
    return "m4a"


async def transcode_aac(url: str, headers: dict) -> AsyncIterator[bytes]:
    """webm/opus -> AAC (ADTS) through ffmpeg, for Apple clients when no m4a exists. Not seekable."""
    args = ["ffmpeg", "-nostdin", "-loglevel", "error"]
    ua = (headers or {}).get("User-Agent")
    if ua:
        args += ["-user_agent", ua]
    args += ["-i", url, "-vn", "-c:a", "aac", "-b:a", "160k", "-f", "adts", "pipe:1"]
    p = await asyncio.create_subprocess_exec(*args, stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
    try:
        while True:
            data = await p.stdout.read(64 * 1024)
            if not data:
                break
            yield data
    finally:
        if p.returncode is None:
            p.kill()
        await p.wait()


# ── Square artwork ───────────────────────────────────────────────────────────

def square_art(video_id: str, size: int) -> Optional[Path]:
    """Center-cropped square JPEG of the video thumbnail, cached on disk. None when unavailable."""
    size = 300 if size <= 300 else 640
    out = cache_dir() / f"{video_id}.{size}.jpg"
    if out.exists():
        return out
    try:
        import io
        import requests
        from PIL import Image
        data = None
        for name in ("maxresdefault", "hqdefault"):
            resp = requests.get(f"https://i.ytimg.com/vi/{video_id}/{name}.jpg", timeout=10)
            if resp.status_code == 200 and len(resp.content) > 2000:
                data = resp.content
                break
        if not data:
            return None
        im = Image.open(io.BytesIO(data)).convert("RGB")
        w, h = im.size
        side = min(w, h)
        im = im.crop(((w - side) // 2, (h - side) // 2, (w + side) // 2, (h + side) // 2)).resize((size, size))
        tmp = out.with_suffix(".tmp")
        im.save(tmp, format="JPEG", quality=85)
        os.replace(tmp, out)
        return out
    except Exception as e:
        logger.info("art for %s failed: %s", video_id, type(e).__name__)
        return None
