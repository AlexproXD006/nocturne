"""A few seconds of a song, to share: the audio with its cover (MP3), or under the lyric video the app has drawn (MP4).

POST /v1/tracks/{id}/snippets?format=mp3&start=&seconds=              -> {url, filename, mimeType, sizeBytes}
POST /v1/tracks/{id}/snippets?format=mp4&start=&seconds=&fps=&codec=  the picture as the body: raw H.264 (Annex B)
                                                                      or, where the device can't make it, VP8 (IVF)
POST /v1/tracks/{id}/snippets/video  {start, seconds, title, artist, lines}  the same MP4, with the picture drawn here
                                                                      (clip_render.py; 503 render_unavailable if it can't)
GET  /v1/media/snippet/{name}?sig=&exp=                               the file as an attachment (signed, CORS)

The files live for an hour in ``<MUSIC_ROOT>/.exports/snippets``.
"""
from __future__ import annotations

import asyncio
import gzip
import json
import logging
import os
import re
import secrets
import subprocess
import time
from pathlib import Path
from typing import Literal, Optional
from urllib.parse import quote

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse

from pydantic import BaseModel, Field

from . import clip_render, config, pulse, routes_youtube, youtube as yt
from .registration import require_trusted
from .routes_download import _err, _track, exports_dir, filename_for
from .signing import _sign, verify_media_url

logger = logging.getLogger("nocturne")
router = APIRouter(tags=["snippets"])

MAX_SECONDS = 60
MAX_VIDEO_BYTES = 80 * 1024 * 1024
MAX_SIDE = 1920
KEEP_S = 3600
FADE_IN_S, FADE_OUT_S = 0.15, 0.5
YT_WAIT_S = 25
_NAME = re.compile(r"^[0-9a-f]{32}\.(mp3|mp4)$")
_MIME = {".mp3": "audio/mpeg", ".mp4": "video/mp4"}
_work = asyncio.Semaphore(2)


def snippets_dir() -> Path:
    return exports_dir() / "snippets"


def _prune(folder: Path) -> None:
    for f in folder.iterdir():
        try:
            if time.time() - f.stat().st_mtime > KEEP_S:
                f.unlink()
        except OSError:
            pass


async def _source(track_id: str, account: dict) -> dict:
    """{file_path, title, artist} of a song of the library, or of one from YouTube once it is in the cache."""
    if not track_id.startswith("yt:"):
        return await run_in_threadpool(_track, track_id)
    routes_youtube._check_allowed(account)
    video = routes_youtube._vid(track_id[3:])
    try:
        meta = yt.meta_for(video) or (await yt.resolve(video)).meta
    except yt.YoutubeError as error:
        raise routes_youtube._yt_err(error) from None
    yt.start_cache_fill(video, "m4a")
    deadline = time.monotonic() + YT_WAIT_S
    while not (path := await run_in_threadpool(yt.cached_file, video)):
        if time.monotonic() > deadline:
            raise _err(503, "The song is not ready yet. Try again in a moment.", "not_ready")
        await asyncio.sleep(0.5)
    art = await run_in_threadpool(yt.square_art, video, 640)
    return {"file_path": str(path), "cover_path": art and str(art), "title": meta.get("title"), "artist": meta.get("artist")}


async def _receive(request: Request, dest: Path) -> None:
    size = 0
    with open(dest, "wb") as out:
        async for chunk in request.stream():
            size += len(chunk)
            if size > MAX_VIDEO_BYTES:
                raise _err(413, "The video is too large.", "too_large")
            await run_in_threadpool(out.write, chunk)
    if not size:
        raise _err(400, "The video is empty.", "bad_video")


def _run(cmd: list[str], timeout: float) -> subprocess.CompletedProcess:
    return subprocess.run(["nice", "-n", "10", *cmd], capture_output=True, timeout=timeout)


def _probe(video: Path, demuxer: str) -> Optional[dict]:
    """The picture stream, with its packets counted; None when it is not what it says it is."""
    p = _run(["ffprobe", "-v", "error", "-protocol_whitelist", "file", "-f", demuxer, "-count_packets",
              "-select_streams", "v:0", "-show_entries", "stream=codec_name,width,height,has_b_frames,nb_read_packets",
              "-of", "json", str(video)], 60)
    try:
        return json.loads(p.stdout)["streams"][0]
    except (ValueError, KeyError, IndexError):
        return None


def _covers(source: dict) -> list[str]:
    """Pictures for the audio, best first: the cover, the one inside the song's file, and Nocturne's own."""
    return [p for p in (source.get("cover_path"), source["file_path"], os.path.join(config.WEB_DIR, "icon-512.png"))
            if p and os.path.isfile(p)]


