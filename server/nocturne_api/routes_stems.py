"""Stem separation endpoints.

POST   /v1/tracks/{id}/stems[?mode=karaoke]  create (or reuse) the separation job / return the ready result
GET    /v1/tracks/{id}/stems[?mode=karaoke]  status + signed stem URLs
DELETE /v1/tracks/{id}/stems            (admin) delete stored stems
GET    /v1/tracks/{id}/stems/zip        ZIP download (Bearer auth)
GET    /v1/media/stems/{id}/{model}/{name}   signed audio (Range + CORS), ?format=flac|wav|mp3&dl=1;
                                             name "mix" = the four stems as 8 channels in one Opus file
GET    /v1/media/stems-zip/{id}/{model}      signed ZIP, ?format=
GET    /v1/admin/stems                  (admin) disk usage + separations
POST   /v1/admin/stems/evict            (admin) run LRU eviction now
"""
from __future__ import annotations

import os
import time
from typing import Optional
from urllib.parse import quote

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse, StreamingResponse

from . import config, stems, uploads
from .auth import require_user
from .registration import require_trusted
from .roles import require_admin
from .signing import open_song, sign_song

import database as nova_db

router = APIRouter(tags=["stems"])

_URL_TTL = 6 * 3600
_CORS = {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Expose-Headers": "Content-Range, Accept-Ranges, Content-Length, Content-Disposition",
}


def _err(status: int, message: str, code: str, headers: Optional[dict] = None):
    return HTTPException(status_code=status, detail={"message": message, "code": code}, headers=headers)


def _signed(track_id: str, path: str) -> str:
    return f"{config.PUBLIC_URL}{path}?{sign_song(track_id, path, int(time.time()) + _URL_TTL)}"


def _track_or_404(track_id: str) -> dict:
    row = nova_db.get_track(track_id)
    if not row or not stems.safe_id(track_id):
        raise _err(404, "Track not found.", "not_found")
    return row


def _still_there(track_id: str) -> None:
    """The stems are kept by the id of the song, which whoever has the link may not have any more."""
    if track_id in uploads.unseen():
        raise _err(404, "Stem not found.", "not_found")


def _wire(track_id: str, model: Optional[str] = None, account: Optional[dict] = None) -> dict:
    model = model or config.STEMS_MODEL
    out = stems.status_wire(
        track_id, model, sign=lambda n: _signed(track_id, f"/v1/media/stems/{track_id}/{model}/{n}"))
    if out["status"] == "ready":
        out["zipUrl"] = _signed(track_id, f"/v1/media/stems-zip/{track_id}/{model}")
        out["formats"] = list(stems.FORMATS)
        if model != stems.KARAOKE_MODEL:
            out["mixUrl"] = _signed(track_id, f"/v1/media/stems/{track_id}/{model}/{stems.MIX}")
    if account is not None:
        out["remaining"] = stems.remaining_quota(account)
    return out


@router.post("/tracks/{track_id}/stems")
async def create_stems(track_id: str, response: Response, mode: Optional[str] = Query(None), account: dict = Depends(require_trusted)):
    row = _track_or_404(track_id)
    if not stems.available():
        raise _err(503, "Stem separation is not available on this server.", "unavailable")
    model = await run_in_threadpool(stems.model_for, track_id, mode)
    if await run_in_threadpool(stems.get_ready, track_id, model):
        return _wire(track_id, model, account)
    act = await run_in_threadpool(stems.active_job, track_id, model)
    if not act:
        wait = await run_in_threadpool(stems.check_rate_limit, account)
        if wait:
            raise _err(429, "Daily stem separation limit reached. Try again later.", "rate_limited",
                       {"Retry-After": str(wait)})
        title = f"{(row.get('artist') or '').split(';')[0].strip()} - {row.get('title') or ''}".strip(" -")
        await run_in_threadpool(stems.enqueue, track_id, account, model, title)
        response.status_code = 202
    return _wire(track_id, model, account)


@router.get("/tracks/{track_id}/stems")
async def get_stems(track_id: str, mode: Optional[str] = Query(None), account: dict = Depends(require_user)):
    _track_or_404(track_id)
    model = await run_in_threadpool(stems.model_for, track_id, mode)
    return await run_in_threadpool(_wire, track_id, model, account)


@router.delete("/tracks/{track_id}/stems", status_code=204)
async def delete_stems(track_id: str, account: dict = Depends(require_admin)):
    if not stems.safe_id(track_id):
        raise _err(404, "Track not found.", "not_found")
    await run_in_threadpool(stems.delete_separation, track_id, None)
    return Response(status_code=204)


def _fmt(fmt: str) -> str:
    fmt = (fmt or "flac").lower()
    if fmt not in stems.FORMATS:
        raise _err(400, "format must be flac, wav or mp3.", "bad_request")
    return fmt


