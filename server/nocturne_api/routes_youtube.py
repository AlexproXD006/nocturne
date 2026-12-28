"""
Optional YouTube streaming (off by default; see settings_store.youtube_enabled).

GET  /v1/youtube/search?q=&limit=      search (cached 10 min, rate limited)
GET  /v1/youtube/{id}                  track-shaped wire object with a fresh signed streamUrl (counts as a play)
GET  /v1/youtube/{id}/stream           signed audio proxy (Range, disk cache, re-resolve on 403)
GET  /v1/youtube/{id}/art              signed square-cropped thumbnail
POST /v1/youtube/{id}/save             "Add to library" through the download pipeline -> job
GET  /v1/youtube/jobs/{job_id}         save job progress
GET/PUT /v1/admin/settings             admin settings (youtubeStreaming)
"""
from __future__ import annotations

import asyncio
import json
import logging
import secrets
import time
from datetime import datetime, timezone
from typing import Optional
from weakref import WeakValueDictionary

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi.responses import FileResponse, StreamingResponse
from pydantic import BaseModel

from . import config, ownership, settings_store, youtube as yt
from .auth import get_account_by_id, require_user
from .db import connect
from .ids import artist_id
from .roles import require_admin
from .signing import (sign_youtube_art_url, sign_youtube_stream_url, verify_youtube_art,
                      verify_youtube_stream, sign_youtube_video_url, verify_youtube_video)

logger = logging.getLogger("nocturne.youtube")
router = APIRouter(tags=["youtube"])

_CORS = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Expose-Headers": "Content-Range, Accept-Ranges, Content-Length",
}


def _err(status: int, code: str, message: str) -> HTTPException:
    return HTTPException(status_code=status, detail={"message": message, "code": code})


def _yt_err(e: yt.YoutubeError) -> HTTPException:
    return _err(e.status, e.code, str(e))


def _check_allowed(account: dict) -> None:
    if not settings_store.youtube_enabled():
        raise _err(403, "youtube_disabled", "STREAM streaming is disabled on this server.")
    if not settings_store.can_stream_youtube(account):
        raise _err(403, "youtube_forbidden", "You are not allowed to stream from STREAM.")


async def require_youtube(account: dict = Depends(require_user)) -> dict:
    _check_allowed(account)
    return account


def _vid(video_id: str) -> str:
    if not yt.VIDEO_ID_RE.match(video_id):
        raise _err(400, "bad_request", "Invalid video id.")
    return video_id


def _artwork(vid: str) -> list[dict]:
    return [
        {"url": sign_youtube_art_url(vid, 300), "width": 300, "height": 300},
        {"url": sign_youtube_art_url(vid, 640), "width": 640, "height": 640},
    ]


def wire_track(meta: dict, user_id: str, in_library: Optional[str] = None, fmt: str = "m4a") -> dict:
    vid = meta["id"]
    url, expires = sign_youtube_stream_url(vid, user_id, fmt)
    artist = meta.get("artist") or ""
    return {
        "id": f"yt:{vid}",
        "source": "youtube",
        "youtubeId": vid,
        "title": meta.get("title") or "",
        "artists": [{"id": artist_id(artist), "name": artist}] if artist else [],
        "album": None,
        "duration": round((meta.get("durationMs") or 0) / 1000),
        "artwork": _artwork(vid),
        "liked": False,
        "streamUrl": url,
        "streamExpiresAt": expires,
        "mimeType": "audio/mp4" if fmt == "m4a" else "audio/webm",
        "isOfficial": bool(meta.get("isOfficial")),
        "inLibrary": in_library,
    }


# ── Search ───────────────────────────────────────────────────────────────────

@router.get("/youtube/search")
async def search(request: Request, q: str = Query(..., min_length=1, max_length=200), limit: int = Query(20, ge=1, le=30),
                 account: dict = Depends(require_youtube)):
    try:
        yt.usage_hit(account["id"], "search", config.YT_SEARCHES_PER_HOUR, 3600)
        results = await yt.search(q, limit)
    except yt.YoutubeError as e:
        raise _yt_err(e)
    lib = await asyncio.to_thread(yt.find_in_library, results)
    hidden = ownership.hidden_from(account["id"])
    for r in results:
        r["inLibrary"] = None if lib.get(r["id"]) in hidden else lib.get(r["id"])
        r["artwork"] = _artwork(r["id"])
    # Pre-resolve the likely picks (not the ones already in the library: those play from disk).
    yt.warm([r["id"] for r in results if not r.get("inLibrary")], yt.choose_fmt(None, request.headers.get("user-agent", "")))
    return {"results": results}


