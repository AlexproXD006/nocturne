"""
Lyrics batch 2 endpoints (all under /v1):

  POST /tracks/{id}/lyrics/report              {reason, comment?}         any user, 10/h
  GET  /admin/lyrics/reports?status=open       admin
  POST /admin/lyrics/reports/{id}/resolve      {action, note?}            admin
  GET  /search/lyrics?q=&limit=20              search by lyric phrase
  GET  /tracks/{id}/lyrics/translation?to=<lang>
  POST /tracks/{id}/lyrics/publish-lrclib      opt-in publish to LRCLIB, 5/day
  GET  /admin/lyrics/retry-status              admin
  POST /admin/lyrics/retry-now                 admin
"""
from __future__ import annotations

import asyncio
import hashlib
import logging
from datetime import datetime, timezone
from typing import Optional

from fastapi import APIRouter, Depends, Query
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel

import database as nova_db

from . import lyrics_fts, lyrics_publish, lyrics_reports, lyrics_retry, lyrics_translate, ownership, ratelimit, uploads
from .auth import require_user
from .registration import require_trusted
from .db import connect
from .roles import require_admin
from .routes_lyrics import _err, _is_admin, _limit, _require_track

logger = logging.getLogger(__name__)
router = APIRouter(tags=["lyrics"])


def _limit_window(bucket: str, user_id: str, limit: int, window: int) -> None:
    wait = ratelimit._check((bucket, user_id), limit, window)
    if wait:
        raise _err(429, "Too many requests. Try again later.", "rate_limited", **{"Retry-After": str(wait)})


# ── B. reports ────────────────────────────────────────────────────────────────

class ReportBody(BaseModel):
    reason: str
    comment: Optional[str] = None


@router.post("/tracks/{track_id}/lyrics/report", status_code=201)
async def report_lyrics(track_id: str, body: ReportBody, account: dict = Depends(require_user)):
    _require_track(track_id)
    uploads.refuse_closed(track_id, account)        # administrators read the reports
    if body.reason not in lyrics_reports.REASONS:
        raise _err(400, "reason must be wrong_song, out_of_sync, incomplete or other.", "bad_request")
    if len(body.comment or "") > lyrics_reports.COMMENT_MAX:
        raise _err(400, f"comment is too long (max {lyrics_reports.COMMENT_MAX}).", "bad_request")
    _limit_window("lyrics_report", account["id"], 10, 3600)
    try:
        res = await run_in_threadpool(lyrics_reports.create_report, track_id, account["id"], body.reason, body.comment)
    except lyrics_reports.DuplicateReport:
        raise _err(409, "You already have an open report for this track.", "already_reported") from None
    lyrics_reports.kick()          # e-mail after the commit; never affects the response
    return res


@router.get("/admin/lyrics/reports")
async def admin_reports(status: str = Query("open", pattern="^(open|resolved|dismissed|all)$"),
                        account: dict = Depends(require_admin)):
    return await run_in_threadpool(lyrics_reports.list_reports, status)


class ResolveBody(BaseModel):
    action: str
    note: Optional[str] = None


@router.post("/admin/lyrics/reports/{report_id}/resolve")
async def admin_resolve(report_id: str, body: ResolveBody, account: dict = Depends(require_admin)):
    if body.action not in ("resolved", "dismissed"):
        raise _err(400, "action must be resolved or dismissed.", "bad_request")
    try:
        res = await run_in_threadpool(lyrics_reports.resolve_report, report_id, account["id"], body.action, body.note)
    except ValueError:
        raise _err(409, "This report is already closed.", "already_closed") from None
    if res is None:
        raise _err(404, "Report not found.", "not_found")
    return res


# ── D. search by lyric phrase ─────────────────────────────────────────────────

def search_lyrics_items(q: str, limit: int, user_id: str) -> list[dict]:
    from .mapping import tracks_to_wire
    from .routes_library import _liked_set
    liked = _liked_set(user_id)
    hits = lyrics_fts.search(q, limit, ownership.hidden_from(user_id))
    wires = tracks_to_wire([h["track"] for h in hits], liked)
    return [{"track": wire, "snippet": h["snippet"], "lineStart": h["lineStart"]}
            for h, wire in zip(hits, wires)]


@router.get("/search/lyrics")
async def search_by_lyrics(q: str = Query(..., min_length=1, max_length=200), limit: int = Query(20, ge=1, le=50),
                           account: dict = Depends(require_user)):
    _limit("lyrics_fts", account["id"], 60)
    return await run_in_threadpool(search_lyrics_items, q.strip(), limit, account["id"])


# ── E. translation ────────────────────────────────────────────────────────────

@router.get("/lyrics/translation/languages")
async def lyrics_translation_languages(account: dict = Depends(require_user)):
    return await run_in_threadpool(lyrics_translate.languages)


