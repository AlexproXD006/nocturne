"""
/v1/admin/* — Admin API (contract-exact implementation)
"""
from __future__ import annotations

import sys
import os
# NOVA backend modules (database, downloader, ...) live in <server root>/backend.
sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))), "backend"))

import io
import json
import logging
import secrets
import threading
import uuid
import zipfile
from datetime import datetime, timezone
from pathlib import Path
from typing import Annotated, Callable, Optional

from fastapi import APIRouter, Depends, HTTPException, UploadFile, File, Query, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import Response
from pydantic import BaseModel, Field, StringConstraints

from ..roles import require_admin
from ..db import connect
from ..mapping import avatar_images, track_to_wire, user_to_wire
from ..auth import create_account, get_account_by_id
from ..passwords import hash_password, MIN_PASSWORD_LEN
from .. import backups, catalog, catalog_sync, cleanup, config, ownership, sound, spotify
from ..routes_spotify import rate_limited_error

import database as nova_db

router = APIRouter(prefix="/admin", tags=["admin"])
logger = logging.getLogger(__name__)


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def _new_job_id() -> str:
    return "job_" + secrets.token_hex(10)


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _nova_status_to_wire(nova_status: str) -> str:
    return {
        "pending": "queued",
        "downloading": "running",
        "done": "done",
        "error": "failed",
        "cancelled": "cancelled",
    }.get(nova_status, "queued")


def _nova_job_to_wire(job: dict) -> dict:
    progress_raw = job.get("progress", 0)
    progress = (progress_raw / 100.0) if progress_raw is not None else None
    return {
        "id": job.get("id", ""),
        "kind": job.get("kind", "download"),
        "source": job.get("source"),
        "title": job.get("title") or job.get("url", ""),
        "status": _nova_status_to_wire(job.get("status", "pending")),
        "progress": progress,
        "message": job.get("message"),
        "error": job.get("error"),
        "trackIds": job.get("track_ids", []),
        "createdAt": job.get("created_at") or _now(),
        "finishedAt": job.get("finished_at"),
    }


def _admin_track(row: dict, cat: Optional[catalog.Catalog] = None) -> dict:
    t = track_to_wire(row, cat=cat)
    file_path = row.get("file_path", "")
    size = 0
    fmt = None
    if file_path and os.path.exists(file_path):
        try:
            size = os.path.getsize(file_path)
        except OSError:
            pass
        fmt = Path(file_path).suffix.lstrip(".").lower() or None

    # lyrics status
    with connect() as conn:
        lrow = conn.execute(
            "SELECT format FROM v1_lyrics WHERE track_id=?", (row["id"],)
        ).fetchone()
    lyrics_fmt = lrow["format"] if lrow else None

    t["addedAt"] = row.get("added_at")
    t["playCount"] = row.get("play_count") or 0
    t["sizeBytes"] = size
    if fmt:
        t["format"] = fmt
    t["lyrics"] = lyrics_fmt
    return t


def _admin_tracks(rows: list) -> list[dict]:
    """Songs exactly as GET /admin/tracks lists them."""
    from .. import lyrics_status
    statuses = lyrics_status.compute(rows)
    cat = catalog.current()
    items = [_admin_track(r, cat) for r in rows]
    for item, row in zip(items, rows):
        item["lyricsStatus"], item["lyricsSource"] = statuses[row["id"]]
    return items


# ---------------------------------------------------------------------------
# Server-side jobs (rescan, backup, restore)
# ---------------------------------------------------------------------------

_job_tasks: set = set()  # the event loop only keeps weak references to tasks


def _set_job(job_id: str, **fields) -> None:
    columns = ", ".join(f"{name}=?" for name in fields)
    with connect() as conn:
        conn.execute(f"UPDATE v1_jobs SET {columns} WHERE id=?", (*fields.values(), job_id))


def _start_job(kind: str, title: str, account: dict, work: Callable[[str], Optional[dict]],
               release: Optional[Callable[[], None]] = None) -> dict:
    """Record a job and run `work(job_id)` in a thread. It returns extra job columns to store;
    raising marks the job as failed."""
    import asyncio
    job_id = _new_job_id()
    created = _now()

    async def _run() -> None:
        try:
            _set_job(job_id, status="running")
            result = await run_in_threadpool(work, job_id)
            _set_job(job_id, status="done", finished_at=_now(), **(result or {}))
        except Exception as e:
            logger.warning("%s job failed: %s", kind, e)
            _set_job(job_id, status="failed", error=str(e), finished_at=_now())
        finally:
            if release:
                release()

    try:
        with connect() as conn:
            conn.execute(
                "INSERT INTO v1_jobs(id,kind,title,status,created_at,created_by,track_ids) VALUES(?,?,?,?,?,?,?)",
                (job_id, kind, title, "queued", created, account["id"], "[]"),
            )
        task = asyncio.create_task(_run())
    except BaseException:
        if release:
            release()
        raise
    _job_tasks.add(task)
    task.add_done_callback(_job_tasks.discard)
    return {"id": job_id, "kind": kind, "title": title, "status": "queued", "createdAt": created, "trackIds": []}


# ---------------------------------------------------------------------------
# Stats
# ---------------------------------------------------------------------------

@router.get("/stats")
async def admin_stats(account: dict = Depends(require_admin)):
    all_tracks = nova_db.get_all_tracks()

    cat = catalog.current()
    artist_count = sum(1 for a in cat.artists.values() if a.songs)

    all_playlists = nova_db.get_playlists()

    with connect() as conn:
        user_count = conn.execute("SELECT COUNT(*) FROM v1_accounts").fetchone()[0]
        active_jobs = conn.execute(
            "SELECT COUNT(*) FROM v1_jobs WHERE status NOT IN ('done','failed','cancelled')"
        ).fetchone()[0]
        play_count = conn.execute("SELECT COUNT(*) FROM v1_plays").fetchone()[0]

    # Also count active nova jobs
    try:
        from main import download_manager
        for j in download_manager.download_queue.values():
            if j.get("status") not in ("done", "error"):
                active_jobs += 1
    except Exception:
        pass

    music_dir = Path(config.MUSIC_ROOT)
    storage = sum(f.stat().st_size for f in music_dir.rglob("*") if f.is_file())
    try:
        import shutil
        free = shutil.disk_usage(config.MUSIC_ROOT).free
    except Exception:
        free = None

    result = {
        "tracks": len(all_tracks),
        "albums": len(cat.albums),
        "artists": artist_count,
        "playlists": len(all_playlists),
        "users": user_count,
        "storageBytes": storage,
        "plays": play_count,
        "activeJobs": active_jobs,
    }
    if free is not None:
        result["freeBytes"] = free
    return result