def _zip_response(track_id: str, model: str, fmt: str) -> StreamingResponse:
    if not stems.get_ready(track_id, model):
        raise _err(404, "Stems not ready.", "not_found")
    stems.touch(track_id, model)
    name = f"{stems.display_name(track_id)} (stems).zip"
    ascii_name = name.encode("ascii", "replace").decode().replace('"', "_").replace("?", "_")
    headers = {
        "Content-Disposition": f"attachment; filename=\"{ascii_name}\"; filename*=UTF-8''{quote(name)}",
        "Cache-Control": "private, no-store", **_CORS,
    }
    return StreamingResponse(stems.zip_stream(track_id, model, fmt), media_type="application/zip", headers=headers)


@router.get("/tracks/{track_id}/stems/zip")
async def zip_stems(track_id: str, format: str = Query("flac"), account: dict = Depends(require_trusted)):
    _track_or_404(track_id)
    fmt = _fmt(format)
    # pre-convert so a conversion failure is an error response, not a truncated ZIP
    for n in stems.ALL_NAMES:
        if fmt != "flac" and not await run_in_threadpool(stems.resolve_file, track_id, config.STEMS_MODEL, n, fmt):
            raise _err(404, "Stems not ready.", "not_found")
    return _zip_response(track_id, config.STEMS_MODEL, fmt)


@router.get("/media/stems-zip/{track_id}/{model}")
async def zip_stems_signed(track_id: str, model: str, sig: str = Query(...), exp: str = Query(...),
                           u: Optional[str] = Query(None, max_length=64),
                           format: str = Query("flac")):
    if not open_song(f"/v1/media/stems-zip/{track_id}/{model}", sig, exp, u):
        raise _err(403, "Invalid or expired URL.", "forbidden")
    _still_there(track_id)
    if not (stems.safe_id(track_id) and stems.safe_id(model)):
        raise _err(404, "Not found.", "not_found")
    fmt = _fmt(format)
    if fmt != "flac":
        for n in stems.names_for(model):
            if not await run_in_threadpool(stems.resolve_file, track_id, model, n, fmt):
                raise _err(404, "Stems not ready.", "not_found")
    return _zip_response(track_id, model, fmt)


@router.get("/media/stems/{track_id}/{model}/{name}")
async def stream_stem(track_id: str, model: str, name: str, request: Request,
                      sig: str = Query(...), exp: str = Query(...), u: Optional[str] = Query(None, max_length=64),
                      format: str = Query("flac"), dl: int = Query(0)):
    from .media import parse_byte_range, _iter_file
    if not open_song(f"/v1/media/stems/{track_id}/{model}/{name}", sig, exp, u):
        raise _err(403, "Invalid or expired stem URL.", "forbidden")
    _still_there(track_id)
    fmt = _fmt(format)
    if name == stems.MIX:
        path = await run_in_threadpool(stems.resolve_mix, track_id, model)
    else:
        path = await run_in_threadpool(stems.resolve_file, track_id, model, name, fmt)
    if path is None:
        raise _err(404, "Stem not found.", "not_found")
    await run_in_threadpool(stems.touch, track_id, model)
    headers = {"Accept-Ranges": "bytes", "Cache-Control": "private, max-age=3600", **_CORS}
    if dl:
        label = stems.ALIASES.get(name, name)
        fname = f"{stems.display_name(track_id)} ({'acapella' if name in stems.ALIASES else label}).{fmt}"
        ascii_name = fname.encode("ascii", "replace").decode().replace('"', "_").replace("?", "_")
        headers["Content-Disposition"] = f"attachment; filename=\"{ascii_name}\"; filename*=UTF-8''{quote(fname)}"
    mime = "audio/webm" if name == stems.MIX else stems.media_type(fmt)
    size = os.path.getsize(path)
    rng = request.headers.get("range")
    if not rng:
        return FileResponse(path, media_type=mime, headers=headers)
    span = parse_byte_range(rng, size)
    if span is None:
        return Response(status_code=416, headers={**headers, "Content-Range": f"bytes */{size}"})
    start, end = span
    length = end - start + 1
    headers.update({"Content-Range": f"bytes {start}-{end}/{size}", "Content-Length": str(length)})
    return StreamingResponse(_iter_file(str(path), start, length), status_code=206, media_type=mime, headers=headers)


def _known_only(usage: dict) -> dict:
    """The space is told whole; the songs, only those an administrator may know of."""
    unseen = uploads.unseen()
    return {**usage, "items": [i for i in usage["items"] if i["trackId"] not in unseen]}


@router.get("/admin/stems")
async def admin_usage(account: dict = Depends(require_admin)):
    u = _known_only(await run_in_threadpool(stems.usage))
    u["engine"] = {"available": stems.available(), "gpu": stems.gpu_available(), "model": config.STEMS_MODEL,
                   "dailyLimit": config.STEMS_DAILY_LIMIT}
    return u


@router.post("/admin/stems/evict")
async def admin_evict(account: dict = Depends(require_admin)):
    removed = await run_in_threadpool(stems.evict)
    unseen = uploads.unseen()
    return {"removed": [{"trackId": t, "model": m} for t, m in removed if t not in unseen],
            "usage": _known_only(await run_in_threadpool(stems.usage))}
