"""
"Wrong lyrics" reports (any signed-in user) and their admin e-mail notification.

  POST /v1/tracks/{id}/lyrics/report                 {reason, comment?}
  GET  /v1/admin/lyrics/reports?status=open
  POST /v1/admin/lyrics/reports/{id}/resolve         {action: resolved|dismissed, note?}

Table `v1_lyrics_reports` (migration 18); one OPEN report per user + track. Each new report
is queued (`v1_lyrics_report_queue`) and e-mailed to NOCTURNE_ADMIN_NOTIFY_EMAIL (when set
and SMTP is configured) after the commit, in the background:
  * debounce: at most one e-mail per DEBOUNCE_MIN minutes; reports arriving in between are
    sent together as ONE digest when the window ends (`mail_loop` flushes every 30 s);
  * the mailer's daily cap applies; a failed send keeps the queue and is retried in the
    next window (rows older than 24 h are dropped);
  * e-mail trouble never fails the API call.
"""
from __future__ import annotations

import asyncio
import json
import logging
import secrets
import sqlite3
from datetime import datetime, timedelta, timezone
from typing import Optional
from zoneinfo import ZoneInfo

import database as nova_db

from . import config, emails, mailer, uploads
from .db import connect

logger = logging.getLogger(__name__)

REASONS = ("wrong_song", "out_of_sync", "incomplete", "other")
STATUSES = ("open", "resolved", "dismissed")
COMMENT_MAX = 500
DEBOUNCE_MIN = 10
FLUSH_EVERY_S = 30
QUEUE_MAX_AGE_H = 24
NOTE_MAX = 500


class DuplicateReport(Exception):
    pass


def _now() -> datetime:  # patched in tests
    return datetime.now(timezone.utc)


def _iso(dt: datetime) -> str:
    return dt.isoformat()


def snapshot(track_id: str) -> dict:
    """What the player serves right now: source (+ origin) and a version id."""
    conn = connect()
    try:
        st = conn.execute("SELECT format, source, updated_by, updated_at FROM v1_lyrics WHERE track_id=?",
                          (track_id,)).fetchone()
        if st:
            h = conn.execute("SELECT MAX(id) FROM v1_lyrics_history WHERE track_id=?", (track_id,)).fetchone()[0]
            return {"source": "stored", "origin": st["source"], "format": st["format"],
                    "updatedAt": st["updated_at"], "historyId": h}
        a = conn.execute("SELECT status, source, lrclib_id, fetched_at FROM v1_lyrics_auto WHERE track_id=?",
                         (track_id,)).fetchone()
        if a and a["status"] == "found":
            return {"source": "auto", "origin": a["source"], "lrclibId": a["lrclib_id"], "fetchedAt": a["fetched_at"]}
    finally:
        conn.close()
    row = nova_db.get_track(track_id) or {}
    from . import lyrics_auto
    if lyrics_auto.read_lrc(row.get("file_path")):
        return {"source": "lrcFile"}
    return {"source": "none"}


def create_report(track_id: str, user_id: str, reason: str, comment: Optional[str] = None) -> dict:
    """Insert the report (+ mail queue row) in ONE transaction. Raises DuplicateReport."""
    rid = secrets.token_hex(8)
    now = _iso(_now())
    snap = json.dumps(snapshot(track_id))
    conn = connect()
    try:
        try:
            conn.execute(
                """INSERT INTO v1_lyrics_reports(id, track_id, user_id, reason, comment, created_at, status, lyrics_snapshot)
                   VALUES (?,?,?,?,?,?, 'open', ?)""",
                (rid, track_id, user_id, reason, (comment or "").strip()[:COMMENT_MAX] or None, now, snap))
        except sqlite3.IntegrityError:
            raise DuplicateReport() from None
        if notify_enabled():
            conn.execute("INSERT OR IGNORE INTO v1_lyrics_report_queue(report_id, queued_at) VALUES (?,?)", (rid, now))
        conn.commit()
    finally:
        conn.close()
    return {"id": rid, "status": "open", "createdAt": now}


# ── admin ─────────────────────────────────────────────────────────────────────

def list_reports(status: Optional[str] = "open", limit: int = 200) -> list[dict]:
    conn = connect()
    try:
        sql = ("SELECT r.*, a.username AS uname, a.display_name AS dname FROM v1_lyrics_reports r "
               "LEFT JOIN v1_accounts a ON a.id = r.user_id ")
        args: list = []
        if status in STATUSES:
            sql += "WHERE r.status=? "
            args.append(status)
        sql += "ORDER BY r.created_at DESC LIMIT ?"
        args.append(limit)
        try:
            rows = conn.execute(sql, args).fetchall()
        except sqlite3.OperationalError:       # accounts without display_name
            rows = conn.execute(sql.replace(", a.display_name AS dname", ", NULL AS dname"), args).fetchall()
    finally:
        conn.close()
    from . import catalog
    from .mapping import track_to_wire
    cat = catalog.current()
    out = []
    unseen = uploads.unseen()
    for r in rows:
        if r["track_id"] in unseen:         # public when it was reported
            continue
        t = nova_db.get_track(r["track_id"])
        wire = track_to_wire(t, cat=cat) if t else None
        track = {"id": r["track_id"],
                 "title": (wire or {}).get("title") or "(deleted track)",
                 "artist": ", ".join(a["name"] for a in (wire or {}).get("artists") or []) if wire else ""}
        if wire and wire.get("artwork"):
            track["artwork"] = wire["artwork"]
        try:
            snap = json.loads(r["lyrics_snapshot"] or "null")
        except ValueError:
            snap = None
        out.append({"id": r["id"], "track": track,
                    "user": {"id": r["user_id"], "name": r["uname"] or r["user_id"]},
                    "reason": r["reason"], "comment": r["comment"] or "", "createdAt": r["created_at"],
                    "status": r["status"], "resolvedBy": r["resolved_by"], "resolvedAt": r["resolved_at"],
                    "note": r["resolution_note"], "lyricsSnapshot": snap})
    return out