# ---------------------------------------------------------------------------
# Sources (search Spotify / YouTube)
# ---------------------------------------------------------------------------

@router.get("/sources/search")
async def search_sources(
    q: str = Query(..., min_length=1),
    source: str = Query("spotify"),
    account: dict = Depends(require_admin),
):
    from main import download_manager
    if source == "spotify":
        try:
            results = await download_manager.search_spotify(q)
            return {
                "results": [
                    {
                        "id": r.get("id") or secrets.token_hex(8),
                        "source": "spotify",
                        "kind": "track",
                        "title": r.get("title", ""),
                        "artist": r.get("artist", ""),
                        "album": r.get("album"),
                        "duration": int(r["duration_ms"] / 1000) if r.get("duration_ms") else None,
                        "artworkUrl": r.get("cover_url"),
                        "url": r.get("url"),
                    }
                    for r in results
                ]
            }
        except spotify.RateLimited as e:
            raise rate_limited_error(e) from None
        except Exception as e:
            raise HTTPException(status_code=503, detail={"message": f"Spotify search unavailable: {e}", "code": "source_error"})
    elif source == "youtube":
        try:
            results = await download_manager.search_youtube(q)
            return {
                "results": [
                    {
                        "id": r.get("id") or secrets.token_hex(8),
                        "source": "youtube",
                        "kind": "track",
                        "title": r.get("title", ""),
                        "artist": r.get("artist", ""),
                        "artworkUrl": r.get("thumbnail"),
                        "url": r.get("url"),
                    }
                    for r in results
                ]
            }
        except Exception as e:
            raise HTTPException(status_code=503, detail={"message": f"STREAM search unavailable: {e}", "code": "source_error"})
    else:
        raise HTTPException(status_code=400, detail={"message": "Unknown source.", "code": "bad_request"})


# ---------------------------------------------------------------------------
# Jobs (unified — downloads, imports, rescan, backup, restore)
# ---------------------------------------------------------------------------

@router.get("/jobs")
async def list_jobs(account: dict = Depends(require_admin)):
    try:
        from main import download_manager
        nova_jobs = list(download_manager.download_queue.values())
    except Exception:
        nova_jobs = []

    # Also pull from nocturne DB
    with connect() as conn:
        db_jobs = conn.execute(
            "SELECT * FROM v1_jobs ORDER BY created_at DESC LIMIT 100"
        ).fetchall()

    wire = [_nova_job_to_wire(j) for j in sorted(nova_jobs, key=lambda x: x.get("created_at", ""), reverse=True)]

    # Add Nocturne-only jobs (rescan, backup, restore) not in NOVA's queue
    nova_ids = {j.get("id") for j in nova_jobs}
    for row in db_jobs:
        nova_jid = row["nova_job_id"]
        if not nova_jid or nova_jid not in nova_ids:
            wire.append({
                "id": row["id"],
                "kind": row["kind"],
                "title": row["title"],
                "status": row["status"],
                "progress": row["progress"],
                "message": row["message"],
                "error": row["error"],
                "trackIds": json.loads(row["track_ids"] or "[]"),
                "createdAt": row["created_at"],
                "finishedAt": row["finished_at"],
            })

    return {"jobs": wire[:100]}


@router.get("/jobs/{job_id}")
async def get_job(job_id: str, account: dict = Depends(require_admin)):
    # Try nova in-memory queue first
    try:
        from main import download_manager
        job = download_manager.download_queue.get(job_id)
        if job:
            return _nova_job_to_wire(job)
    except Exception:
        pass

    with connect() as conn:
        row = conn.execute("SELECT * FROM v1_jobs WHERE id=? OR nova_job_id=?", (job_id, job_id)).fetchone()
    if not row:
        raise HTTPException(status_code=404, detail={"message": "Job not found.", "code": "not_found"})
    return {
        "id": row["id"],
        "kind": row["kind"],
        "title": row["title"],
        "status": row["status"],
        "progress": row["progress"],
        "createdAt": row["created_at"],
        "finishedAt": row["finished_at"],
    }


@router.delete("/jobs/{job_id}", status_code=204)
async def cancel_job(job_id: str, account: dict = Depends(require_admin)):
    try:
        from main import download_manager
        job = download_manager.download_queue.get(job_id)
        if job:
            status = job.get("status", "")
            if status in ("done", "error"):
                raise HTTPException(status_code=409, detail={"message": "Job already finished.", "code": "conflict"})
            job["status"] = "error"
            job["error"] = "Cancelled by admin"
            return Response(status_code=204)
    except HTTPException:
        raise
    except Exception:
        pass

    with connect() as conn:
        row = conn.execute("SELECT status FROM v1_jobs WHERE id=?", (job_id,)).fetchone()
        if not row:
            raise HTTPException(status_code=404, detail={"message": "Job not found.", "code": "not_found"})
        if row["status"] in ("done", "failed", "cancelled"):
            raise HTTPException(status_code=409, detail={"message": "Job already finished.", "code": "conflict"})
        conn.execute("UPDATE v1_jobs SET status='cancelled', finished_at=? WHERE id=?", (_now(), job_id))
    return Response(status_code=204)


# ---------------------------------------------------------------------------
# Downloads (POST only — the GET is via /jobs)
# ---------------------------------------------------------------------------

class DownloadBody(BaseModel):
    source: str = "spotify"
    id: Optional[str] = None
    url: Optional[str] = None


