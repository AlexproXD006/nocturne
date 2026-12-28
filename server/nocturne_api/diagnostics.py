"""
The mailbox of the administrators: what people suggest or say that fails, and what the apps and this server notice by
themselves.

POST   /v1/feedback                 any signed-in user: {type: idea | bug, message, version?, os?, device?, log?}
POST   /v1/diagnostics/crash        any signed-in user; body <= 64 KB JSON; rate limited
GET    /v1/admin/diagnostics        admin: the latest first
GET    /v1/admin/diagnostics/count  admin: {open}
PATCH  /v1/admin/diagnostics/{id}   admin: {done}
DELETE /v1/admin/diagnostics        admin: delete all; ?done=true, only what is done
DELETE /v1/admin/diagnostics/{id}   admin: delete one

The same crash is kept once, with how many times it has happened. Reports are scrubbed again server-side (URL query
strings, bearer tokens, JWTs, key=value secrets). The ones of the server only say where in the code it failed: the text
of an exception may carry something of somebody's.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import os
import re
import threading
import time
import traceback
import uuid
from datetime import datetime, timezone
from typing import Annotated, Any, Literal, Optional

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Query, Request, Response
from pydantic import BaseModel, StringConstraints

from . import config
from .auth import require_user
from .db import connect
from .ratelimit import _check
from .roles import require_admin

logger = logging.getLogger("nocturne.diagnostics")
router = APIRouter(tags=["diagnostics"])

MAX_BODY_BYTES = 64 * 1024
MAX_FIELD = 200
MAX_TEXT = 48 * 1024
RATE_LIMIT = 6          # reports
RATE_WINDOW = 600       # seconds
FEEDBACK_LIMIT = 10     # messages
FEEDBACK_WINDOW = 3600
KEEP_ROWS = 500         # of what is noticed, and as many of what is written: neither pushes the other out
NOTICE_EVERY = 3600     # seconds between e-mails

WRITTEN = ("idea", "bug")
_SERVER = "server"      # the user id of what this server notices by itself

_URL_QUERY = re.compile(r"(?i)(https?://[^\s?#\"'<>()]*)\?[^\s\"'<>()]*")
_JWT = re.compile(r"eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]*")
_BEARER = re.compile(r"(?i)\bBearer\s+[A-Za-z0-9._~+/=-]{8,}")
_KEYED = re.compile(
    r"(?i)(authorization|bearer|token|password|passwd|secret|signature|api[_-]?key|cookie|session)([\"']?\s*[:=]\s*[\"']?|\s+)[^\s\"',;&)]+"
)


def scrub(text: str) -> str:
    out = _URL_QUERY.sub(r"\1?<redacted>", text)
    out = _BEARER.sub("Bearer <redacted>", out)
    out = _JWT.sub("<jwt>", out)
    out = _KEYED.sub(r"\1\2<redacted>", out)
    return out


def _field(v: Any, limit: int = MAX_FIELD) -> str:
    return scrub(v.strip())[:limit] if isinstance(v, str) else ""


def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


_BUILD = re.compile(r"[-.][A-Za-z0-9_-]{8}(?=\.(?:js|css)\b)")
_VARIES = re.compile(r"0x[0-9a-fA-F]+|[0-9a-f]{8,}|\d+")


def _fingerprint(kind: str, body: str) -> str:
    """The same for the same failure: without line numbers, addresses, ids or the names each build gives its files."""
    head = [line.strip() for line in body.splitlines() if line.strip()][:6]
    text = "\n".join(_VARIES.sub("#", _BUILD.sub("", line)) for line in head)
    return hashlib.sha256(f"{kind}\n{text}".encode()).hexdigest()[:32]


def _insert(conn, user_id: str, source: str, kind: str, *, version: str = "", os_: str = "", device: str = "",
            occurred: Optional[str] = None, body: str = "", message: str = "", fingerprint: Optional[str] = None) -> str:
    rid = uuid.uuid4().hex
    conn.execute(
        "INSERT INTO v1_diagnostics(id, user_id, created_at, source, kind, app_version, os, device, occurred_at, body, message, fingerprint)"
        " VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
        (rid, user_id, _now(), source, kind, version, os_, device, occurred, body, message, fingerprint),
    )
    written = "kind IN ('idea','bug')"
    which = written if kind in WRITTEN else f"NOT {written}"
    conn.execute(
        f"DELETE FROM v1_diagnostics WHERE {which} AND id NOT IN (SELECT id FROM v1_diagnostics WHERE {which}"
        " ORDER BY COALESCE(last_at, created_at) DESC, rowid DESC LIMIT ?)",
        (KEEP_ROWS,),
    )
    return rid


def _store_crash(user_id: str, kind: str, body: str, **about) -> tuple[str, bool]:
    """(id, whether it is news). One that was done is open again when another version of the app has it, or the server."""
    fingerprint = _fingerprint(kind, body)
    with connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        known = conn.execute("SELECT id, app_version, done_at FROM v1_diagnostics WHERE fingerprint=?", (fingerprint,)).fetchone()
        if not known:
            rid = _insert(conn, user_id, "crash", kind, body=body, fingerprint=fingerprint, **about)
            conn.commit()
            return rid, True
        back = known["done_at"] is not None and (kind == _SERVER or known["app_version"] != about.get("version", ""))
        conn.execute(
            "UPDATE v1_diagnostics SET count=count+1, last_at=?, user_id=?, app_version=?, os=?, device=?, occurred_at=?,"
            " body=?, done_at=CASE WHEN ? THEN NULL ELSE done_at END WHERE id=?",
            (_now(), user_id, about.get("version", ""), about.get("os_", ""), about.get("device", ""), about.get("occurred"),
             body, back, known["id"]))
        conn.commit()
        return known["id"], back


def _store(user_id: str, data: dict) -> tuple[str, bool]:
    kind = _field(data.get("kind"), 20)
    if kind not in ("native", "js", "log", "other"):
        kind = "other"
    body_raw = data.get("trace") if isinstance(data.get("trace"), str) else data.get("log")
    body = scrub(body_raw if isinstance(body_raw, str) else "")[:MAX_TEXT]
    if not body.strip():
        raise HTTPException(status_code=400, detail={"message": "Report is empty.", "code": "bad_request"})
    at = data.get("at")
    about = {
        "version": _field(data.get("version"), 40), "os_": _field(data.get("android") or data.get("os")), "device": _field(data.get("device")),
        "occurred": datetime.fromtimestamp(at / 1000, timezone.utc).isoformat(timespec="seconds") if isinstance(at, (int, float)) and 0 < at < 4e12 else None,
    }
    if data.get("source") != "manual":
        return _store_crash(user_id, kind, body, **about)
    with connect() as conn:
        rid = _insert(conn, user_id, "manual", kind, body=body, **about)
        conn.commit()
    return rid, True


def note_failure(where: str, error: BaseException) -> None:
    """This server failed answering `where` (the route, never the address asked for). Never fails itself."""
    try:
        root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
        frames = [f"{os.path.relpath(f.filename, root) if f.filename.startswith(root) else os.path.basename(f.filename)}:{f.lineno} {f.name}"
                  for f in traceback.extract_tb(error.__traceback__)]
        body = "\n".join([f"{type(error).__name__} · {where}", *reversed(frames)])[:MAX_TEXT]
        _, news = _store_crash(_SERVER, "server", body, version="", os_="", device="", occurred=_now())
        if news:
            threading.Thread(target=_tell_admin, daemon=True).start()       # whoever asked does not wait for the mail
    except Exception as e:  # noqa: BLE001
        logger.warning("a failure of the server was not written down: %s", type(e).__name__)


_last_notice = 0.0


def _tell_admin() -> None:
    """There is something in the mailbox: at most one e-mail an hour, without what it says. Runs in a thread."""
    global _last_notice
    from . import emails, mailer
    if not config.ADMIN_NOTIFY_EMAIL or not mailer.is_configured() or time.time() - _last_notice < NOTICE_EVERY:
        return
    _last_notice = time.time()
    try:
        mailer.send_mail(config.ADMIN_NOTIFY_EMAIL, *emails.mailbox_email())
    except Exception as e:  # noqa: BLE001 - never fails the report
        logger.warning("mailbox notice not sent: %s", type(e).__name__)


def _list() -> list[dict]:
    with connect() as conn:
        rows = conn.execute(
            "SELECT d.*, a.username AS username FROM v1_diagnostics d LEFT JOIN v1_accounts a ON a.id = d.user_id"
            " ORDER BY d.done_at IS NOT NULL, COALESCE(d.last_at, d.created_at) DESC, d.rowid DESC LIMIT 300"
        ).fetchall()
    return [
        {
            "id": r["id"], "userId": r["user_id"], "username": r["username"], "createdAt": r["created_at"],
            "occurredAt": r["occurred_at"], "source": r["source"], "kind": r["kind"], "version": r["app_version"],
            "os": r["os"], "device": r["device"], "body": r["body"], "message": r["message"], "count": r["count"],
            "lastAt": r["last_at"] or r["created_at"], "done": r["done_at"] is not None,
        }
        for r in rows
    ]


_Short = Annotated[str, StringConstraints(strip_whitespace=True, max_length=MAX_FIELD)]


class FeedbackBody(BaseModel):
    type: Literal["idea", "bug"]
    message: Annotated[str, StringConstraints(strip_whitespace=True, min_length=3, max_length=4000)]
    version: _Short = ""
    os: _Short = ""
    device: _Short = ""
    log: Annotated[str, StringConstraints(max_length=MAX_TEXT)] = ""


def _too_many(key: tuple, limit: int, window: int) -> None:
    wait = _check(key, limit, window)
    if wait:
        raise HTTPException(status_code=429, detail={"message": "Too many reports. Try again later.", "code": "rate_limited"},
                            headers={"Retry-After": str(wait)})


@router.post("/feedback", status_code=201)
async def post_feedback(body: FeedbackBody, background: BackgroundTasks, account: dict = Depends(require_user)):
    _too_many(("feedback", account["id"]), FEEDBACK_LIMIT, FEEDBACK_WINDOW)

    def run() -> str:
        with connect() as conn:
            rid = _insert(conn, account["id"], "manual", body.type, version=_field(body.version, 40), os_=_field(body.os),
                          device=_field(body.device), body=scrub(body.log), message=scrub(body.message))
            conn.commit()
            return rid
    rid = await asyncio.to_thread(run)
    background.add_task(_tell_admin)
    return {"id": rid}


@router.post("/diagnostics/crash", status_code=201)
async def post_crash(request: Request, background: BackgroundTasks, account: dict = Depends(require_user)):
    declared = request.headers.get("content-length")
    if declared and declared.isdigit() and int(declared) > MAX_BODY_BYTES:
        raise HTTPException(status_code=413, detail={"message": "Report too large (64 KB max).", "code": "payload_too_large"})
    raw = await request.body()
    if len(raw) > MAX_BODY_BYTES:
        raise HTTPException(status_code=413, detail={"message": "Report too large (64 KB max).", "code": "payload_too_large"})
    try:
        data = json.loads(raw or b"{}")
    except ValueError:
        raise HTTPException(status_code=400, detail={"message": "Invalid JSON.", "code": "bad_request"})
    if not isinstance(data, dict):
        raise HTTPException(status_code=400, detail={"message": "Invalid report.", "code": "bad_request"})
    _too_many(("diag", account["id"]), RATE_LIMIT, RATE_WINDOW)
    rid, news = await asyncio.to_thread(_store, account["id"], data)
    if news:
        background.add_task(_tell_admin)
    return {"id": rid}


@router.get("/admin/diagnostics")
async def admin_list(account: dict = Depends(require_admin)):
    return {"reports": await asyncio.to_thread(_list)}


@router.get("/admin/diagnostics/count")
async def admin_count(account: dict = Depends(require_admin)):
    def run() -> int:
        with connect() as conn:
            return conn.execute("SELECT COUNT(*) FROM v1_diagnostics WHERE done_at IS NULL").fetchone()[0]
    return {"open": await asyncio.to_thread(run)}


@router.delete("/admin/diagnostics", status_code=204)
async def admin_clear(done: bool = Query(False), account: dict = Depends(require_admin)):
    def run() -> None:
        with connect() as conn:
            conn.execute("DELETE FROM v1_diagnostics" + (" WHERE done_at IS NOT NULL" if done else ""))
            conn.commit()
    await asyncio.to_thread(run)
    return Response(status_code=204)


class DoneBody(BaseModel):
    done: bool


@router.patch("/admin/diagnostics/{report_id}", status_code=204)
async def admin_done(report_id: str, body: DoneBody, account: dict = Depends(require_admin)):
    def run() -> int:
        with connect() as conn:
            n = conn.execute("UPDATE v1_diagnostics SET done_at=? WHERE id=?", (_now() if body.done else None, report_id)).rowcount
            conn.commit()
            return n
    if not await asyncio.to_thread(run):
        raise HTTPException(status_code=404, detail={"message": "Report not found.", "code": "not_found"})
    return Response(status_code=204)


@router.delete("/admin/diagnostics/{report_id}", status_code=204)
async def admin_delete(report_id: str, account: dict = Depends(require_admin)):
    def run() -> int:
        with connect() as conn:
            n = conn.execute("DELETE FROM v1_diagnostics WHERE id=?", (report_id,)).rowcount
            conn.commit()
            return n
    if not await asyncio.to_thread(run):
        raise HTTPException(status_code=404, detail={"message": "Report not found.", "code": "not_found"})
    return Response(status_code=204)