# ── Save to library ──────────────────────────────────────────────────────────

class SaveBody(BaseModel):
    playlistId: Optional[str] = None


def _job_wire(row) -> dict:
    return {
        "id": row["id"], "kind": row["kind"], "title": row["title"], "status": row["status"],
        "progress": row["progress"], "message": row["message"], "error": row["error"],
        "trackIds": json.loads(row["track_ids"] or "[]"),
        "createdAt": row["created_at"], "finishedAt": row["finished_at"],
    }


def _job_update(job_id: str, **f) -> None:
    sets = ", ".join(f"{k}=?" for k in f)
    with connect() as conn:
        conn.execute(f"UPDATE v1_jobs SET {sets} WHERE id=?", [*f.values(), job_id])


async def spotify_enrich(track_id: str, artist: str, title: str, dur_s: int) -> bool:
    """Best effort: when Spotify finds the same song (title/artist/duration), give the saved
    track Spotify's clean metadata, cover and lyrics (existing post-processing)."""
    if not (config.SPOTIFY_CLIENT_ID and config.SPOTIFY_CLIENT_SECRET):
        return False
    import cover_art as ca
    from . import spotify_catalog as sc, spotify_download as sd, spotify_import as si
    try:
        data = await sd._cc_get("/search", {"q": f"{artist} {title}", "type": "track", "limit": 5})
    except Exception as e:
        logger.info("spotify match skipped: %s", type(e).__name__)
        return False
    # YouTube titles come as "Artist - Title" or "Title - Artist": accept the song in either order.
    orders = [(artist, title), (title, artist)] if artist and title and artist != title else [(artist, title)]
    for t in (data.get("tracks") or {}).get("items") or []:
        meta = sc.track_meta(t)
        if not meta["name"] or not meta["duration_ms"]:
            continue
        if abs(round(meta["duration_ms"] / 1000) - dur_s) > si.MAX_DURATION_DELTA + 2:
            continue
        # title_similarity compares normalised text: "TE IMAGINO" (YouTube) vs "Te Imagino" (Spotify)
        if not any(ca.title_similarity(ca.norm(ti), ca.norm(meta["name"])) >= 0.85
                   and ca.artist_overlap(meta["artists"], [ar], f"{ar} {ti}") >= 0.5 for ar, ti in orders):
            continue
        if meta.get("id"):
            si._map_put(meta["id"], track_id, "youtube")
        await asyncio.to_thread(si.postprocess_track, track_id, meta)
        return True
    return False


def _apply_clean_title(track_id: str, artist: str, title: str) -> None:
    """No Spotify match: at least store the cleaned title/artist (DB only) when the row still has
    the raw YouTube title."""
    import database as nova_db
    row = nova_db.get_track(track_id)
    if not row or (row.get("title"), row.get("artist")) == (title, artist):
        return
    try:
        lib = nova_db.connect()
        try:
            with lib:
                lib.execute("UPDATE main.tracks SET title=?, artist=? WHERE id=?", (title, artist, track_id))
        finally:
            lib.close()
    except Exception as e:
        logger.info("clean title not applied: %s", type(e).__name__)


# video id -> held while it is downloaded, so that two people who save the same one share the file.
_saving: WeakValueDictionary[str, asyncio.Lock] = WeakValueDictionary()


async def run_save(job_id: str, vid: str, meta: dict, playlist_id: Optional[str], user_id: str, timeout: float = 900) -> None:
    lock = _saving.setdefault(vid, asyncio.Lock())
    async with lock:
        with ownership.adding_as(user_id, "youtube"):
            await _save(job_id, vid, meta, playlist_id, user_id, timeout)


async def _finish_save(job_id: str, track_id: str, playlist_id: Optional[str], user_id: str) -> None:
    await asyncio.to_thread(ownership.hold, user_id, [track_id], "youtube")
    if playlist_id:
        from . import playlists as pl
        # Asked again: meanwhile it may be gone, or no longer theirs to fill.
        account = get_account_by_id(user_id)
        if account and pl.nova_db.get_playlist(playlist_id) and pl.can_edit(account, pl.get_meta(playlist_id)):
            await asyncio.to_thread(pl.append_tracks, playlist_id, [track_id], by=user_id)
    _job_update(job_id, status="done", progress=1.0, track_ids=json.dumps([track_id]),
                finished_at=datetime.now(timezone.utc).isoformat())