@router.post("/downloads", status_code=201)
async def start_download(body: DownloadBody, account: dict = Depends(require_admin)):
    from main import download_manager

    target = body.url or body.id
    if not target:
        raise HTTPException(status_code=400, detail={"message": "Provide id or url.", "code": "bad_request"})

    try:
        if body.source == "youtube" or (body.url and ("youtube" in body.url or "youtu.be" in body.url)):
            with ownership.adding_as(account["id"], "youtube"):
                nova_job_id = await download_manager.download_youtube(target, "", "")
        else:
            with ownership.adding_as(account["id"], "spotify"):
                nova_job_id = await download_manager.download_track(target, "", "")
    except Exception as e:
        raise HTTPException(status_code=503, detail={"message": str(e), "code": "download_error"})

    # Persist in Nocturne DB
    job_id = _new_job_id()
    with connect() as conn:
        conn.execute(
            """INSERT OR IGNORE INTO v1_jobs
               (id, kind, source, title, nova_job_id, status, created_at, created_by, track_ids)
               VALUES (?,?,?,?,?,?,?,?,?)""",
            (job_id, "download", body.source, target, nova_job_id, "queued", _now(), account["id"], "[]"),
        )

    job = download_manager.download_queue.get(nova_job_id) or {"id": nova_job_id, "status": "pending", "kind": "download"}
    return _nova_job_to_wire(job)


# ---------------------------------------------------------------------------
# Imports (Spotify/YouTube playlist URL)
# ---------------------------------------------------------------------------

class ImportBody(BaseModel):
    url: str


@router.post("/imports", status_code=201)
async def import_playlist(body: ImportBody, account: dict = Depends(require_admin)):
    from main import download_manager
    if not body.url:
        raise HTTPException(status_code=400, detail={"message": "url is required.", "code": "bad_request"})

    try:
        with ownership.adding_as(account["id"], "spotify"):
            nova_job_id = await download_manager.download_track(body.url, "", "")
    except Exception as e:
        raise HTTPException(status_code=503, detail={"message": str(e), "code": "import_error"})

    job_id = _new_job_id()
    with connect() as conn:
        conn.execute(
            """INSERT OR IGNORE INTO v1_jobs
               (id, kind, source, title, nova_job_id, status, created_at, created_by, track_ids)
               VALUES (?,?,?,?,?,?,?,?,?)""",
            (job_id, "import", "url", body.url, nova_job_id, "queued", _now(), account["id"], "[]"),
        )

    job = download_manager.download_queue.get(nova_job_id) or {"id": nova_job_id, "status": "pending", "kind": "import"}
    wire = _nova_job_to_wire(job)
    wire["kind"] = "import"
    return wire


# ---------------------------------------------------------------------------
# Catalogue
# ---------------------------------------------------------------------------

@router.get("/catalog")
def catalog_status(account: dict = Depends(require_admin)):
    return catalog_sync.status()


@router.post("/catalog/refresh", status_code=202)
def refresh_catalog(account: dict = Depends(require_admin)):
    catalog_sync.refresh()
    return catalog_sync.status()


@router.get("/sound")
def sound_status(account: dict = Depends(require_admin)):
    return sound.status()


@router.post("/sound/refresh", status_code=202)
def refresh_sound(account: dict = Depends(require_admin)):
    sound.refresh()
    return sound.status()


# ---------------------------------------------------------------------------
# Library management
# ---------------------------------------------------------------------------

@router.get("/tracks")
async def list_tracks(
    q: Optional[str] = Query(None),
    lyrics: Optional[str] = Query(None, pattern="^(missing|present|unsynced|instrumental)$"),
    offset: int = Query(0, ge=0),
    limit: int = Query(50, ge=1, le=200),
    account: dict = Depends(require_admin),
):
    if q:
        try:
            rows = nova_db.search_tracks_fts(q)
        except Exception:
            rows = nova_db.search_tracks(q)
    else:
        rows = nova_db.get_all_tracks()

    statuses: dict = {}
    if lyrics in ("missing", "present", "unsynced", "instrumental"):
        from .. import lyrics_status
        statuses = await run_in_threadpool(lyrics_status.compute, rows)
        rows = [r for r in rows if lyrics_status.matches(statuses[r["id"]][0], lyrics)]

    total = len(rows)
    page = rows[offset: offset + limit]
    cat = catalog.current()
    items = [_admin_track(r, cat) for r in page]
    if page:
        from .. import lyrics_status
        st = statuses or await run_in_threadpool(lyrics_status.compute, page)
        for it, r in zip(items, page):
            it["lyricsStatus"], it["lyricsSource"] = st[r["id"]]
    return {"items": items, "offset": offset, "limit": limit, "total": total}


@router.get("/lyrics/coverage")
async def lyrics_coverage(account: dict = Depends(require_admin)):
    """How many tracks have lyrics from ANY source the player serves (see lyrics_status.py)."""
    from .. import lyrics_status
    rows = nova_db.get_all_tracks()
    return await run_in_threadpool(lyrics_status.coverage, rows)


@router.delete("/tracks/{track_id}", status_code=204)
def delete_track(track_id: str, account: dict = Depends(require_admin)):
    """Hides the song: the file stays on disk and it can be brought back."""
    if not nova_db.hide_track(track_id, account["id"]):
        raise HTTPException(status_code=404, detail={"message": "Track not found.", "code": "not_found"})
    return Response(status_code=204)


@router.get("/library/hidden")
def list_hidden_tracks(
    offset: int = Query(0, ge=0),
    limit: int = Query(50, ge=1, le=200),
    account: dict = Depends(require_admin),
):
    rows, total = nova_db.get_hidden_tracks(offset, limit)
    cat = catalog.current()
    items = [{**_admin_track(r, cat), "hiddenAt": r["hidden_at"]} for r in rows]
    return {"items": items, "offset": offset, "limit": limit, "total": total}


@router.post("/library/hidden/{track_id}/restore")
def restore_hidden_track(track_id: str, account: dict = Depends(require_admin)):
    hidden = nova_db.get_hidden_track(track_id)
    if hidden and not os.path.isfile(hidden.get("file_path") or ""):
        raise HTTPException(status_code=409, detail={"message": "The file of this track is gone.", "code": "file_missing"})
    row = nova_db.unhide_track(track_id) if hidden else None
    if not row:
        raise HTTPException(status_code=404, detail={"message": "Track not found.", "code": "not_found"})
    return _admin_track(row)


# ---------------------------------------------------------------------------
# Cleanup: proposals, manual edits and their undo (see cleanup.py)
# ---------------------------------------------------------------------------

