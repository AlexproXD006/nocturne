"""
Messages of friends reach a closed app, by Web Push (web_push.py): this server closes each one for the device it goes to
and hands it to the service of its browser or phone, which cannot read it.

  GET    /v1/push/key             {key}: the public one, to subscribe with
  POST   /v1/push/subscriptions   {endpoint, keys: {p256dh, auth}}   again whenever, to say that it is still good
  DELETE /v1/push/subscriptions   {endpoint}                         only one of mine

A subscription lives as long as the session it was made with: signing out, a new password, or a disabled account end it at
once. That is looked at when sending, each time, together with whether the two are still friends and the message is still
there and not read. Sending never holds up or breaks what was being sent.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import random
from dataclasses import dataclass
from pathlib import Path as FilePath
from typing import Optional
from urllib.parse import urlsplit

import httpx
import regex
from fastapi import APIRouter, Depends, HTTPException, Request, Response
from pydantic import BaseModel, Field

import database as nova_db

from . import config, lifecycle, social, uploads, web_push
from .auth import get_account_by_id, require_user
from .db import connect
from .ratelimit import _check

logger = logging.getLogger("nocturne.push")
router = APIRouter(tags=["push"])

PER_ACCOUNT = 20
PER_HOUR = 60
FAILURES_MAX = 10           # in a row
TTL_S = 24 * 3600           # what a phone that is off gets when it comes back
BODY_CHARS = 180
AT_ONCE = 8
WAITING_MAX = 1000          # a service that does not answer must not fill the memory
TIMEOUT_S = 10.0
RETRY_S = 5.0
RETRY_MAX_S = 120.0

_TRANSPORT: Optional[httpx.AsyncBaseTransport] = None       # tests
_identity: Optional[web_push.Identity] = None
_waiting: set[asyncio.Task] = set()
_slots: Optional[tuple[asyncio.AbstractEventLoop, asyncio.Semaphore]] = None

_SENT_SONG = {"es": "Te ha enviado una canción: {title}", "en": "Sent you a song: {title}"}

# Sessions that go on: neither ended nor run out.
_ALIVE = ("EXISTS (SELECT 1 FROM v1_token_families f JOIN v1_refresh_tokens t ON t.family_id=f.id WHERE f.id=s.family_id"
          " AND f.user_id=s.user_id AND f.revoked_at IS NULL AND t.revoked_at IS NULL AND t.expires_at>?)")


class _NoAddresses(logging.Filter):
    """httpx writes down each address it calls. Whoever has one of these can write to that device."""

    def filter(self, record: logging.LogRecord) -> bool:
        return not any(isinstance(a, httpx.URL) and web_push.carrier(str(a)) for a in (record.args if isinstance(record.args, tuple) else ()))


logging.getLogger("httpx").addFilter(_NoAddresses())


def identity() -> web_push.Identity:
    """Its keys are in a file of their own and not in the database: the copies of that one go to other places."""
    global _identity
    if _identity is None:
        url = config.PUBLIC_URL
        contact = url if url.startswith("https://") else f"mailto:nocturne@{urlsplit(url).hostname or 'localhost'}"
        _identity = web_push.Identity.kept_in(FilePath(config.DATA_DIR) / "push-key.pem", contact)
    return _identity


# ── Subscriptions ────────────────────────────────────────────────────────────

class Keys(BaseModel):
    p256dh: str = Field(max_length=128)
    auth: str = Field(max_length=64)


class SubscriptionBody(BaseModel):
    endpoint: str = Field(max_length=2048)
    keys: Keys


class EndpointBody(BaseModel):
    endpoint: str = Field(max_length=2048)


def _bad(message: str) -> HTTPException:
    return HTTPException(400, detail={"message": message, "code": "bad_request"})


def _on() -> None:
    if not config.PUSH:
        raise HTTPException(404, detail={"message": "Not available on this server.", "code": "not_found"})


def subscribe(user_id: str, family_id: str, endpoint: str, p256dh: str, auth: str) -> None:
    now = social._iso()
    with connect() as conn:
        conn.execute("INSERT INTO v1_push_subscriptions(endpoint, user_id, family_id, p256dh, auth, created_at, seen_at)"
                     " VALUES (?,?,?,?,?,?,?) ON CONFLICT(endpoint) DO UPDATE SET user_id=excluded.user_id,"
                     " family_id=excluded.family_id, p256dh=excluded.p256dh, auth=excluded.auth, seen_at=excluded.seen_at, failures=0",
                     (endpoint, user_id, family_id, p256dh, auth, now, now))
        conn.execute(f"DELETE FROM v1_push_subscriptions AS s WHERE user_id=? AND NOT {_ALIVE}", (user_id, now))
        conn.execute("DELETE FROM v1_push_subscriptions WHERE user_id=? AND endpoint NOT IN (SELECT endpoint FROM"
                     " v1_push_subscriptions WHERE user_id=? ORDER BY seen_at DESC, rowid DESC LIMIT ?)", (user_id, user_id, PER_ACCOUNT))


def unsubscribe(user_id: str, endpoint: str) -> None:
    with connect() as conn:
        conn.execute("DELETE FROM v1_push_subscriptions WHERE endpoint=? AND user_id=?", (endpoint, user_id))


@router.get("/push/key")
def key(account: dict = Depends(require_user)):
    _on()
    return {"key": identity().public}


@router.post("/push/subscriptions", status_code=204)
def add(body: SubscriptionBody, request: Request, account: dict = Depends(require_user)):
    _on()
    wait = _check(("push", account["id"]), PER_HOUR, 3600)
    if wait:
        raise HTTPException(429, detail={"message": "Too many requests.", "code": "rate_limited"}, headers={"Retry-After": str(wait)})
    if web_push.carrier(body.endpoint) is None:
        raise _bad("This push service is not known.")
    try:
        p256dh, auth = web_push.b64(web_push.public_key(body.keys.p256dh)), web_push.b64(web_push.secret(body.keys.auth))
    except ValueError:
        raise _bad("These keys are not good.") from None
    subscribe(account["id"], request.state.token_fid or "", body.endpoint, p256dh, auth)
    return Response(status_code=204)


@router.delete("/push/subscriptions", status_code=204)
def remove(body: EndpointBody, account: dict = Depends(require_user)):
    unsubscribe(account["id"], body.endpoint)
    return Response(status_code=204)


# ── What is sent ─────────────────────────────────────────────────────────────

@dataclass(frozen=True)
class _Device:
    endpoint: str
    p256dh: str
    auth: str


def _short(text: str, chars: int, size: int) -> str:
    """One line, cut where a person would see the end of a letter: never inside one, nor inside an emoji."""
    text = " ".join(text.split())
    kept, used = [], 0
    for letter in regex.finditer(r"\X", text):
        used += len(letter[0].encode())
        if len(kept) == chars or used > size:
            return "".join(kept).rstrip() + "…"
        kept.append(letter[0])
    return text


def _note(message_id: str) -> Optional[tuple[str, dict]]:
    """(who gets it, what they are told); None when there is nothing to tell any more."""
    with connect() as conn:
        m = conn.execute("SELECT * FROM v1_song_messages WHERE id=? AND read_at IS NULL", (message_id,)).fetchone()
    if not m or not social.are_friends(m["from_id"], m["to_id"]):
        return None
    sender, reader = get_account_by_id(m["from_id"]), get_account_by_id(m["to_id"])
    if not sender or not reader:
        return None
    body = m["note"]
    if not body.strip():
        with uploads.as_anybody():
            track = nova_db.get_track(m["track_id"])
        if not track or uploads.is_closed(m["track_id"]):
            return None
        body = _SENT_SONG["en" if reader.get("language") == "en" else "es"].format(title=track["title"])
    return m["to_id"], {"type": "message", "from": m["from_id"], "title": _short(social.public_name(sender), 60, 300) or "Nocturne",
                        "body": _short(body, BODY_CHARS, 2400), "tag": f"chat:{m['from_id']}"}


def _devices(user_id: str) -> list[_Device]:
    with connect() as conn:
        rows = conn.execute(f"SELECT endpoint, p256dh, auth FROM v1_push_subscriptions s WHERE user_id=? AND {_ALIVE}",
                            (user_id, social._iso())).fetchall()
    return [_Device(r["endpoint"], r["p256dh"], r["auth"]) for r in rows]


def _due(message_id: str, device: Optional[_Device] = None) -> Optional[tuple[dict, list[_Device]]]:
    """What there is to send right now, and to which devices: all of theirs, or that one if it still is."""
    note = _note(message_id)
    if note is None:
        return None
    devices = [d for d in _devices(note[0]) if device is None or d == device]
    return (note[1], devices) if devices else None


def _result(endpoint: str, status: int) -> None:
    """404 and 410 say that the address is gone. Others are counted, and one that never works is dropped."""
    with connect() as conn:
        if status in (404, 410):
            conn.execute("DELETE FROM v1_push_subscriptions WHERE endpoint=?", (endpoint,))
        elif 200 <= status < 300:
            conn.execute("UPDATE v1_push_subscriptions SET failures=0 WHERE endpoint=? AND failures>0", (endpoint,))
        else:
            conn.execute("UPDATE v1_push_subscriptions SET failures=failures+1 WHERE endpoint=?", (endpoint,))
            conn.execute("DELETE FROM v1_push_subscriptions WHERE endpoint=? AND failures>=?", (endpoint, FAILURES_MAX))


# ── Sending ──────────────────────────────────────────────────────────────────

def _slot() -> asyncio.Semaphore:
    global _slots
    loop = asyncio.get_running_loop()
    if _slots is None or _slots[0] is not loop:
        _slots = loop, asyncio.Semaphore(AT_ONCE)
    return _slots[1]


def _request(device: _Device, note: dict) -> tuple[dict, bytes]:
    origin = web_push.carrier(device.endpoint)
    if origin is None or f"https://{httpx.URL(device.endpoint).host}" != origin:
        raise ValueError("not a known service")
    # One message of each conversation waits for a phone that is off: the last one.
    topic = web_push.b64(hashlib.sha256(f"{note['tag']}|{device.auth}".encode()).digest())[:32]
    headers = {"Authorization": identity().authorization(origin), "Content-Encoding": "aes128gcm", "Content-Type": "application/octet-stream",
               "TTL": str(TTL_S), "Urgency": "high", "Topic": topic}
    plain = json.dumps(note, ensure_ascii=False, separators=(",", ":")).encode()
    return headers, web_push.seal(plain, web_push.unb64(device.p256dh), web_push.unb64(device.auth))


async def _post(client: httpx.AsyncClient, device: _Device, note: dict) -> tuple[int, Optional[float]]:
    """(status, seconds to wait); 0 when there was no answer."""
    headers, body = await asyncio.to_thread(_request, device, note)
    async with _slot():
        try:
            # What it answers is not read: only how it went matters, and it could be endless.
            async with client.stream("POST", device.endpoint, headers=headers, content=body) as r:
                try:
                    wait = float(r.headers.get("Retry-After", ""))
                except ValueError:
                    wait = None
                return r.status_code, wait
        except httpx.HTTPError as e:
            logger.info("push: no answer from %s (%s)", web_push.carrier(device.endpoint), type(e).__name__)
            return 0, None


async def _tell(client: httpx.AsyncClient, message_id: str, device: _Device, note: dict) -> None:
    try:
        status, wait = await _post(client, device, note)
        if status in (0, 429) or status >= 500:
            wait = RETRY_S if wait is None or not wait >= 0 else wait
            if wait <= RETRY_MAX_S:
                await asyncio.sleep(wait + random.random())
                again = await asyncio.to_thread(_due, message_id, device)      # meanwhile it may be read, or they may have signed out
                if again is None:
                    return
                status, _ = await _post(client, device, again[0])
        if not 200 <= status < 300:
            logger.info("push: %s answered %s", web_push.carrier(device.endpoint), status)
        await asyncio.to_thread(_result, device.endpoint, status)
    except Exception:
        logger.exception("push: could not tell a device")


async def _send(message_id: str) -> None:
    try:
        due = await asyncio.to_thread(_due, message_id)
        if due is None:
            return
        note, devices = due
        async with httpx.AsyncClient(timeout=TIMEOUT_S, follow_redirects=False, trust_env=False, transport=_TRANSPORT) as client:
            await asyncio.gather(*(_tell(client, message_id, d, note) for d in devices))
    except Exception:
        logger.exception("push: could not tell about a message")


def message_sent(message_id: str) -> None:
    """Tells whoever got it, later and on its own. Called from the event loop; never fails and never waits."""
    try:
        if not config.PUSH or lifecycle.is_stopping() or len(_waiting) >= WAITING_MAX:
            return
        task = lifecycle.track(asyncio.get_running_loop().create_task(_send(message_id)))
        _waiting.add(task)
        task.add_done_callback(_waiting.discard)
    except Exception:
        logger.exception("push: could not start")