async def _save(job_id: str, vid: str, meta: dict, playlist_id: Optional[str], user_id: str, timeout: float) -> None:
    from . import spotify_import as si
    _job_update(job_id, status="running", progress=0.02)
    try:
        if done := await asyncio.to_thread(yt.library_track_for, vid):  # somebody else's save, while this one waited
            return await _finish_save(job_id, done, playlist_id, user_id)
        dm = si.get_download_manager()
        nova_jid = await dm.download_youtube(f"https://www.youtube.com/watch?v={vid}", meta.get("title", ""), meta.get("artist", ""))
        deadline = time.time() + timeout
        job: dict = {}
        while time.time() < deadline:
            job = dm.download_queue.get(nova_jid) or {}
            st = job.get("status")
            if st in ("done", "error", "cancelled"):
                break
            _job_update(job_id, progress=min(0.9, (job.get("progress") or 0) / 100.0))
            await asyncio.sleep(1)
        else:
            raise RuntimeError("La descarga tardó demasiado.")
        if job.get("status") != "done" or not job.get("track_id"):
            raise RuntimeError(job.get("error") or "No se pudo descargar el audio.")
        tid = job["track_id"]
        yt.map_video(vid, tid)
        dur_s = round((meta.get("durationMs") or 0) / 1000)
        matched = await spotify_enrich(tid, meta.get("artist", ""), meta.get("title", ""), dur_s)
        if not matched:
            await asyncio.to_thread(_apply_clean_title, tid, meta.get("artist", ""), meta.get("title", ""))
        await _finish_save(job_id, tid, playlist_id, user_id)
    except Exception as e:
        logger.warning("youtube save %s failed: %s", vid, e)
        _job_update(job_id, status="failed", error=str(e)[:300], finished_at=datetime.now(timezone.utc).isoformat())


@router.post("/youtube/{video_id}/save", status_code=202)
async def save(video_id: str, body: Optional[SaveBody] = None, account: dict = Depends(require_youtube)):
    vid = _vid(video_id)
    playlist_id = body.playlistId if body else None
    if playlist_id:
        from . import playlists as pl
        import database as nova_db
        if not nova_db.get_playlist(playlist_id) or not pl.can_edit(account, pl.get_meta(playlist_id)):
            raise _err(404, "not_found", "Playlist not found.")
    meta = yt.meta_for(vid)
    if not meta:
        try:
            r = await yt.resolve(vid)
        except yt.YoutubeError as e:
            raise _yt_err(e)
        meta = r.meta
    existing = (await asyncio.to_thread(yt.find_in_library, [{**meta, "id": vid}])).get(vid)
    now = datetime.now(timezone.utc).isoformat()
    job_id = "job_" + secrets.token_hex(10)
    if existing:
        await asyncio.to_thread(ownership.hold, account["id"], [existing], "youtube")
        if playlist_id:
            await asyncio.to_thread(pl.append_tracks, playlist_id, [existing], by=account["id"])
        yt.map_video(vid, existing)
        status, tids, fin = "done", [existing], now
    else:
        # one active save per video and account
        with connect() as conn:
            act = conn.execute(
                "SELECT * FROM v1_jobs WHERE kind='youtube_save' AND source=? AND created_by=? AND status IN ('queued','running') LIMIT 1",
                (vid, account["id"])).fetchone()
        if act and not playlist_id:
            return {"job": _job_wire(act), "inLibrary": None}
        status, tids, fin = "queued", [], None
    with connect() as conn:
        conn.execute(
            "INSERT INTO v1_jobs(id,kind,source,title,status,progress,created_at,finished_at,created_by,track_ids) "
            "VALUES(?,?,?,?,?,?,?,?,?,?)",
            (job_id, "youtube_save", vid, f"{meta.get('artist', '')} - {meta.get('title', '')}".strip(" -"),
             status, 1.0 if existing else 0.0, now, fin, account["id"], json.dumps(tids)))
        row = conn.execute("SELECT * FROM v1_jobs WHERE id=?", (job_id,)).fetchone()
    if not existing:
        asyncio.get_running_loop().create_task(run_save(job_id, vid, meta, playlist_id, account["id"]))
    return {"job": _job_wire(row), "inLibrary": existing}