_Title = Annotated[str, StringConstraints(strip_whitespace=True, min_length=1, max_length=300)]
_Name = Annotated[str, StringConstraints(strip_whitespace=True, max_length=300)]


class TrackFields(BaseModel):
    title: _Title = None  # may be left out, never null
    artist: Optional[_Name] = None
    album: Optional[_Name] = None


class CleanupItem(BaseModel):
    id: str
    after: Optional[TrackFields] = None
    keep: Optional[str] = None


class CleanupApplyBody(BaseModel):
    items: list[CleanupItem] = Field(min_length=1, max_length=50)
    batchId: Optional[str] = None  # an earlier call's, to add to it without another backup


class CleanupIgnoreBody(BaseModel):
    ids: list[str]


class CleanupUndoBody(BaseModel):
    ids: Optional[list[str]] = None
    batchId: Optional[str] = None


@router.patch("/tracks/{track_id}")
def edit_track(track_id: str, body: TrackFields, account: dict = Depends(require_admin)):
    _reject_during_restore()
    try:
        edited = cleanup.edit(track_id, body.model_dump(exclude_unset=True), account["id"])
    except backups.BackupError as e:
        raise _backup_http_error(e)
    except cleanup.Stale:
        raise HTTPException(status_code=409, detail={"message": "The track changed meanwhile.", "code": "conflict"})
    if edited is None:
        raise HTTPException(status_code=404, detail={"message": "Track not found.", "code": "not_found"})
    row, change_id = edited
    return {**_admin_tracks([row])[0], "changeId": change_id}


@router.post("/cleanup/scan", status_code=202)
async def scan_cleanup(account: dict = Depends(require_admin)):
    if not cleanup.begin_scan():
        raise HTTPException(status_code=409, detail={"message": "A scan is already running.", "code": "conflict"})

    def work(job_id: str) -> dict:
        def progress(done: int, total: int) -> None:
            if done % 10 == 0 or done == total:
                _set_job(job_id, progress=done / total)

        cleanup.scan(progress)
        return {"progress": 1.0}

    job = _start_job("cleanup", "Library cleanup", account, work, release=cleanup.end_scan)
    return {"jobId": job["id"]}


def _tracks_by_id(rows: list) -> dict[str, dict]:
    """One pass over every song a page mentions."""
    return {t["id"]: t for t in _admin_tracks(list({r["id"]: r for r in rows}.values()))}


def _cleanup_proposal(p: dict, wire: dict[str, dict]) -> dict:
    payload, rows = p["payload"], p["rows"]
    item = {"id": p["id"], "kind": p["kind"], "confidence": p["confidence"], "source": payload["source"]}
    tracks = [wire[r["id"]] for r in rows]
    if p["kind"] == "duplicate":
        counts = cleanup.usage_counts([r["id"] for r in rows])
        item["tracks"] = [{**t, **counts[t["id"]]} for t in tracks]
        item["keep"] = payload["keep"]
        return item
    item["track"] = tracks[0]
    item["after"] = payload["after"]
    if p["kind"] == "data":
        before = {k: rows[0][k] for k in ("title", "artist", "album")}
        if tracks[0]["artwork"]:
            before["coverUrl"] = tracks[0]["artwork"][-1]["url"]
        item["before"] = before
    return item


@router.get("/cleanup")
def get_cleanup(account: dict = Depends(require_admin)):
    proposals = cleanup.open_proposals()
    wire = _tracks_by_id([r for p in proposals for r in p["rows"]])
    return {"scan": cleanup.scan_state(), "items": [_cleanup_proposal(p, wire) for p in proposals]}


@router.post("/cleanup/apply")
def apply_cleanup(body: CleanupApplyBody, account: dict = Depends(require_admin)):
    _reject_during_restore()
    items = [{"id": i.id, "keep": i.keep, "after": i.after.model_dump(exclude_unset=True) if i.after else {}}
             for i in body.items]
    try:
        return cleanup.apply(items, account["id"], body.batchId)
    except backups.BackupError as e:
        raise _backup_http_error(e)
    except cleanup.UnknownBatch:
        raise HTTPException(status_code=400, detail={"message": "That batch can't be continued.", "code": "bad_request"})


@router.post("/cleanup/ignore", status_code=204)
def ignore_cleanup(body: CleanupIgnoreBody, account: dict = Depends(require_admin)):
    cleanup.ignore(body.ids)
    return Response(status_code=204)


@router.get("/cleanup/history")
def cleanup_history(
    offset: int = Query(0, ge=0),
    limit: int = Query(50, ge=1, le=200),
    account: dict = Depends(require_admin),
):
    changes, total = cleanup.history(offset, limit)
    wire = _tracks_by_id([r for c in changes for r in c.get("tracks", [])])
    items = []
    for c in changes:
        author = get_account_by_id(c["by"]) if c["by"] else None
        item = {**c, "by": author["username"] if author else None}
        if "tracks" in item:
            item["tracks"] = [wire[r["id"]] for r in item["tracks"]]
        items.append(item)
    return {"items": items, "offset": offset, "limit": limit, "total": total}


@router.post("/cleanup/undo")
def undo_cleanup(body: CleanupUndoBody, account: dict = Depends(require_admin)):
    _reject_during_restore()
    if not body.ids and not body.batchId:
        raise HTTPException(status_code=400, detail={"message": "Send ids or batchId.", "code": "bad_request"})
    return cleanup.undo(body.ids, body.batchId)


# ---------------------------------------------------------------------------
# Rescan
# ---------------------------------------------------------------------------

_scan_lock = threading.Lock()


def _scan_library(job_id: str, user_id: str) -> dict:
    import downloader as nova_dl

    def progress(done: int, total: int) -> None:
        if done % 25 == 0 or done == total:
            _set_job(job_id, progress=done / total)

    errors: list[str] = []
    added = nova_dl.scan_and_upsert(config.MUSIC_ROOT, on_progress=progress, errors=errors)
    ownership.found_by_scan(user_id, added)
    # Songs whose file is gone are only counted: nothing is removed.
    missing = sum(1 for r in nova_db.get_all_tracks() if not os.path.isfile(r.get("file_path") or ""))
    return {
        "track_ids": json.dumps([t["id"] for t in added]),
        "progress": 1.0,
        # The app parses this line to say it in the user's language.
        "message": f"New: {len(added)} · Errors: {len(errors)} · Missing: {missing}",
    }