def resolve_report(report_id: str, admin_id: str, action: str, note: Optional[str] = None) -> Optional[dict]:
    """None when the report does not exist; raises ValueError when it is not open."""
    conn = connect()
    try:
        r = conn.execute("SELECT status FROM v1_lyrics_reports WHERE id=?", (report_id,)).fetchone()
        if not r:
            return None
        if r["status"] != "open":
            raise ValueError("not open")
        at = _iso(_now())
        conn.execute("UPDATE v1_lyrics_reports SET status=?, resolved_by=?, resolved_at=?, resolution_note=? WHERE id=?",
                     (action, admin_id, at, (note or "").strip()[:NOTE_MAX] or None, report_id))
        conn.execute("DELETE FROM v1_lyrics_report_queue WHERE report_id=?", (report_id,))
        conn.commit()
    finally:
        conn.close()
    return {"id": report_id, "status": action, "resolvedAt": at}


# ── e-mail (debounced digest) ─────────────────────────────────────────────────

def notify_enabled() -> bool:
    return bool(config.ADMIN_NOTIFY_EMAIL) and mailer.is_configured()


def _madrid(iso: str) -> str:
    try:
        dt = datetime.fromisoformat(iso)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(ZoneInfo("Europe/Madrid")).strftime("%d/%m/%Y %H:%M")
    except ValueError:
        return iso


def flush_due_sync(force: bool = False) -> int:
    """Send the queued reports as ONE e-mail when the debounce window is over. Returns how
    many reports were sent. Never raises."""
    try:
        return _flush(force)
    except Exception as exc:  # noqa: BLE001
        logger.warning("lyrics_reports: e-mail flush failed: %s", type(exc).__name__)
        return 0


_flush_lock = __import__("threading").Lock()


def _flush(force: bool) -> int:
    with _flush_lock:
        conn = connect()
        try:
            now = _now()
            conn.execute("DELETE FROM v1_lyrics_report_queue WHERE queued_at < ?",
                         (_iso(now - timedelta(hours=QUEUE_MAX_AGE_H)),))
            conn.commit()
            q = conn.execute("SELECT report_id FROM v1_lyrics_report_queue ORDER BY queued_at").fetchall()
            if not q:
                return 0
            if not notify_enabled():
                conn.execute("DELETE FROM v1_lyrics_report_queue")
                conn.commit()
                return 0
            last = conn.execute("SELECT last_sent_at FROM v1_lyrics_report_mail WHERE id=1").fetchone()
            if last and last[0] and not force:
                try:
                    if now - datetime.fromisoformat(last[0]) < timedelta(minutes=DEBOUNCE_MIN):
                        return 0
                except ValueError:
                    pass
            ids = [r[0] for r in q]
            items = []
            for rid in ids:
                r = conn.execute(
                    "SELECT r.*, a.username AS uname FROM v1_lyrics_reports r "
                    "LEFT JOIN v1_accounts a ON a.id=r.user_id WHERE r.id=?", (rid,)).fetchone()
                if not r or r["status"] != "open" or uploads.is_closed(r["track_id"]):
                    continue
                t = nova_db.get_track(r["track_id"]) or {}
                items.append({"title": t.get("title") or "(pista eliminada)", "artist": t.get("artist") or "",
                              "user": r["uname"] or r["user_id"], "reason": r["reason"],
                              "comment": r["comment"], "when": _madrid(r["created_at"])})
            mark = _iso(now)
            if items:
                subject, text, html = emails.lyrics_reports_email(items)
                try:
                    mailer.send_mail(config.ADMIN_NOTIFY_EMAIL, subject, text, html)
                except mailer.MailError as exc:
                    # keep the queue; try again in the next window (also on the daily cap)
                    logger.warning("lyrics_reports: notification not sent [%s]", exc.code)
                    conn.execute("INSERT INTO v1_lyrics_report_mail(id,last_sent_at) VALUES (1,?) "
                                 "ON CONFLICT(id) DO UPDATE SET last_sent_at=excluded.last_sent_at", (mark,))
                    conn.commit()
                    return 0
            conn.executemany("DELETE FROM v1_lyrics_report_queue WHERE report_id=?", [(i,) for i in ids])
            conn.execute("INSERT INTO v1_lyrics_report_mail(id,last_sent_at) VALUES (1,?) "
                         "ON CONFLICT(id) DO UPDATE SET last_sent_at=excluded.last_sent_at", (mark,))
            conn.commit()
            logger.info("lyrics_reports: notification sent (%d report(s))", len(items))
            return len(items)
        finally:
            conn.close()


_tasks: set = set()


def kick() -> None:
    """Fire-and-forget flush after a new report (needs a running loop; otherwise the
    background loop picks it up)."""
    try:
        t = asyncio.get_running_loop().create_task(asyncio.to_thread(flush_due_sync))
    except RuntimeError:
        return
    _tasks.add(t)
    t.add_done_callback(_tasks.discard)


async def mail_loop() -> None:
    while True:
        await asyncio.sleep(FLUSH_EVERY_S)
        await asyncio.to_thread(flush_due_sync)
