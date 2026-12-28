"""Save a song to the client device as a file.

GET /v1/tracks/{id}/download?format=mp3|original   -> {url, filename, format, mimeType}   (any signed-in user)
GET /v1/media/download/{id}?format=&sig=&exp=      -> the file as an attachment (signed, CORS)

``original`` is the library file byte for byte. ``mp3`` is the same file when it already is an MP3, otherwise a
320 kbps MP3 made once with ffmpeg (title / artist / album / cover written as ID3v2.3) and cached under
``<MUSIC_ROOT>/.exports`` (a dot-folder: the library scanners skip it), trimmed LRU to ``EXPORTS_MAX_BYTES``.
"""
from __future__ import annotations

import logging
import os
import secrets
import subprocess
import threading
import time
from pathlib import Path
from typing import Optional
from urllib.parse import quote

from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse

from . import config
from .auth import require_user
from .registration import require_trusted
from .signing import open_song, sign_song

import database as nova_db

logger = logging.getLogger("nocturne")
router = APIRouter(tags=["download"])

FORMATS = ("mp3", "original")
EXPORTS_MAX_BYTES = int(float(os.getenv("NOCTURNE_EXPORTS_MAX_GB", "3") or 3) * 1024 ** 3)
_URL_TTL = 15 * 60
_MIME = {".mp3": "audio/mpeg", ".opus": "audio/ogg", ".ogg": "audio/ogg", ".m4a": "audio/mp4", ".mp4": "audio/mp4",
         ".flac": "audio/flac", ".wav": "audio/wav", ".webm": "audio/webm", ".aac": "audio/aac"}
_convert = threading.Semaphore(2)
_locks: dict[str, threading.Lock] = {}
_locks_guard = threading.Lock()


def _err(status: int, message: str, code: str) -> HTTPException:
    return HTTPException(status_code=status, detail={"message": message, "code": code})


def exports_dir() -> Path:
    return Path(config.MUSIC_ROOT) / ".exports"


def _track(track_id: str) -> dict:
    if track_id.startswith("yt:"):
        raise _err(400, "Add the song to your library first.", "not_in_library")
    row = nova_db.get_track(track_id)
    path = (row or {}).get("file_path") or ""
    if not row or not path or not os.path.isfile(path):
        raise _err(404, "Track not found.", "not_found")
    if not os.path.realpath(path).startswith(os.path.realpath(config.MUSIC_ROOT)):
        raise _err(403, "Forbidden.", "forbidden")
    return row


def _clean(text: str, limit: int = 120) -> str:
    out = "".join("_" if c in '\\/:*?"<>|' or ord(c) < 32 else c for c in (text or "")).strip(" .")
    return out[:limit]


def filename_for(row: dict, ext: str) -> str:
    title = _clean(row.get("title") or "") or "song"
    artist = _clean((row.get("artist") or "").split(",")[0])
    base = f"{artist} - {title}" if artist and artist.lower() not in title.lower() else title
    return f"{base}{ext}"


def _is_mp3(path: str) -> bool:
    return Path(path).suffix.lower() == ".mp3"


def _lock_for(key: str) -> threading.Lock:
    with _locks_guard:
        return _locks.setdefault(key, threading.Lock())