@router.post("/library/rescan", status_code=201)
async def rescan_library(account: dict = Depends(require_admin)):
    if not _scan_lock.acquire(blocking=False):
        raise HTTPException(status_code=409, detail={"message": "A scan is already running.", "code": "conflict"})
    return _start_job("rescan", "Library rescan", account, lambda job_id: _scan_library(job_id, account["id"]), release=_scan_lock.release)


# ---------------------------------------------------------------------------
# Uploads
# ---------------------------------------------------------------------------

_UPLOAD_CHUNK = 1024 * 1024
_ALLOWED_EXTS = {".mp3", ".flac", ".ogg", ".opus", ".m4a", ".aac", ".wav"}


@router.post("/uploads", status_code=201)
async def upload_track(
    file: UploadFile = File(...),
    account: dict = Depends(require_admin),
):
    ext = Path(file.filename or "").suffix.lower()
    if ext not in _ALLOWED_EXTS:
        raise HTTPException(
            status_code=415,
            detail={"message": f"Unsupported file type: {ext}", "code": "unsupported_media_type"},
        )

    music_dir = Path(config.MUSIC_ROOT)
    uploads_dir = music_dir / "uploads"
    uploads_dir.mkdir(parents=True, exist_ok=True)
    dest = _unique_upload_dest(uploads_dir, file.filename or "", ext)

    # Stream to disk in chunks; the size limit is enforced while streaming so a
    # huge upload is never held in memory and is aborted as soon as it is over.
    written = 0
    try:
        with open(dest, "wb") as f:
            while True:
                chunk = await file.read(_UPLOAD_CHUNK)
                if not chunk:
                    break
                written += len(chunk)
                if written > config.UPLOAD_MAX_BYTES:
                    raise HTTPException(
                        status_code=413, detail={"message": "File too large.", "code": "payload_too_large"}
                    )
                f.write(chunk)
    except BaseException:
        try:
            dest.unlink()
        except Exception:
            pass
        raise

    try:
        # Module-level helpers (there is no `Downloader` class; the old import
        # raised ImportError, so every upload failed and the file was deleted).
        import downloader as nova_dl
        track_id = nova_dl._stable_id(str(dest))
        tags = nova_dl._read_tags(str(dest))
        cover_path = nova_dl._resolve_cover_path(str(dest))

        # _read_tags() defaults title to the saved file's stem; fall back to the
        # ORIGINAL filename ("Artist - Title.ext", timestamp prefixes stripped).
        title, artist = _upload_title_artist(tags, dest, file.filename or "")

        track = {
            "id": track_id,
            "title": title,
            "artist": artist,
            "album": tags.get("album", ""),
            "duration": tags.get("duration", 0),
            "file_path": str(dest),
            "cover_path": cover_path,
        }
        ownership.announce(ownership.Adder(account["id"], "upload"), track)
        nova_db.upsert_track(track)
        if not cover_path:
            # No embedded/sidecar art: look up official cover art in the background
            # (non-fatal; only auto-applied at the high-confidence threshold).
            try:
                import cover_art
                cover_art.auto_apply_cover_async(track)
            except Exception as exc:  # pragma: no cover - never fail the upload
                import logging
                logging.getLogger(__name__).warning("cover lookup not started: %s", exc)
        # Synced lyrics from LRCLIB in the background (non-fatal, stored in v1_lyrics_auto).
        try:
            from .. import lyrics_auto
            lyrics_auto.auto_fetch_async(track)
        except Exception as exc:  # pragma: no cover - never fail the upload
            import logging
            logging.getLogger(__name__).warning("lyrics lookup not started: %s", exc)
        row = nova_db.get_track(track_id)
        return _admin_track(row or track)
    except Exception as e:
        try:
            dest.unlink()
        except Exception:
            pass
        raise HTTPException(status_code=500, detail={"message": f"Upload failed: {e}", "code": "server_error"})


# ---------------------------------------------------------------------------
# Upload filename helpers
# ---------------------------------------------------------------------------

import re as _re
import time as _time
import unicodedata as _ud

_UPLOAD_STEM_MAX = 120
_UPLOAD_ALLOWED_PUNCT = set(" -_.,()[]&'!+#@")
_TS_PREFIX_RE = _re.compile(r"^\s*\d{10,14}[_\-\s]+")
_TRACKNO_PREFIX_RE = _re.compile(r"^\s*\d{1,3}\s*[.\-_)]\s+")


def _sanitize_upload_stem(filename: str) -> str:
    """
    Turn a client-supplied filename into a safe stem: no directories, no control
    characters, no '..', only Unicode letters/digits/spaces and basic punctuation,
    collapsed whitespace, at most 120 chars. Never empty.
    """
    name = _ud.normalize("NFC", filename or "")
    name = name.replace("\\", "/").split("/")[-1]          # drop any directory part
    stem = name.rsplit(".", 1)[0] if "." in name.strip(".") else name
    out = []
    for ch in stem:
        # letters, digits (any script) and basic punctuation; everything else
        # (control chars, separators, symbols, quotes, <>:|?* ...) becomes a space
        ok = _ud.category(ch)[0] in "LN" or ch in _UPLOAD_ALLOWED_PUNCT
        out.append(ch if ok else " ")
    stem = "".join(out)
    stem = _re.sub(r"\.{2,}", ".", stem)
    stem = _re.sub(r"\s+", " ", stem).strip(" .-_")
    stem = stem[:_UPLOAD_STEM_MAX].strip(" .-_")
    return stem or "upload"


def _unique_upload_dest(uploads_dir: Path, filename: str, ext: str) -> Path:
    """uploads/<epoch_ms>_<sanitized original name><ext> (ext already validated)."""
    stem = _sanitize_upload_stem(filename)
    ms = int(_time.time() * 1000)
    dest = uploads_dir / f"{ms}_{stem}{ext}"
    n = 1
    while dest.exists():
        dest = uploads_dir / f"{ms}_{stem} ({n}){ext}"
        n += 1
    return dest


