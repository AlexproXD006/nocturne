"""
Lyrics search + lyrics editor for every signed-in user.

  POST   /v1/lyrics/search                        {query} -> {results:[{source,title,artist,lines}]}
  GET    /v1/tracks/{id}/lyrics/search            same, query built from the track's artist + title
  PUT    /v1/tracks/{id}/lyrics                   {format:"lrc"|"plain", content, source?}
  DELETE /v1/tracks/{id}/lyrics                   author or admin
  GET    /v1/admin/tracks/{id}/lyrics/history     last 10 previous versions
  POST   /v1/admin/tracks/{id}/lyrics/revert      {versionId}

User lyrics live in the same top-priority table as the admin ones (`v1_lyrics`);
every overwrite / delete archives the previous version in `v1_lyrics_history`
(last HISTORY_KEEP per track). Searching is done by nocturne_api/lyrics_search.py.
"""
from __future__ import annotations

import logging
import re
import sqlite3
from datetime import datetime, timezone
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import Response
from pydantic import BaseModel

import database as nova_db

from . import lyrics_search, ratelimit
from .auth import require_user
from .registration import require_trusted
from .db import connect
from .roles import require_admin

router = APIRouter(tags=["lyrics"])
logger = logging.getLogger(__name__)

LYRICS_MAX_BYTES = 200 * 1024
HISTORY_KEEP = 10
SEARCH_PER_MIN = 20
SAVE_PER_MIN = 10
QUERY_MAX_LEN = 200
SOURCE_LABELS = {"lrclib", "genius", "lyricsmania", "manual", "file", "admin", "tap-sync"}

_LRC_TS = re.compile(r"\[\d+:\d+(?:[.:]\d+)?\]")


def _err(status: int, message: str, code: str, **hdrs) -> HTTPException:
    return HTTPException(status_code=status, detail={"message": message, "code": code}, headers=hdrs or None)


def _limit(bucket: str, user_id: str, limit: int) -> None:
    wait = ratelimit._check((bucket, user_id), limit, 60)
    if wait:
        raise _err(429, "Too many requests. Try again later.", "rate_limited", **{"Retry-After": str(wait)})


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _is_admin(account: dict) -> bool:
    return account.get("role") == "admin"


def _require_track(track_id: str) -> dict:
    row = nova_db.get_track(track_id)
    if not row:
        raise _err(404, "Track not found.", "not_found")
    return row


# ---------------------------------------------------------------------------
# Search
# ---------------------------------------------------------------------------

class SearchBody(BaseModel):
    query: str = ""


async def _search(query: str) -> dict:
    q = (query or "").strip()
    if not q:
        raise _err(400, "Query is empty.", "bad_request")
    if len(q) > QUERY_MAX_LEN:
        q = q[:QUERY_MAX_LEN]
    return {"results": await lyrics_search.search_all(q)}


@router.post("/lyrics/search")
async def search_lyrics(body: SearchBody, account: dict = Depends(require_user)):
    _limit("lyrics_search", account["id"], SEARCH_PER_MIN)
    return await _search(body.query)


@router.get("/tracks/{track_id}/lyrics/search")
async def search_track_lyrics(track_id: str, account: dict = Depends(require_user)):
    row = _require_track(track_id)
    _limit("lyrics_search", account["id"], SEARCH_PER_MIN)
    artist = (row.get("artist") or "").strip()
    title = (row.get("title") or "").strip()
    try:        # Spotify's clean title / artist (unmapped tracks) beat the messy library values
        from . import lyrics_cleanmeta
        meta = lyrics_cleanmeta.get_meta(track_id)
        if meta is None:
            meta = await run_in_threadpool(lyrics_cleanmeta.ensure_meta, row)
        if meta:
            artist, title = meta["clean_artist"] or artist, meta["clean_title"] or title
    except Exception as exc:  # never fails the search
        logger.warning("lyrics search: clean metadata unavailable: %s", type(exc).__name__)
    return await _search(f"{artist} - {title}" if artist and title else (title or artist))


# ---------------------------------------------------------------------------
# Storage helpers (shared with the admin endpoints)
# ---------------------------------------------------------------------------