def mp3_for(track_id: str, row: dict) -> Optional[Path]:
    """The MP3 to hand out: the library file itself, or a cached 320 kbps conversion."""
    src = row["file_path"]
    if _is_mp3(src):
        return Path(src)
    d = exports_dir()
    out = d / f"{track_id}.mp3"
    try:
        if out.is_file() and out.stat().st_mtime >= os.path.getmtime(src):
            os.utime(out)                    # LRU touch
            return out
    except OSError:
        pass
    with _lock_for(track_id):
        if out.is_file() and out.stat().st_mtime >= os.path.getmtime(src):
            return out
        d.mkdir(parents=True, exist_ok=True)
        tmp = d / f".{track_id}.{secrets.token_hex(4)}.tmp.mp3"
        cover = row.get("cover_path") or ""
        cmd = ["ffmpeg", "-v", "error", "-nostdin", "-y", "-i", src]
        has_cover = bool(cover) and os.path.isfile(cover)
        if has_cover:
            cmd += ["-i", cover, "-map", "0:a:0", "-map", "1:v:0", "-c:v", "mjpeg", "-disposition:v", "attached_pic",
                    "-metadata:s:v", "title=Album cover", "-metadata:s:v", "comment=Cover (front)"]
        else:
            cmd += ["-map", "0:a:0"]
        cmd += ["-map_metadata", "-1", "-c:a", "libmp3lame", "-b:a", "320k", "-id3v2_version", "3"]
        for key, val in (("title", row.get("title")), ("artist", row.get("artist")), ("album", row.get("album"))):
            if val:
                cmd += ["-metadata", f"{key}={val}"]
        cmd.append(str(tmp))
        with _convert:
            try:
                p = subprocess.run(cmd, capture_output=True, timeout=300)
            except Exception as e:
                tmp.unlink(missing_ok=True)
                logger.warning("download: ffmpeg failed for %s: %s", track_id, type(e).__name__)
                return None
        if p.returncode != 0 or not tmp.is_file():
            tmp.unlink(missing_ok=True)
            logger.warning("download: ffmpeg failed for %s: %s", track_id, p.stderr[-200:])
            return None
        os.replace(tmp, out)
    _evict(keep=out)
    return out


def _evict(keep: Optional[Path] = None) -> None:
    d = exports_dir()
    try:
        files = [f for f in d.iterdir() if f.is_file() and f.suffix == ".mp3" and not f.name.startswith(".")]
    except OSError:
        return
    files.sort(key=lambda f: f.stat().st_mtime)
    total = sum(f.stat().st_size for f in files)
    for f in files:
        if total <= EXPORTS_MAX_BYTES:
            break
        if keep is not None and f == keep:
            continue
        total -= f.stat().st_size
        f.unlink(missing_ok=True)


def _signed(track_id: str, fmt: str) -> str:
    path = f"/v1/media/download/{track_id}"
    return f"{config.PUBLIC_URL}{path}?format={fmt}&{sign_song(track_id, path, int(time.time()) + _URL_TTL)}"


@router.get("/tracks/{track_id}/download")
async def download_info(track_id: str, format: str = Query("mp3"), account: dict = Depends(require_trusted)):
    fmt = format if format in FORMATS else "mp3"
    row = await run_in_threadpool(_track, track_id)
    ext = ".mp3" if fmt == "mp3" else (Path(row["file_path"]).suffix.lower() or ".mp3")
    return {
        "url": _signed(track_id, fmt),
        "filename": filename_for(row, ext),
        "format": "mp3" if fmt == "mp3" else ext.lstrip("."),
        "mimeType": _MIME.get(ext, "application/octet-stream"),
        "converted": fmt == "mp3" and not _is_mp3(row["file_path"]),
    }


@router.get("/media/download/{track_id}")
async def download_file(track_id: str, format: str = Query("mp3"), sig: str = Query(...), exp: str = Query(...),
                        u: Optional[str] = Query(None, max_length=64)):
    if not open_song(f"/v1/media/download/{track_id}", sig, exp, u):
        raise _err(403, "Invalid or expired URL.", "forbidden")
    fmt = format if format in FORMATS else "mp3"
    row = await run_in_threadpool(_track, track_id)
    if fmt == "original":
        path: Optional[Path] = Path(row["file_path"])
    else:
        path = await run_in_threadpool(mp3_for, track_id, row)
    if path is None:
        raise _err(502, "The song could not be converted.", "convert_failed")
    name = filename_for(row, path.suffix.lower())
    ascii_name = name.encode("ascii", "replace").decode().replace("?", "_").replace('"', "_")
    headers = {
        "Content-Disposition": f"attachment; filename=\"{ascii_name}\"; filename*=UTF-8''{quote(name)}",
        "Cache-Control": "private, no-store",
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Expose-Headers": "Content-Disposition, Content-Length",
    }
    return FileResponse(str(path), media_type=_MIME.get(path.suffix.lower(), "application/octet-stream"), headers=headers)