def _meta_from_filename(filename: str) -> tuple[str, Optional[str]]:
    """'1777975625411_Artist - Title.m4a' -> ('Title', 'Artist'); else (stem, None)."""
    stem = _sanitize_upload_stem(filename)
    stem = _TS_PREFIX_RE.sub("", stem)
    stem = _TRACKNO_PREFIX_RE.sub("", stem).strip() or stem
    parts = _re.split(r"\s+[-–—]\s+", stem, maxsplit=1)
    if len(parts) == 2 and parts[0].strip() and parts[1].strip():
        return parts[1].strip(), parts[0].strip()
    return stem.strip(), None


def _upload_title_artist(tags: dict, dest: Path, original_filename: str) -> tuple[str, str]:
    tag_title = (tags.get("title") or "").strip()
    tag_artist = (tags.get("artist") or "").strip()
    if tag_title and tag_title != dest.stem:
        return tag_title, tag_artist
    title, artist = _meta_from_filename(original_filename or dest.name)
    return title, tag_artist or (artist or "")


# ---------------------------------------------------------------------------
# Lyrics
# ---------------------------------------------------------------------------

LYRICS_MAX_BYTES = 200 * 1024   # lrc / plain


class SetLyricsBody(BaseModel):
    format: str
    content: str


@router.put("/tracks/{track_id}/lyrics", status_code=204)
async def set_lyrics(track_id: str, body: SetLyricsBody, account: dict = Depends(require_admin)):
    if not nova_db.get_track(track_id):
        raise HTTPException(status_code=404, detail={"message": "Track not found.", "code": "not_found"})

    if body.format not in ("ttml", "lrc", "plain"):
        raise HTTPException(status_code=400, detail={"message": "format must be lrc, plain or ttml.", "code": "bad_request"})

    limit = 4 * 1024 * 1024 if body.format == "ttml" else LYRICS_MAX_BYTES
    if len(body.content.encode()) > limit:
        raise HTTPException(status_code=413, detail={"message": "Lyrics too large.", "code": "payload_too_large"})
    if body.format == "plain" and not body.content.strip():
        raise HTTPException(status_code=400, detail={"message": "Lyrics are empty.", "code": "bad_request"})

    # Basic validation
    if body.format == "ttml":
        if "<tt" not in body.content:
            raise HTTPException(status_code=400, detail={"message": "Invalid TTML: missing <tt> root.", "code": "bad_request"})
        if "DOCTYPE" in body.content or "ENTITY" in body.content:
            raise HTTPException(status_code=400, detail={"message": "DOCTYPE/ENTITY not allowed.", "code": "bad_request"})
    elif body.format == "lrc":
        import re
        if not re.search(r'\[\d+:\d+(?:[.:]\d+)?\]', body.content):
            raise HTTPException(status_code=400, detail={"message": "Invalid LRC: no timestamps found.", "code": "bad_request"})

    from ..routes_lyrics import save_lyrics  # archives the previous version (history)
    save_lyrics(track_id, body.format, body.content, account["id"], "admin")
    return Response(status_code=204)


@router.delete("/tracks/{track_id}/lyrics", status_code=204)
async def delete_lyrics(track_id: str, account: dict = Depends(require_admin)):
    if not nova_db.get_track(track_id):
        raise HTTPException(status_code=404, detail={"message": "Track not found.", "code": "not_found"})
    from ..routes_lyrics import delete_lyrics_row
    delete_lyrics_row(track_id, account["id"])
    return Response(status_code=204)


# ---------------------------------------------------------------------------
# Backups
# ---------------------------------------------------------------------------

_BACKUP_HTTP_STATUS = {"not_found": 404, "not_manual": 409, "part_missing": 400}


def _backup_http_error(e: backups.BackupError) -> HTTPException:
    return HTTPException(status_code=_BACKUP_HTTP_STATUS.get(e.code, 500), detail={"message": str(e), "code": e.code})


def _restore_running() -> HTTPException:
    return HTTPException(status_code=409, detail={"message": "A restore is running.", "code": "conflict"})


def _reject_during_restore() -> None:
    if backups.restore_in_progress():
        raise _restore_running()


async def _confirmed_body(request: Request) -> dict:
    try:
        body = await request.json()
    except Exception:
        body = {}
    if not isinstance(body, dict) or not body.get("confirm"):
        raise HTTPException(status_code=400, detail={"message": "Send {\"confirm\": true} to confirm.", "code": "bad_request"})
    return body


@router.get("/backups")
async def list_backups(account: dict = Depends(require_admin)):
    return {"backups": await run_in_threadpool(backups.list_backups)}


@router.post("/backups", status_code=201)
async def create_backup(account: dict = Depends(require_admin)):
    _reject_during_restore()

    def work(job_id: str) -> None:
        backups.create("manual")

    return _start_job("backup", "Database backup", account, work)


@router.post("/backups/{backup_id}/restore", status_code=202)
async def restore_backup(backup_id: str, request: Request, account: dict = Depends(require_admin)):
    body = await _confirmed_body(request)
    parts = body.get("parts")
    if parts is not None and (not isinstance(parts, list) or not parts or any(p not in backups.PARTS for p in parts)):
        raise HTTPException(status_code=400, detail={"message": "Unknown parts.", "code": "bad_request"})
    try:
        backups.check_parts(backup_id, parts)
    except backups.BackupError as e:
        raise _backup_http_error(e)
    if not backups.begin_restore():
        raise _restore_running()  # even if the other one has just ended: the lock is not ours

    def work(job_id: str) -> None:
        backups.restore(backup_id, parts)

    return _start_job("restore", f"Restore {backup_id}", account, work, release=backups.end_restore)


@router.delete("/backups/{backup_id}", status_code=204)
async def delete_backup(backup_id: str, request: Request, account: dict = Depends(require_admin)):
    await _confirmed_body(request)
    _reject_during_restore()
    try:
        await run_in_threadpool(backups.delete, backup_id)
    except backups.BackupError as e:
        raise _backup_http_error(e)
    return Response(status_code=204)


# ---------------------------------------------------------------------------
# Users
# ---------------------------------------------------------------------------

class CreateUserBody(BaseModel):
    username: str
    password: str
    displayName: Optional[str] = None
    role: str = "user"
    mustChangePassword: bool = True
    email: Optional[str] = None
    language: Optional[str] = None            # "es" (default) | "en": language of e-mails
    sendWelcomeEmail: Optional[bool] = None   # default: true when email present and SMTP configured


