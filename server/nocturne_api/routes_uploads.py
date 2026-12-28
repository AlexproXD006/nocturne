"""
Your own music (rules in uploads.py):

  GET    /v1/library/uploads                        {items, usedBytes, limitBytes, maxFileBytes, enabled}
  POST   /v1/library/uploads?name=<file name>       the file itself as the body
  PATCH  /v1/library/uploads/{id}                   {title?, artist?, album?}
  DELETE /v1/library/uploads/{id}
  POST   /v1/library/uploads/{id}/publish           asks for everybody to have it; an administrator's is public at once
  POST   /v1/library/uploads/{id}/unpublish         only its owner's again
  GET    /v1/admin/uploads                          {items: waiting for a review, usage: [{user, count, bytes}]}
  POST   /v1/admin/uploads/{id}/approve | /reject

The file comes raw and not as a form: a form would be written whole to /tmp before anybody looked at the session.
"""
from __future__ import annotations

import asyncio
import logging
import os
import secrets
import shutil
from pathlib import Path
from typing import Annotated, Optional

from fastapi import APIRouter, Depends, HTTPException, Query, Request, Response
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, StringConstraints
from starlette.requests import ClientDisconnect

from . import config, ownership, social, together, upload_files, uploads
from .auth import get_account_by_id, require_user
from .mapping import tracks_to_wire
from .roles import require_admin

logger = logging.getLogger("nocturne.uploads")
router = APIRouter(tags=["uploads"])

# A phone that goes quiet for this long is not coming back: its account can upload something else.
QUIET_S = 60
# The free space is looked at again every so much: others are writing too.
FREE_CHECK_BYTES = 16 * upload_files.CHUNK

_uploading: set[str] = set()  # accounts with a file on its way: one each, so that two cannot take the same room


def _run(fn, *args):
    """In a thread, with the refusals of uploads.py as answers."""
    account = args[0]

    def call():
        try:
            return fn(*args)
        except uploads.UploadError as error:
            raise uploads.http_error(error.status, error.code, account) from None
    return run_in_threadpool(call)


def _wire(items: list[dict], account_id: str) -> list[dict]:
    from .routes_library import _liked_set
    tracks = tracks_to_wire([i["row"] for i in items], _liked_set(account_id))
    return [{"track": track, "status": i["status"], "bytes": i["bytes"], "at": i["at"], "rejected": i["rejected"]}
            for i, track in zip(items, tracks)]


def _one(track_id: str, account: dict) -> dict:
    return _wire([uploads.item(track_id)], account["id"])[0]


# ── Mine ─────────────────────────────────────────────────────────────────────

@router.get("/library/uploads")
def my_uploads(account: dict = Depends(require_user)):
    items = uploads.of_account(account["id"])
    return {"items": _wire(items, account["id"]), "usedBytes": sum(i["bytes"] for i in items),
            "limitBytes": config.USER_UPLOAD_BYTES, "maxFileBytes": config.UPLOAD_MAX_BYTES,
            "enabled": config.USER_UPLOAD_BYTES > 0}


@router.post("/library/uploads", status_code=201)
async def upload(request: Request, name: str = Query(..., min_length=1, max_length=1000), account: dict = Depends(require_user)):
    def refuse(status: int, code: str) -> HTTPException:
        return uploads.http_error(status, code, account)

    user_id = account["id"]
    if config.USER_UPLOAD_BYTES <= 0:
        raise refuse(403, "uploads_disabled")
    ext = Path(name.replace("\\", "/")).suffix.lower()
    if ext not in upload_files.EXTENSIONS:
        raise refuse(415, "unsupported_media_type")
    if user_id in _uploading:
        raise refuse(409, "upload_in_progress")
    _uploading.add(user_id)
    try:
        folder = Path(config.MUSIC_ROOT) / "uploads" / "users" / user_id
        room = config.USER_UPLOAD_BYTES - await run_in_threadpool(_make_room, folder, user_id)
        part = folder / f".{secrets.token_hex(8)}.part{ext}"
        try:
            size = await _receive(request, part, room, refuse)
            row = await run_in_threadpool(_keep, part, folder, name, ext, size, user_id)
        finally:
            await asyncio.shield(run_in_threadpool(part.unlink, missing_ok=True))
        if row is None:
            raise refuse(415, "unsupported_media_type")
    except (HTTPException, asyncio.CancelledError):
        raise
    except ClientDisconnect:
        raise refuse(400, "upload_interrupted") from None
    except Exception:
        logger.exception("an upload could not be saved")
        raise refuse(500, "server_error") from None
    finally:
        _uploading.discard(user_id)
    upload_files.look_up(row)
    return await run_in_threadpool(_one, row["id"], account)