@router.get("/tracks/{track_id}/lyrics/translation")
async def lyrics_translation(track_id: str, to: str = Query(...), account: dict = Depends(require_trusted)):
    if to not in lyrics_translate.TARGETS:
        raise _err(400, "Unsupported target language.", "bad_request")
    row = _require_track(track_id)
    _limit("lyrics_translate", account["id"], 20)
    from .media import _lyrics_payload
    payload = await _lyrics_payload(track_id)
    try:
        return await lyrics_translate.translate_track(row, payload, to)
    except ValueError as exc:
        if isinstance(exc, lyrics_translate.SameLanguage):
            e = _err(422, "The lyrics are already in that language.", "same_language")
            e.detail["detected"] = exc.detected
            raise e from None
        raise _err(404, "This track has no lyrics to translate.", "not_found") from None
    except lyrics_translate.TranslationUnavailable:
        raise _err(422, "No translation is available for this song.", "translation_unavailable") from None


# ── G. publish to LRCLIB ──────────────────────────────────────────────────────

def _prepare_publish(track: dict, account: dict) -> dict:
    from . import lyrics_auto, lyrics_cleanmeta, lyrics_search
    conn = connect()
    try:
        r = conn.execute("SELECT format, content, updated_by FROM v1_lyrics WHERE track_id=?", (track["id"],)).fetchone()
    finally:
        conn.close()
    if not r or r["format"] != "lrc":
        raise _err(400, "Only synced (LRC) lyrics saved on this server can be published.", "no_synced_lyrics")
    if not _is_admin(account) and r["updated_by"] != account["id"]:
        raise _err(403, "Only the user who saved these lyrics (or an admin) can publish them.", "forbidden")
    synced = r["content"]
    plain = lyrics_auto.lrc_plain_text(synced) or ""
    if len([l for l in plain.splitlines() if l.strip()]) < lyrics_publish.MIN_TEXT_LINES:
        raise _err(400, "Too few lines to publish.", "bad_request")
    meta = lyrics_cleanmeta.get_meta(track["id"])
    title = (meta or {}).get("clean_title") or lyrics_search.clean_query(track.get("title") or "")
    artist = (meta or {}).get("clean_artist") or lyrics_search.clean_query(track.get("artist") or "")
    album = (meta or {}).get("clean_album") or (track.get("album") or "")
    dur = track.get("duration") or ((meta or {}).get("duration_ms") or 0) / 1000
    if not title or not artist or not dur:
        raise _err(400, "The track needs a title, an artist and a duration.", "bad_request")
    return {"title": title, "artist": artist, "album": album, "duration": int(round(float(dur))),
            "plain": plain, "synced": synced, "hash": hashlib.sha256(synced.encode()).hexdigest()}


@router.post("/tracks/{track_id}/lyrics/publish-lrclib")
async def publish_lrclib(track_id: str, account: dict = Depends(require_trusted)):
    if not lyrics_publish.enabled():
        raise _err(503, "Publishing to LRCLIB is disabled on this server.", "disabled")
    row = _require_track(track_id)
    uploads.refuse_closed(track_id, account)
    p = await run_in_threadpool(_prepare_publish, row, account)
    conn = connect()
    try:
        if conn.execute("SELECT 1 FROM v1_lyrics_published WHERE track_id=? AND content_hash=?",
                        (track_id, p["hash"])).fetchone():
            raise _err(409, "These lyrics were already published.", "already_published")
    finally:
        conn.close()
    _limit_window("lyrics_publish", account["id"], 5, 86400)
    try:
        await lyrics_publish.publish(p["title"], p["artist"], p["album"], p["duration"], p["plain"], p["synced"])
    except lyrics_publish.PublishError as exc:
        raise _err(502, str(exc), exc.code) from None
    conn = connect()
    try:
        conn.execute("INSERT OR IGNORE INTO v1_lyrics_published(track_id,user_id,content_hash,published_at) VALUES (?,?,?,?)",
                     (track_id, account["id"], p["hash"], datetime.now(timezone.utc).isoformat()))
        conn.commit()
    finally:
        conn.close()
    return {"published": True, "trackName": p["title"], "artistName": p["artist"]}


# ── F. retry status ───────────────────────────────────────────────────────────

@router.get("/admin/lyrics/retry-status")
async def retry_status(account: dict = Depends(require_admin)):
    return await run_in_threadpool(lyrics_retry.status)


@router.post("/admin/lyrics/retry-now", status_code=202)
async def retry_now(account: dict = Depends(require_admin)):
    if lyrics_retry._state["running"]:
        raise _err(409, "A retry run is already in progress.", "already_running")
    t = asyncio.get_running_loop().create_task(asyncio.to_thread(lyrics_retry.run_once, lyrics_retry.MAX_PER_RUN, "manual"))
    lyrics_reports._tasks.add(t)
    t.add_done_callback(lyrics_reports._tasks.discard)
    return {"started": True}