class UpdateUserBody(BaseModel):
    displayName: Optional[str] = None
    role: Optional[str] = None
    disabled: Optional[bool] = None
    password: Optional[str] = None
    mustChangePassword: Optional[bool] = None  # on password reset; default true
    email: Optional[str] = None                # "" / null clears it
    language: Optional[str] = None
    sendEmail: Optional[bool] = None           # with `password`: e-mail the new temporary password
    canStreamYoutube: Optional[bool] = None    # per-user YouTube streaming permission
    trusted: Optional[bool] = None             # false: may only listen and keep playlists (registration.py)
    approve: Optional[bool] = None             # true: lets a pending sign-up in


def _admin_user(r: dict) -> dict:
    return {
        "id": r["id"],
        "username": r["username"],
        "displayName": r["display_name"] or r["username"],
        "role": r["role"],
        "disabled": bool(r.get("disabled", 0)),
        "createdAt": r["created_at"],
        "lastLoginAt": r.get("last_login_at"),
        "mustChangePassword": bool(r.get("must_change_password", 0)),
        "email": r.get("email") or None,
        "language": r.get("language") or None,
        "canStreamYoutube": bool(r.get("can_stream_youtube", 0)),
        "avatar": avatar_images(r.get("avatar")),
        "trusted": bool(r.get("trusted", 1)),
        "pending": bool(r.get("pending", 0)),
        "selfRegistered": bool(r.get("self_registered", 0)),
    }


def _valid_email(raw):
    from ..auth import normalize_email, email_in_use  # noqa: F401
    try:
        return normalize_email(raw)
    except ValueError:
        raise HTTPException(status_code=400, detail={"message": "Invalid e-mail address.", "code": "invalid_email"})


async def _mail_result(to, builder, *args) -> dict:
    """Send one account e-mail; failures never raise (returned as {sent:false, error:code})."""
    from .. import mailer
    if not to:
        return {"sent": False, "error": "no_email"}
    if not mailer.is_configured():
        return {"sent": False, "error": "not_configured"}
    try:
        await mailer.send_mail_async(to, *builder(*args))
        return {"sent": True}
    except mailer.MailError as e:
        return {"sent": False, "error": e.code}
    except Exception:  # noqa: BLE001
        return {"sent": False, "error": "smtp_error"}


@router.get("/users")
async def list_users(account: dict = Depends(require_admin)):
    with connect() as conn:
        rows = [dict(r) for r in conn.execute(
            "SELECT * FROM v1_accounts ORDER BY created_at DESC"
        ).fetchall()]
    return {"users": [_admin_user(r) for r in rows]}


@router.post("/users", status_code=201)
async def create_user(body: CreateUserBody, account: dict = Depends(require_admin)):
    if len(body.password) < MIN_PASSWORD_LEN:
        raise HTTPException(status_code=400, detail={"message": f"Password must be at least {MIN_PASSWORD_LEN} characters.", "code": "bad_request"})
    if body.role not in ("admin", "user"):
        raise HTTPException(status_code=400, detail={"message": "role must be admin or user.", "code": "bad_request"})

    email = _valid_email(body.email)
    if body.language not in (None, "es", "en"):
        raise HTTPException(status_code=400, detail={"message": "language must be es or en.", "code": "bad_request"})
    from ..auth import email_in_use
    with connect() as conn:
        if conn.execute("SELECT id FROM v1_accounts WHERE username=? COLLATE NOCASE", (body.username,)).fetchone():
            raise HTTPException(status_code=409, detail={"message": "Username already exists.", "code": "conflict"})
    if email and email_in_use(email):
        raise HTTPException(status_code=409, detail={"message": "E-mail already in use.", "code": "email_taken"})

    user_id = create_account(username=body.username, password=body.password, display_name=body.displayName, role=body.role)
    with connect() as conn:
        conn.execute(
            "UPDATE v1_accounts SET must_change_password=?, email=?, language=? WHERE id=?",
            (1 if body.mustChangePassword else 0, email, body.language, user_id),
        )
    created = dict(get_account_by_id(user_id))
    out = _admin_user(created)

    # Welcome e-mail (after commit; never fails the creation). The temporary
    # password only travels in this message: it is not stored or logged.
    from .. import mailer, emails
    want = body.sendWelcomeEmail if body.sendWelcomeEmail is not None else bool(email and mailer.is_configured())
    if want:
        out["welcomeEmail"] = await _mail_result(
            email, emails.welcome_email, body.language, created.get("display_name") or "", created["username"], body.password)
    return out


@router.patch("/users/{user_id}")
async def update_user(user_id: str, body: UpdateUserBody, account: dict = Depends(require_admin)):
    target = get_account_by_id(user_id)
    if not target:
        raise HTTPException(status_code=404, detail={"message": "User not found.", "code": "not_found"})

    # Last-admin protection
    if body.role == "user" or body.disabled is True:
        if target["role"] == "admin":
            with connect() as conn:
                if conn.execute("SELECT COUNT(*) FROM v1_accounts WHERE role='admin' AND disabled=0").fetchone()[0] <= 1:
                    raise HTTPException(status_code=409, detail={"message": "Cannot demote or disable the last admin.", "code": "conflict"})

    updates, params = [], []
    new_email = None
    if "email" in body.model_fields_set:
        from ..auth import email_in_use
        new_email = _valid_email(body.email)
        if new_email and email_in_use(new_email, user_id):
            raise HTTPException(status_code=409, detail={"message": "E-mail already in use.", "code": "email_taken"})
        updates.append("email=?"); params.append(new_email)
    if body.language is not None:
        if body.language not in ("es", "en"):
            raise HTTPException(status_code=400, detail={"message": "language must be es or en.", "code": "bad_request"})
        updates.append("language=?"); params.append(body.language)
    if body.canStreamYoutube is not None:
        updates.append("can_stream_youtube=?"); params.append(1 if body.canStreamYoutube else 0)
    if body.trusted is not None:
        updates.append("trusted=?"); params.append(1 if body.trusted else 0)
    approved = body.approve is True and bool(target.get("pending"))
    if approved:
        updates += ["pending=0", "disabled=0"]
    if body.displayName is not None:
        updates.append("display_name=?"); params.append(body.displayName)
    if body.role is not None:
        if body.role not in ("admin", "user"):
            raise HTTPException(status_code=400, detail={"message": "role must be admin or user.", "code": "bad_request"})
        updates.append("role=?"); params.append(body.role)
    if body.disabled is not None and not approved:
        updates.append("disabled=?"); params.append(1 if body.disabled else 0)
        if not body.disabled and not approved:
            updates.append("pending=0")            # enabling an account that was waiting lets it in too
    if body.password is not None:
        if len(body.password) < MIN_PASSWORD_LEN:
            raise HTTPException(status_code=400, detail={"message": f"Password must be at least {MIN_PASSWORD_LEN} characters.", "code": "bad_request"})
        updates.append("password_hash=?"); params.append(hash_password(body.password))
        updates.append("password_changed_at=?"); params.append(_now())
        updates.append("must_change_password=?")
        params.append(1 if body.mustChangePassword is not False else 0)
        from ..tokens import revoke_all_user_families
        revoke_all_user_families(user_id)

    if updates:
        params.append(user_id)
        with connect() as conn:
            conn.execute(f"UPDATE v1_accounts SET {', '.join(updates)} WHERE id=?", params)

    updated = dict(get_account_by_id(user_id))
    out = _admin_user(updated)
    if approved and updated.get("email"):
        from .. import emails
        out["approvalEmail"] = await _mail_result(updated["email"], emails.approved_email, updated.get("language"),
                                                  updated.get("display_name") or updated["username"])
    if body.password is not None and body.sendEmail:
        from .. import emails
        out["passwordEmail"] = await _mail_result(
            updated.get("email"), emails.temp_password_email, updated.get("language"),
            updated.get("display_name") or "", updated["username"], body.password)
    return out