@router.get("/youtube/jobs/{job_id}")
async def save_job(job_id: str, account: dict = Depends(require_user)):
    with connect() as conn:
        row = conn.execute("SELECT * FROM v1_jobs WHERE id=? AND kind='youtube_save'", (job_id,)).fetchone()
    if not row or (row["created_by"] != account["id"] and account.get("role") != "admin"):
        raise _err(404, "not_found", "Job not found.")
    out = _job_wire(row)
    return {"job": out, "inLibrary": (out["trackIds"] or [None])[0]}


# ── Resolve (track wire) ─────────────────────────────────────────────────────

def count_play(account: dict, vid: str) -> None:
    """One "play" per user and video every 6 h (queue refreshes of the signed URL are free)."""
    if yt.usage_count(account["id"], f"v:{vid}", 6 * 3600) == 0:
        yt.usage_hit(account["id"], "play", config.YT_PLAYS_PER_DAY, 86400)
        with connect() as conn:
            conn.execute("INSERT INTO v1_yt_usage(user_id,kind,at) VALUES(?,?,?)", (account["id"], f"v:{vid}", int(time.time())))


async def item_wire(video_id: str, request: Request, fmt: Optional[str], account: dict) -> dict:
    _check_allowed(account)
    vid = _vid(video_id)
    f = yt.choose_fmt(fmt, request.headers.get("user-agent", ""))
    try:
        count_play(account, vid)
        meta = yt.meta_for(vid)
        if not meta or not meta.get("durationMs"):
            meta = (await yt.resolve(vid, f)).meta
    except yt.YoutubeError as e:
        raise _yt_err(e)
    lib = await asyncio.to_thread(yt.library_track_for, vid)
    return wire_track({**meta, "id": vid}, account["id"], lib, f)


async def stream_info_for(video_id: str, request: Request, account: dict) -> dict:
    """StreamInfo ({url, expiresAt, mimeType}) of a YouTube item (GET /v1/tracks/yt:<id>/stream)."""
    w = await item_wire(video_id, request, None, account)
    vid = _vid(video_id)
    why = yt.refused(vid)
    if why and not yt.substitute_for(vid) and not await asyncio.to_thread(yt.cached_file, vid):
        raise _yt_err(why)   # the player asks again after a failure: tell it the reason
    # The client asks for this right before playing (or on press intent): resolve meanwhile.
    yt.warm([vid], yt.choose_fmt(None, request.headers.get("user-agent", "")), limit=1)
    return {"url": w["streamUrl"], "expiresAt": w["streamExpiresAt"], "mimeType": w["mimeType"]}


_lyrics_cache: dict[str, tuple[float, dict]] = {}


async def lyrics_for(video_id: str, account: dict) -> dict:
    """Lyrics of a streamed item: LRCLIB lookup by cleaned title/artist/duration (no storage)."""
    from . import lyrics_auto
    _check_allowed(account)
    vid = _vid(video_id)
    hit = _lyrics_cache.get(vid)
    if hit and time.time() - hit[0] < 3600:
        return dict(hit[1])
    meta = yt.meta_for(vid)
    if not meta:
        try:
            meta = (await yt.resolve(vid)).meta
        except yt.YoutubeError as e:
            raise _yt_err(e)
    row = {"title": meta.get("title"), "artist": meta.get("artist"), "duration": round((meta.get("durationMs") or 0) / 1000)}
    out = {"synced": None, "plain": None, "ttml": None}
    if lyrics_auto.lookups_enabled():
        res = await asyncio.to_thread(lyrics_auto.lookup, row, deadline_s=12)
        out = res.response()
        if res.status == lyrics_auto.STATUS_FOUND:
            if len(_lyrics_cache) > 200:
                _lyrics_cache.clear()
            _lyrics_cache[vid] = (time.time(), out)
    return {**out, "offsetMs": 0}


# ── Video (watch the clip; the audio keeps playing) ──────────────────────────

def _video_id_for_track(track_id: str) -> str:
    """yt:<id> -> <id>; a library track -> its music video, or the video it was saved from; else 404."""
    if track_id.startswith("yt:"):
        return _vid(track_id[3:])
    from . import clips, uploads
    if track_id in uploads.unseen():
        raise _err(404, "no_video", "This track has no video.")
    clip = clips.stored(track_id)
    if clip and clip["videoId"]:
        return _vid(clip["videoId"])
    with connect() as conn:
        row = conn.execute("SELECT video_id FROM v1_yt_map WHERE track_id=? ORDER BY created_at DESC LIMIT 1",
                           (track_id,)).fetchone()
    if not row:
        raise _err(404, "no_video", "This track has no video.")
    return _vid(row["video_id"])


