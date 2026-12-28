"""
Periodic retry of lyrics that were not found (background task started in setup_nocturne).

Every RUN_EVERY_S (6 h) up to MAX_PER_RUN tracks whose automatic lyrics are `not_found`
or `retry_later` are looked up again, oldest first, with the polite per-site limiters
(LRCLIB 2 req/s, Genius >= 3 s apart, shared cool-downs):
  * not_found is retried after a progressive backoff by number of attempts:
    6 h, 24 h, 3 d, 7 d (then every 7 d);
  * retry_later is retried once its cool-down (retry_at) is over.
Tracks that have lyrics from any other source (stored, real .lrc ...) are skipped.
Single worker: an asyncio task + a process lock. Each run is recorded in
`v1_lyrics_retry_runs`; GET /v1/admin/lyrics/retry-status shows last / next run.
"""
from __future__ import annotations

import asyncio
import logging
import threading
import time
from datetime import datetime, timedelta, timezone
from typing import Optional

import database as nova_db

from . import lifecycle, lyrics_auto, lyrics_status, uploads
from .db import connect

logger = logging.getLogger(__name__)

RUN_EVERY_S = 6 * 3600
FIRST_RUN_DELAY_S = 600
MAX_PER_RUN = 150
BACKOFF_H = (6, 24, 72, 168)
MAX_CONSECUTIVE_ERRORS = 5

_run_lock = threading.Lock()
_state: dict = {"next_run": None, "running": False}


def _now() -> datetime:  # patched in tests
    return datetime.now(timezone.utc)


def _parse(ts: Optional[str]) -> Optional[datetime]:
    try:
        d = datetime.fromisoformat(ts or "")
    except ValueError:
        return None
    return d if d.tzinfo else d.replace(tzinfo=timezone.utc)


def backoff_for(attempts: int) -> timedelta:
    return timedelta(hours=BACKOFF_H[max(0, min(attempts - 1, len(BACKOFF_H) - 1))])


def due_rows(now: Optional[datetime] = None) -> list[dict]:
    now = now or _now()
    conn = connect()
    try:
        rows = [dict(r) for r in conn.execute(
            "SELECT track_id, status, fetched_at, retry_at, attempts FROM v1_lyrics_auto "
            "WHERE status IN ('not_found','retry_later') ORDER BY fetched_at")]
    finally:
        conn.close()
    out = []
    for r in rows:
        if r["status"] == lyrics_auto.STATUS_RETRY_LATER:
            at = _parse(r["retry_at"])
            if at is None or at <= now:
                out.append(r)
        else:
            at = _parse(r["fetched_at"])
            if at is None or at + backoff_for(int(r["attempts"] or 1)) <= now:
                out.append(r)
    return out


def candidates(limit: int, now: Optional[datetime] = None) -> list[dict]:
    """Library tracks (dicts) due for a retry that still have no lyrics from any source."""
    tracks = []
    for r in due_rows(now):
        t = nova_db.get_track(r["track_id"])
        if t:
            tracks.append(t)
    if not tracks:
        return []
    st = lyrics_status.compute(tracks)
    return [t for t in tracks if st[t["id"]][0] == lyrics_status.NONE][:limit]


@uploads.as_server()       # all the songs, also when an administrator asks for it
def run_once(max_n: int = MAX_PER_RUN, trigger: str = "schedule") -> dict:
    """Blocking (call from a thread). Returns {checked, found, errors, retryLater}."""
    if not _run_lock.acquire(blocking=False):
        return {"skipped": "already running"}
    _state["running"] = True
    started = _now()
    conn = connect()
    cur = conn.execute("INSERT INTO v1_lyrics_retry_runs(started_at, trigger) VALUES (?,?)",
                       (started.isoformat(), trigger))
    run_id = cur.lastrowid
    conn.commit()
    conn.close()
    checked = found = errors = later = consecutive = 0
    try:
        for t in candidates(max_n, started):
            if lifecycle.stop_event.is_set():
                break
            try:
                from . import lyrics_cleanmeta
                lyrics_cleanmeta.ensure_meta(t)
            except Exception as exc:
                logger.warning("lyrics_retry: clean metadata failed: %s", type(exc).__name__)
            with lyrics_auto._workers:
                res = lyrics_auto.lookup(t)
            checked += 1
            if res.storable:
                lyrics_auto.store(t["id"], res)
                consecutive = 0
            else:
                errors += 1
                consecutive += 1
            if res.status == lyrics_auto.STATUS_FOUND:
                found += 1
            elif res.status == lyrics_auto.STATUS_RETRY_LATER:
                later += 1
            if consecutive >= MAX_CONSECUTIVE_ERRORS:
                logger.warning("lyrics_retry: stopping early after %d consecutive errors", consecutive)
                break
    finally:
        conn = connect()
        conn.execute("UPDATE v1_lyrics_retry_runs SET finished_at=?, checked=?, found=?, errors=? WHERE id=?",
                     (_now().isoformat(), checked, found, errors, run_id))
        conn.commit()
        conn.close()
        _state["running"] = False
        _run_lock.release()
    logger.info("lyrics_retry: %s run checked=%d found=%d retry_later=%d errors=%d",
                trigger, checked, found, later, errors)
    return {"checked": checked, "found": found, "errors": errors, "retryLater": later}


def status() -> dict:
    conn = connect()
    try:
        r = conn.execute("SELECT * FROM v1_lyrics_retry_runs ORDER BY id DESC LIMIT 1").fetchone()
    finally:
        conn.close()
    nxt = _state.get("next_run")
    return {
        "intervalHours": RUN_EVERY_S // 3600, "maxPerRun": MAX_PER_RUN,
        "running": bool(_state["running"]),
        "lastRun": {"startedAt": r["started_at"], "finishedAt": r["finished_at"], "checked": r["checked"],
                    "found": r["found"], "errors": r["errors"], "trigger": r["trigger"]} if r else None,
        "nextRunAt": datetime.fromtimestamp(nxt, timezone.utc).isoformat() if nxt else None,
        "pending": len(due_rows()),
    }


async def retry_loop() -> None:
    """Started once by setup_nocturne (single uvicorn worker)."""
    conn = connect()
    try:
        r = conn.execute("SELECT started_at FROM v1_lyrics_retry_runs ORDER BY id DESC LIMIT 1").fetchone()
    finally:
        conn.close()
    last = _parse(r["started_at"]) if r else None
    first = FIRST_RUN_DELAY_S
    if last:
        first = max(first, RUN_EVERY_S - (_now() - last).total_seconds())
    _state["next_run"] = time.time() + first
    await asyncio.sleep(first)
    while True:
        _state["next_run"] = time.time() + RUN_EVERY_S
        try:
            if lyrics_auto.lookups_enabled():
                await asyncio.to_thread(run_once, MAX_PER_RUN, "schedule")
        except Exception as exc:  # noqa: BLE001
            logger.warning("lyrics_retry: run failed: %s", type(exc).__name__)
        await asyncio.sleep(RUN_EVERY_S)