def _make_room(folder: Path, user_id: str) -> int:
    """The folder, without what a stop of the server left half way. Returns what the account has taken."""
    folder.mkdir(parents=True, exist_ok=True)
    for left in folder.glob(".*.part.*"):
        left.unlink(missing_ok=True)
    return uploads.used_bytes(user_id)


async def _receive(request: Request, part: Path, room: int, refuse) -> int:
    """The body of the request, into `part`. Given up as soon as it cannot fit."""
    def check(size: int) -> None:
        if size > config.UPLOAD_MAX_BYTES:
            raise refuse(413, "payload_too_large")
        if size > room:
            raise refuse(413, "quota_exceeded")

    def check_disk(left: int) -> None:
        if shutil.disk_usage(part.parent).free - left < config.UPLOAD_MIN_FREE_BYTES:
            raise refuse(507, "disk_full")

    told = request.headers.get("content-length", "")
    expected = int(told) if told.isdecimal() else 0
    check(expected)
    check_disk(expected)
    size = checked = 0
    chunks = request.stream().__aiter__()
    with open(part, "wb") as out:
        while True:
            try:
                chunk = await asyncio.wait_for(chunks.__anext__(), QUIET_S)
            except StopAsyncIteration:
                break
            except asyncio.TimeoutError:
                raise refuse(408, "upload_interrupted") from None
            size += len(chunk)
            check(size)
            if size - checked >= FREE_CHECK_BYTES:
                checked = size
                check_disk(max(0, expected - size))
            await run_in_threadpool(out.write, chunk)
    if size < expected:
        raise refuse(400, "upload_interrupted")
    return size


def _is_audio(path: Path) -> bool:
    from mutagen import File, MutagenError
    try:
        found = File(path)
    except (MutagenError, OSError, ValueError, KeyError, IndexError):
        return False
    return found is not None and getattr(found.info, "length", 0) > 0


def _keep(part: Path, folder: Path, name: str, ext: str, size: int, user_id: str) -> Optional[dict]:
    """The file received, in the library as a private song; None when it is not a song."""
    if not _is_audio(part):
        return None
    dest = upload_files.unique_dest(folder, name, ext)
    os.replace(part, dest)

    def announce(track: dict) -> None:
        uploads.register(user_id, track["id"], size)
        ownership.announce_upload(user_id, track["id"])

    try:
        row = upload_files.store(dest, name, announce)
    except BaseException:
        uploads.forget_file(dest)
        raise
    uploads.stored()
    if get_account_by_id(user_id) is None:      # deleted while the file was coming
        uploads.forget_account(user_id)
        raise RuntimeError("the account is gone")
    return row


_Name = Annotated[str, StringConstraints(strip_whitespace=True, max_length=300)]


class EditBody(BaseModel):
    title: Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=300)] = None  # never null
    artist: Optional[_Name] = None
    album: Optional[_Name] = None


@router.patch("/library/uploads/{track_id}")
async def edit(track_id: str, body: EditBody, account: dict = Depends(require_user)):
    await _run(uploads.edit, account, track_id, body.model_dump(exclude_unset=True))
    return await run_in_threadpool(_one, track_id, account)


@router.delete("/library/uploads/{track_id}", status_code=204)
async def delete(track_id: str, account: dict = Depends(require_user)):
    await _run(uploads.delete, account, track_id)
    together.withdraw(track_id)
    return Response(status_code=204)


@router.post("/library/uploads/{track_id}/publish")
async def publish(track_id: str, account: dict = Depends(require_user)):
    await _run(uploads.publish, account, track_id)
    return await run_in_threadpool(_one, track_id, account)


@router.post("/library/uploads/{track_id}/unpublish")
async def unpublish(track_id: str, account: dict = Depends(require_user)):
    await _run(uploads.unpublish, account, track_id)
    together.withdraw(track_id)
    return await run_in_threadpool(_one, track_id, account)


# ── Administrators ───────────────────────────────────────────────────────────

@router.get("/admin/uploads")
def to_review(account: dict = Depends(require_admin)):
    waiting, usage = uploads.waiting(), uploads.usage()
    people = social._people([*(i["owner"] for i in waiting), *usage], every=True)
    items = [{**wire, "user": people.get(i["owner"])} for i, wire in zip(waiting, _wire(waiting, account["id"]))]
    return {"items": items, "limitBytes": config.USER_UPLOAD_BYTES,
            "usage": [{"user": people.get(owner), **used}
                      for owner, used in sorted(usage.items(), key=lambda x: -x[1]["bytes"])]}


@router.post("/admin/uploads/{track_id}/approve")
async def approve(track_id: str, account: dict = Depends(require_admin)):
    return {"status": await _run(uploads.review, account, track_id, True)}


@router.post("/admin/uploads/{track_id}/reject")
async def reject(track_id: str, account: dict = Depends(require_admin)):
    return {"status": await _run(uploads.review, account, track_id, False)}