async def video_info_for(video_id: str, account: dict) -> dict:
    """{videoId, renditions:[{height, fps, bitrateKbps, url}], expiresAt}: video-only renditions, lowest first."""
    _check_allowed(account)
    vid = _vid(video_id)
    try:
        rends = await yt.resolve_video(vid)
    except yt.YoutubeError as e:
        raise _yt_err(e)
    if not rends:
        raise _err(404, "no_video", "This video has no playable video stream.")
    out, expires = [], None
    for r in rends:
        url, expires = sign_youtube_video_url(vid, r.height, account["id"])
        out.append({"height": r.height, "fps": r.fps, "bitrateKbps": r.bitrate, "url": url})
    return {"videoId": vid, "renditions": out, "expiresAt": expires}


@router.get("/tracks/{track_id}/video")
async def track_video(track_id: str, account: dict = Depends(require_user)):
    from . import clips
    vid = _video_id_for_track(track_id)
    clip = None if track_id.startswith("yt:") else clips.stored(track_id)
    try:
        info = await video_info_for(vid, account)
    except HTTPException as e:
        if clip and clip["videoId"] == vid and e.status_code in (404, 502):
            clips.forget(track_id)            # removed or blocked since it was found: look again next time
        raise
    # Where the clip is when the song is at each point: [[song second, offset], ...]
    return {**info, "sync": clip["sync"] if clip and clip["videoId"] == vid else []}


@router.api_route("/youtube/{video_id}/video/{height}", methods=["GET", "HEAD"])
async def video_stream(video_id: str, height: int, request: Request, u: str = Query(...), sig: str = Query(...),
                       exp: str = Query(...)):
    from .media import parse_byte_range
    vid = _vid(video_id)
    if not verify_youtube_video(vid, height, u, sig, exp):
        raise _err(403, "forbidden", "Invalid or expired video URL.")
    if not settings_store.can_stream_youtube(get_account_by_id(u)):
        raise _err(403, "youtube_forbidden", "STREAM streaming is not available.")
    rng = request.headers.get("range")
    base = {"Accept-Ranges": "bytes", "Cache-Control": "private, max-age=3600", **_CORS}
    try:
        r = await yt.video_rendition(vid, height)
        size = r.size
        span = parse_byte_range(rng, size) if rng else (0, size - 1)
        if span is None:
            return Response(status_code=416, headers={**base, "Content-Range": f"bytes */{size}"})
        a, b = span
        hdrs = {**base, "Content-Length": str(b - a + 1)}
        if rng:
            hdrs["Content-Range"] = f"bytes {a}-{b}/{size}"
        status = 206 if rng else 200
        if request.method == "HEAD":
            return Response(status_code=status, headers={**hdrs, "Content-Type": r.mime})
        first, rest = await yt.proxy_range(vid, "video", r, a, b,
                                           refresh=lambda: yt.video_rendition(vid, height, force=True))
    except yt.YoutubeError as e:
        raise _yt_err(e)

    async def body():
        yield first
        async for chunk in rest:
            yield chunk
    return StreamingResponse(body(), status_code=status, media_type=r.mime, headers=hdrs)


@router.get("/youtube/{video_id}")
async def get_item(video_id: str, request: Request, fmt: Optional[str] = None, account: dict = Depends(require_user)):
    return await item_wire(video_id, request, fmt, account)


# ── Stream proxy ─────────────────────────────────────────────────────────────

@router.api_route("/youtube/{video_id}/stream", methods=["GET", "HEAD"])
async def stream(video_id: str, request: Request, u: str = Query(...), sig: str = Query(...),
                 exp: str = Query(...), fmt: Optional[str] = None):
    vid = _vid(video_id)
    if not verify_youtube_stream(vid, u, sig, exp):
        raise _err(403, "forbidden", "Invalid or expired stream URL.")
    if not settings_store.can_stream_youtube(get_account_by_id(u)):
        raise _err(403, "youtube_forbidden", "STREAM streaming is not available.")
    return await audio_response(vid, request, fmt)