def validate_lyrics(fmt: str, content: str, *, allow_ttml: bool) -> None:
    allowed = ("ttml", "lrc", "plain") if allow_ttml else ("lrc", "plain")
    if fmt not in allowed:
        raise _err(400, "format must be " + (", ".join(allowed[:-1]) + " or " + allowed[-1]) + ".", "bad_request")
    limit = 4 * 1024 * 1024 if fmt == "ttml" else LYRICS_MAX_BYTES
    if len(content.encode()) > limit:
        raise _err(413, "Lyrics too large.", "payload_too_large")
    if fmt in ("plain", "lrc") and not content.strip():
        raise _err(400, "Lyrics are empty.", "bad_request")
    if fmt == "ttml":
        if "<tt" not in content:
            raise _err(400, "Invalid TTML: missing <tt> root.", "bad_request")
        if "DOCTYPE" in content or "ENTITY" in content:
            raise _err(400, "DOCTYPE/ENTITY not allowed.", "bad_request")
    elif fmt == "lrc" and not _LRC_TS.search(content):
        raise _err(400, "Invalid LRC: no timestamps found.", "bad_request")


def archive_current(conn: sqlite3.Connection, track_id: str, by: Optional[str]) -> None:
    """Copy the current v1_lyrics row (if any) to the history and prune to HISTORY_KEEP."""
    cur = conn.execute("SELECT format, content, source, updated_by, updated_at FROM v1_lyrics WHERE track_id=?",
                       (track_id,)).fetchone()
    if not cur:
        return
    conn.execute(
        """INSERT INTO v1_lyrics_history(track_id,format,content,source,updated_by,updated_at,archived_at,archived_by)
           VALUES (?,?,?,?,?,?,?,?)""",
        (track_id, cur["format"], cur["content"], cur["source"], cur["updated_by"], cur["updated_at"], _now(), by),
    )
    conn.execute(
        """DELETE FROM v1_lyrics_history WHERE track_id=? AND id NOT IN
           (SELECT id FROM v1_lyrics_history WHERE track_id=? ORDER BY id DESC LIMIT ?)""",
        (track_id, track_id, HISTORY_KEEP),
    )


def _reindex(track_id: str) -> None:
    """Keep the lyric-phrase search index in sync; never fails a save."""
    try:
        from . import lyrics_fts
        lyrics_fts.reindex(track_id)
    except Exception as exc:  # noqa: BLE001
        logger.warning("lyrics FTS reindex failed for %s: %s", track_id, type(exc).__name__)


def save_lyrics(track_id: str, fmt: str, content: str, user_id: str, source: Optional[str]) -> str:
    """Upsert the top-priority lyrics of a track, archiving the previous version.
    Returns the updated_at timestamp."""
    now = _now()
    with connect() as conn:
        archive_current(conn, track_id, user_id)
        conn.execute(
            """INSERT INTO v1_lyrics(track_id,format,content,updated_at,updated_by,source)
               VALUES(?,?,?,?,?,?)
               ON CONFLICT(track_id) DO UPDATE SET
               format=excluded.format,content=excluded.content,updated_at=excluded.updated_at,
               updated_by=excluded.updated_by,source=excluded.source""",
            (track_id, fmt, content, now, user_id, source),
        )
    _reindex(track_id)
    return now


def delete_lyrics_row(track_id: str, by: str) -> bool:
    with connect() as conn:
        archive_current(conn, track_id, by)
        deleted = conn.execute("DELETE FROM v1_lyrics WHERE track_id=?", (track_id,)).rowcount > 0
    _reindex(track_id)
    return deleted


# ---------------------------------------------------------------------------
# Save / delete (any signed-in user)
# ---------------------------------------------------------------------------

class UserLyricsBody(BaseModel):
    format: str
    content: str
    source: Optional[str] = None


@router.put("/tracks/{track_id}/lyrics")
async def put_user_lyrics(track_id: str, body: UserLyricsBody, account: dict = Depends(require_trusted)):
    _require_track(track_id)
    _limit("lyrics_save", account["id"], SAVE_PER_MIN)
    validate_lyrics(body.format, body.content, allow_ttml=False)
    src = (body.source or "manual").strip().lower()
    if src not in SOURCE_LABELS or src == "admin":
        src = "manual"
    at = save_lyrics(track_id, body.format, body.content, account["id"], src)
    return {"format": body.format, "source": src, "updatedAt": at, "updatedBy": account["id"]}