def _add_cover(audio: Path, out: Path, source: dict) -> None:
    for picture in _covers(source):
        p = _run(["ffmpeg", "-v", "error", "-nostdin", "-y", "-i", str(audio), "-i", picture, "-map", "0:a:0", "-map", "1:v:0",
                  "-c:a", "copy", "-c:v", "mjpeg", "-q:v", "3", "-pix_fmt", "yuvj420p",
                  "-vf", "crop='min(iw,ih)':'min(iw,ih)',scale='min(1000,iw)':-1", "-disposition:v", "attached_pic",
                  "-metadata:s:v", "title=Album cover", "-metadata:s:v", "comment=Cover (front)",
                  "-id3v2_version", "3", str(out)], 60)
        if p.returncode == 0 and out.is_file() and out.stat().st_size > audio.stat().st_size:
            return
    os.replace(audio, out)


def _make(source: dict, out: Path, start: float, seconds: float, video: Optional[Path], codec: str, fps: int) -> None:
    fade = (f"afade=t=in:d={FADE_IN_S},afade=t=out:st={max(0.0, seconds - FADE_OUT_S):.3f}:d={FADE_OUT_S},"
            f"apad=whole_dur={seconds:.3f}")
    cmd = ["ffmpeg", "-v", "error", "-nostdin", "-y"]
    if video:
        demuxer, name = ("h264", "h264") if codec == "h264" else ("ivf", "vp8")
        info = _probe(video, demuxer)
        frames = int((info or {}).get("nb_read_packets") or 0)
        if (not info or info.get("codec_name") != name or not 0 < max(info["width"], info["height"]) <= MAX_SIDE
                or abs(frames - seconds * fps) > 2):
            raise _err(400, "The video could not be read.", "bad_video")
        cmd += ["-protocol_whitelist", "file", "-f", demuxer, "-framerate", str(fps)] if name == "h264" else \
               ["-protocol_whitelist", "file", "-f", demuxer]
        cmd += ["-i", str(video)]
    cmd += ["-ss", f"{start:.3f}", "-t", f"{seconds:.3f}", "-i", source["file_path"]]
    if video:
        cmd += ["-map", "0:v:0", "-map", "1:a:0"]
        # The device's own picture goes in as it is; only what phones may not play is encoded again.
        # One frame each 1/fps, whatever speed the encoder wrote inside the picture: several write another one.
        at = f"N/({fps}*TB)"
        cmd += ["-c:v", "copy", "-bsf:v", f"setts=pts={at}:dts={at}:duration=1/({fps}*TB)"] \
            if codec == "h264" and not info.get("has_b_frames") else \
            ["-vf", f"setpts={at}", "-r", str(fps), "-c:v", "libx264", "-preset", "veryfast", "-crf", "19",
             "-pix_fmt", "yuv420p", "-threads", "4"]
        cmd += ["-c:a", "aac", "-b:a", "192k", "-movflags", "+faststart",
                "-video_track_timescale", str(fps * 1000)]
    else:
        cmd += ["-map", "0:a:0", "-c:a", "libmp3lame", "-b:a", "320k", "-id3v2_version", "3"]
    cmd += ["-af", fade, "-ac", "2", "-ar", "48000", "-t", f"{seconds:.3f}", "-map_metadata", "-1", "-map_chapters", "-1"]
    for key in ("title", "artist"):
        if source.get(key):
            cmd += ["-metadata", f"{key}={source[key]}"]
    p = _run([*cmd, str(out)], 180)
    if p.returncode != 0 or not out.is_file():
        logger.warning("snippet: ffmpeg failed: %s", p.stderr[-200:])
        raise _err(502, "The clip could not be made.", "convert_failed")


@router.post("/tracks/{track_id}/snippets", status_code=201)
async def create(track_id: str, request: Request, format: Literal["mp3", "mp4"] = "mp3",
                 start: float = Query(..., ge=0, le=36000, allow_inf_nan=False),
                 seconds: float = Query(..., ge=0.5, le=MAX_SECONDS, allow_inf_nan=False),
                 fps: int = Query(30, ge=10, le=60), codec: Literal["h264", "vp8"] = "h264",
                 account: dict = Depends(require_trusted)):
    source = await _source(track_id, account)
    key, out, tmp = await _place(format)
    video = out.with_name(f".{key}.{codec}") if format == "mp4" else None
    try:
        if video:
            await _receive(request, video)
        async with _work:
            await run_in_threadpool(_make, source, tmp, start, seconds, video, codec, fps)
            if video:
                os.replace(tmp, out)
            else:
                await run_in_threadpool(_add_cover, tmp, out, source)
    except subprocess.TimeoutExpired:
        raise _err(504, "The clip took too long to make.", "convert_failed") from None
    finally:
        for f in (video, tmp):
            if f:
                f.unlink(missing_ok=True)
    return _answer(source, out)