async def audio_response(vid: str, request: Request, fmt: Optional[str]) -> Response:
    """The audio of a video, whole or the part that was asked for. Who asks has been checked already."""
    from .media import _iter_file, parse_byte_range
    f = yt.choose_fmt(fmt, request.headers.get("user-agent", ""))
    head = request.method == "HEAD"
    rng = request.headers.get("range")
    base = {"Accept-Ranges": "bytes", "Cache-Control": "private, max-age=3600", **_CORS}

    cached = await asyncio.to_thread(yt.cached_file, vid)
    other = None if cached else yt.substitute_for(vid)
    if other:
        cached = await asyncio.to_thread(yt.cached_file, other)
    if cached:
        size = cached.stat().st_size
        mime = {".m4a": "audio/mp4", ".mp4": "audio/mp4", ".webm": "audio/webm", ".opus": "audio/ogg; codecs=opus"}.get(cached.suffix, "audio/mp4")
        hdrs = {**base, "X-Yt-Cache": "hit"}
        if not rng:
            return FileResponse(cached, media_type=mime, headers=hdrs) if not head else Response(headers={**hdrs, "Content-Length": str(size), "Content-Type": mime})
        span = parse_byte_range(rng, size)
        if span is None:
            return Response(status_code=416, headers={**hdrs, "Content-Range": f"bytes */{size}"})
        a, b = span
        hdrs.update({"Content-Range": f"bytes {a}-{b}/{size}", "Content-Length": str(b - a + 1)})
        if head:
            return Response(status_code=206, headers={**hdrs, "Content-Type": mime})
        return StreamingResponse(_iter_file(str(cached), a, b - a + 1), status_code=206, media_type=mime, headers=hdrs)

    try:
        vid, r = await yt.resolve_playable(vid, f, starting=not rng or rng.startswith("bytes=0-"))
        if r.ext == "webm" and fmt != "opus" and yt.is_apple(request.headers.get("user-agent", "")):
            hdrs = {"Cache-Control": "no-store", **_CORS, "X-Yt-Transcode": "aac"}
            if head:
                return Response(headers={**hdrs, "Content-Type": "audio/aac"})
            return StreamingResponse(yt.transcode_aac(r.url, r.headers), media_type="audio/aac", headers=hdrs)
        size = r.size
        span = parse_byte_range(rng, size) if rng else (0, size - 1)
        if span is None:
            return Response(status_code=416, headers={**base, "Content-Range": f"bytes */{size}"})
        a, b = span
        hdrs = {**base, "Content-Length": str(b - a + 1), "X-Yt-Cache": "miss"}
        if rng:
            hdrs["Content-Range"] = f"bytes {a}-{b}/{size}"
        status = 206 if rng else 200
        if head:
            return Response(status_code=status, headers={**hdrs, "Content-Type": r.mime})
        first, rest = await yt.proxy_range(vid, f, r, a, b)
    except yt.YoutubeError as e:
        raise _yt_err(e)
    yt.start_cache_fill(vid, f)

    async def body():
        yield first
        async for chunk in rest:
            yield chunk
    return StreamingResponse(body(), status_code=status, media_type=r.mime, headers=hdrs)


@router.get("/youtube/{video_id}/art")
async def art(video_id: str, sig: str = Query(...), exp: str = Query(...), s: int = Query(640)):
    vid = _vid(video_id)
    if not verify_youtube_art(vid, sig, exp):
        raise _err(403, "forbidden", "Invalid or expired art URL.")
    p = await asyncio.to_thread(yt.square_art, vid, s)
    if not p:
        raise _err(404, "not_found", "Artwork not found.")
    return FileResponse(p, media_type="image/jpeg", headers={"Cache-Control": "public, max-age=604800", **_CORS})


# ── Admin settings ───────────────────────────────────────────────────────────

class SettingsBody(BaseModel):
    youtubeStreaming: Optional[bool] = None
    registration: Optional[str] = None      # closed | approval | open


def _settings_wire() -> dict:
    from . import registration
    return {"youtubeStreaming": settings_store.youtube_enabled(), "registration": registration.mode()}


@router.get("/admin/settings")
async def get_settings(account: dict = Depends(require_admin)):
    return _settings_wire()


@router.put("/admin/settings")
async def put_settings(body: SettingsBody, account: dict = Depends(require_admin)):
    if body.registration is not None:
        from . import registration
        if body.registration not in registration.MODES:
            raise _err(400, "bad_request", "registration must be closed, approval or open.")
        settings_store.put(settings_store.REGISTRATION, body.registration, account["id"])
    if body.youtubeStreaming is not None:
        settings_store.put_bool(settings_store.YOUTUBE_STREAMING, body.youtubeStreaming, account["id"])
    return _settings_wire()