@router.delete("/tracks/{track_id}/lyrics", status_code=204)
async def delete_user_lyrics(track_id: str, account: dict = Depends(require_trusted)):
    _require_track(track_id)
    with connect() as conn:
        row = conn.execute("SELECT updated_by FROM v1_lyrics WHERE track_id=?", (track_id,)).fetchone()
    if not row:
        raise _err(404, "No saved lyrics for this track.", "not_found")
    if not _is_admin(account) and row["updated_by"] != account["id"]:
        raise _err(403, "Only the author or an admin can delete these lyrics.", "forbidden")
    _limit("lyrics_save", account["id"], SAVE_PER_MIN)
    delete_lyrics_row(track_id, account["id"])
    return Response(status_code=204)


# ---------------------------------------------------------------------------
# Admin: history + revert
# ---------------------------------------------------------------------------

def _author_names(conn: sqlite3.Connection, ids: set) -> dict:
    out = {}
    for i in ids:
        if not i:
            continue
        r = conn.execute("SELECT username FROM v1_accounts WHERE id=?", (i,)).fetchone()
        out[i] = r["username"] if r else None
    return out


@router.get("/admin/tracks/{track_id}/lyrics/history")
async def lyrics_history(track_id: str, account: dict = Depends(require_admin)):
    _require_track(track_id)
    with connect() as conn:
        rows = conn.execute("SELECT * FROM v1_lyrics_history WHERE track_id=? ORDER BY id DESC LIMIT ?",
                            (track_id, HISTORY_KEEP)).fetchall()
        cur = conn.execute("SELECT format, source, updated_by, updated_at FROM v1_lyrics WHERE track_id=?",
                           (track_id,)).fetchone()
        names = _author_names(conn, {r["updated_by"] for r in rows} | ({cur["updated_by"]} if cur else set()))
    def _lines(r) -> int:
        c = r["content"]
        if r["format"] == "ttml":
            return len(re.findall(r"<p\b", c))
        return sum(1 for ln in c.splitlines() if ln.strip())

    return {
        # app-facing list (`by` = username, `lines` = number of non-empty lines); the older
        # `versions` list below is kept for existing clients.
        "items": [{"id": r["id"], "at": r["archived_at"], "by": names.get(r["updated_by"]),
                   "source": r["source"], "format": r["format"], "lines": _lines(r)} for r in rows],
        "current": {"format": cur["format"], "source": cur["source"], "updatedBy": cur["updated_by"],
                    "updatedByName": names.get(cur["updated_by"]), "updatedAt": cur["updated_at"]} if cur else None,
        "versions": [{
            "id": r["id"], "format": r["format"], "source": r["source"], "updatedBy": r["updated_by"],
            "updatedByName": names.get(r["updated_by"]), "updatedAt": r["updated_at"],
            "archivedAt": r["archived_at"], "size": len(r["content"]), "preview": r["content"][:200],
        } for r in rows],
    }


class RevertBody(BaseModel):
    versionId: int


@router.post("/admin/tracks/{track_id}/lyrics/history/{version_id}/revert")
async def lyrics_revert_alias(track_id: str, version_id: int, account: dict = Depends(require_admin)):
    """Same as POST .../lyrics/revert {versionId}, without a body."""
    return await lyrics_revert(track_id, RevertBody(versionId=version_id), account)


@router.post("/admin/tracks/{track_id}/lyrics/revert")
async def lyrics_revert(track_id: str, body: RevertBody, account: dict = Depends(require_admin)):
    _require_track(track_id)
    now = _now()
    with connect() as conn:
        v = conn.execute("SELECT * FROM v1_lyrics_history WHERE id=? AND track_id=?",
                         (body.versionId, track_id)).fetchone()
        if not v:
            raise _err(404, "Version not found.", "not_found")
        archive_current(conn, track_id, account["id"])
        conn.execute(
            """INSERT INTO v1_lyrics(track_id,format,content,updated_at,updated_by,source)
               VALUES(?,?,?,?,?,?)
               ON CONFLICT(track_id) DO UPDATE SET
               format=excluded.format,content=excluded.content,updated_at=excluded.updated_at,
               updated_by=excluded.updated_by,source=excluded.source""",
            (track_id, v["format"], v["content"], now, account["id"], v["source"] or "admin"),
        )
    _reindex(track_id)
    return {"format": v["format"], "source": v["source"], "updatedAt": now, "revertedFrom": v["id"]}