class ClipWord(BaseModel):
    text: str = Field(max_length=100)
    start: float = Field(allow_inf_nan=False)
    end: float = Field(allow_inf_nan=False)


class ClipLine(BaseModel):
    text: str = Field(max_length=500)
    start: float = Field(allow_inf_nan=False)
    words: Optional[list[ClipWord]] = Field(None, max_length=200)
    background: Optional[str] = Field(None, max_length=500)
    right: bool = False


class ClipBody(BaseModel):
    start: float = Field(ge=0, le=36000, allow_inf_nan=False)
    seconds: float = Field(ge=0.5, le=MAX_SECONDS, allow_inf_nan=False)
    title: str = Field(max_length=300)
    artist: str = Field("", max_length=500)
    lines: list[ClipLine] = Field(min_length=1, max_length=100)


def _pulse_of(source: dict) -> Optional[dict]:
    try:
        return json.loads(gzip.decompress(pulse.build(source["file_path"]))) if pulse.available() else None
    except Exception as error:  # the video is as good without the beat
        logger.info("snippet: no pulse map: %s", type(error).__name__)
        return None


@router.post("/tracks/{track_id}/snippets/video", status_code=201)
async def create_video(track_id: str, body: ClipBody, account: dict = Depends(require_trusted)):
    if not clip_render.available():
        raise _err(503, "This server can't draw videos.", "render_unavailable")
    source = await _source(track_id, account)
    key, out, tmp = await _place("mp4")
    video = out.with_name(f".{key}.raw")
    try:
        job = {**body.model_dump(exclude_none=True), "pulse": await run_in_threadpool(_pulse_of, source)}
        codec, fps = await run_in_threadpool(clip_render.render, job, source.get("cover_path"), video)
        async with _work:
            await run_in_threadpool(_make, source, tmp, body.start, body.seconds, video, codec, fps)
        os.replace(tmp, out)
    except clip_render.Unavailable as error:
        logger.warning("snippet: the video was not drawn: %s", error)
        raise _err(503, "The video could not be drawn here.", "render_unavailable") from None
    except subprocess.TimeoutExpired:
        raise _err(504, "The clip took too long to make.", "convert_failed") from None
    finally:
        video.unlink(missing_ok=True)
        tmp.unlink(missing_ok=True)
    return _answer(source, out)


async def _place(format: str) -> tuple[str, Path, Path]:
    """A new name, where the file will be, and where it is made."""
    folder = snippets_dir()
    folder.mkdir(parents=True, exist_ok=True)
    await run_in_threadpool(_prune, folder)
    key = secrets.token_hex(16)
    return key, folder / f"{key}.{format}", folder / f".{key}.part.{format}"


def _answer(source: dict, out: Path) -> dict:
    path, exp = f"/v1/media/snippet/{out.name}", int(time.time()) + KEEP_S
    name = filename_for(source, out.suffix)
    return {"url": f"{config.PUBLIC_URL}{path}?sig={_sign(config.MEDIA_SECRET, path, exp)}&exp={exp}&name={quote(name)}",
            "filename": name, "mimeType": _MIME[out.suffix], "sizeBytes": out.stat().st_size}


@router.get("/media/snippet/{name}")
async def file(name: str, sig: str = Query(...), exp: str = Query(...), saved_as: str = Query("", alias="name", max_length=300)):
    if not _NAME.match(name) or not verify_media_url(f"/v1/media/snippet/{name}", sig, exp):
        raise _err(403, "Invalid or expired URL.", "forbidden")
    path = snippets_dir() / name
    if not path.is_file():
        raise HTTPException(404, detail={"message": "The clip is gone. Make it again.", "code": "not_found"})
    clean = re.sub(r'[\x00-\x1f"\\/]', "_", saved_as) or name
    ascii_name = clean.encode("ascii", "replace").decode().replace("?", "_")
    return FileResponse(path, media_type=_MIME[path.suffix], headers={
        "Content-Disposition": f"attachment; filename=\"{ascii_name}\"; filename*=UTF-8''{quote(clean)}",
        "Cache-Control": "private, no-store",
        "Access-Control-Allow-Origin": "*",
    })
