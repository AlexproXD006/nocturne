"""
Profile photos.

  PUT    /v1/me/avatar            the image itself as the body (JPEG, PNG or WebP) -> {ok, user}
  DELETE /v1/me/avatar            back to the initial -> {ok, user}
  GET    /v1/media/avatar/{name}  signed

The upload is never stored as it came: it is decoded and written again as a square JPEG, which drops the
location and any other metadata. Files live in <data dir>/avatars, named at random.
"""
from __future__ import annotations

import io
import logging
import os
import re
import secrets
import warnings
from pathlib import Path
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse

from . import config
from .auth import get_account_by_id, require_user
from .db import connect
from .mapping import user_to_wire
from .signing import verify_media_url

logger = logging.getLogger("nocturne.avatars")
router = APIRouter()

MAX_BYTES = 8 * 1024 * 1024
MAX_PIXELS = 50_000_000
SIZE = 512
CHANGES_PER_HOUR = 20
_NAME = re.compile(r"^[0-9a-f]{32}\.jpg$")


def _dir() -> Path:
    return Path(config.DATA_DIR) / "avatars"


def _err(status: int, message: str, code: str) -> HTTPException:
    return HTTPException(status_code=status, detail={"message": message, "code": code})


def remove_file(name: Optional[str]) -> None:
    if name and _NAME.match(name):
        try:
            (_dir() / name).unlink(missing_ok=True)
        except OSError as e:
            logger.warning("old profile photo not removed: %s", type(e).__name__)


def render(data: bytes) -> bytes:
    """Square JPEG of an uploaded image. ValueError when it is not one, or is too large."""
    from PIL import Image, ImageOps
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("error", Image.DecompressionBombWarning)
            with Image.open(io.BytesIO(data), formats=("JPEG", "PNG", "WEBP")) as im:
                if im.width * im.height > MAX_PIXELS:
                    raise ValueError("too many pixels")
                im = ImageOps.exif_transpose(im).convert("RGBA")
                im = ImageOps.fit(im, (SIZE, SIZE), Image.Resampling.LANCZOS)
                flat = Image.new("RGB", im.size, (13, 18, 32))
                flat.paste(im, mask=im.getchannel("A"))
        out = io.BytesIO()
        flat.save(out, "JPEG", quality=88, optimize=True)
        return out.getvalue()
    except Exception as e:  # noqa: BLE001 - Pillow raises many types on broken files
        raise ValueError(type(e).__name__) from None


def _save(jpeg: bytes) -> str:
    d = _dir()
    d.mkdir(parents=True, exist_ok=True)
    name = secrets.token_hex(16) + ".jpg"
    tmp = d / (name + ".tmp")
    tmp.write_bytes(jpeg)
    os.replace(tmp, d / name)
    return name


def _set(account: dict, name: Optional[str]) -> dict:
    with connect() as conn:
        old = conn.execute("SELECT avatar FROM v1_accounts WHERE id=?", (account["id"],)).fetchone()
        conn.execute("UPDATE v1_accounts SET avatar=? WHERE id=?", (name, account["id"]))
    if old and old["avatar"] != name:
        remove_file(old["avatar"])
    return {"ok": True, "user": user_to_wire(get_account_by_id(account["id"]))}


@router.put("/me/avatar")
async def put_avatar(request: Request, account: dict = Depends(require_user)):
    from .ratelimit import _check
    wait = _check(("avatar", account["id"]), CHANGES_PER_HOUR, 3600)
    if wait:
        raise HTTPException(status_code=429, detail={"message": "Too many changes. Try again later.", "code": "rate_limited"},
                            headers={"Retry-After": str(wait)})
    data = bytearray()
    async for chunk in request.stream():
        data += chunk
        if len(data) > MAX_BYTES:
            raise _err(413, "The image is too large (8 MB at most).", "too_large")
    try:
        jpeg = await run_in_threadpool(render, bytes(data))
    except ValueError:
        raise _err(400, "That file is not a valid image (JPEG, PNG or WebP).", "bad_image") from None
    return _set(account, await run_in_threadpool(_save, jpeg))


@router.delete("/me/avatar")
async def delete_avatar(account: dict = Depends(require_user)):
    return _set(account, None)


@router.get("/media/avatar/{name}")
async def serve_avatar(name: str, sig: str = Query(...), exp: str = Query(...)):
    if not verify_media_url(f"/v1/media/avatar/{name}", sig, exp):
        raise _err(403, "Invalid or expired image URL.", "forbidden")
    p = _dir() / name
    if not _NAME.match(name) or not p.is_file():
        raise _err(404, "Image not found.", "not_found")
    return FileResponse(p, media_type="image/jpeg", headers={
        "Cache-Control": "private, max-age=604800, immutable", "Access-Control-Allow-Origin": "*", "X-Content-Type-Options": "nosniff"})