@router.delete("/users/{user_id}", status_code=204)
async def delete_user(user_id: str, account: dict = Depends(require_admin)):
    if user_id == account["id"]:
        raise HTTPException(status_code=409, detail={"message": "Cannot delete your own account.", "code": "conflict"})
    target = get_account_by_id(user_id)
    if not target:
        raise HTTPException(status_code=404, detail={"message": "User not found.", "code": "not_found"})
    if target["role"] == "admin":
        with connect() as conn:
            if conn.execute("SELECT COUNT(*) FROM v1_accounts WHERE role='admin' AND disabled=0").fetchone()[0] <= 1:
                raise HTTPException(status_code=409, detail={"message": "Cannot delete the last admin.", "code": "conflict"})
    from ..tokens import revoke_all_user_families
    revoke_all_user_families(user_id)
    with connect() as conn:
        conn.execute("DELETE FROM v1_accounts WHERE id=?", (user_id,))
        # Everything about the person, and what lets anybody in. Their playlists stay, no longer public.
        for table in ("v1_subsonic_queue", "v1_app_passwords", "v1_refresh_tokens", "v1_token_families", "v1_password_resets",
                      "v1_connect_sessions", "v1_plays", "v1_likes", "v1_mixes", "v1_eq_state", "v1_eq_presets",
                      "v1_spotify_tokens", "v1_spotify_imports", "v1_listenbrainz", "v1_listenbrainz_queue",
                      "v1_diagnostics", "v1_stems_usage", "v1_yt_usage"):
            conn.execute(f"DELETE FROM {table} WHERE user_id=?", (user_id,))
        conn.execute("DELETE FROM v1_playlist_shares WHERE playlist_id IN (SELECT playlist_id FROM v1_playlist_meta WHERE owner_id=?)",
                     (user_id,))
    from ..smart_playlists import delete_all as delete_smart_playlists
    delete_smart_playlists(user_id)
    from ..social import forget_account
    forget_account(user_id)
    ownership.forget_account(user_id)
    from ..avatars import remove_file
    remove_file(target.get("avatar"))
    return Response(status_code=204)


# ---------------------------------------------------------------------------
# Android signing keystore backup (admin only)
# ---------------------------------------------------------------------------

@router.get("/signing/keystore", include_in_schema=False)
async def download_signing_keystore(account: dict = Depends(require_admin)):
    """Download a zip backup of the Android release keystore + its credentials.

    Admin only. The keystore is password-protected; the password is included in
    the bundle so the admin can keep a complete, usable backup. Served with
    no-store so it is never cached.
    """
    ks_path = os.getenv("NOCTURNE_ANDROID_KEYSTORE", "").strip()
    alias = os.getenv("NOCTURNE_ANDROID_KEY_ALIAS", "nocturne").strip()
    pw = os.getenv("NOCTURNE_ANDROID_KEYSTORE_PASS", "")
    p = Path(ks_path) if ks_path else None
    if not p or not p.exists():
        raise HTTPException(
            status_code=404,
            detail={"message": "No Android signing keystore is configured.", "code": "not_found"},
        )
    info = (
        "NOCTURNE - Android release signing keystore backup\n"
        "==================================================\n\n"
        "*** KEEP THIS SAFE. NEVER LOSE IT. STORE SEVERAL COPIES. ***\n\n"
        "This keystore is the signing identity of the Nocturne Android app.\n"
        "Every app update MUST be signed with this same key, or Android will\n"
        "refuse to install the update over the existing app. If you lose this\n"
        "file OR its password, you can never update the installed app again\n"
        "(users would have to uninstall and reinstall from scratch).\n\n"
        f"Keystore file  : nocturne-release.keystore\n"
        f"Key alias      : {alias}\n"
        f"Store password : {pw}\n"
        f"Key password   : {pw}\n"
        f"Key            : RSA 2048, valid until 2054\n\n"
        "Verify fingerprint:\n"
        "  keytool -list -v -keystore nocturne-release.keystore\n\n"
        "Sign an unsigned release APK manually:\n"
        f"  apksigner sign --ks nocturne-release.keystore --ks-key-alias {alias} app-release.apk\n"
    )
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        z.write(str(p), arcname="nocturne-release.keystore")
        z.writestr("KEYSTORE-INFO.txt", info)
    data = buf.getvalue()
    return Response(
        content=data,
        media_type="application/zip",
        headers={
            "Content-Disposition": 'attachment; filename="nocturne-keystore-backup.zip"',
            "Cache-Control": "no-store",
            "Content-Length": str(len(data)),
        },
    )
