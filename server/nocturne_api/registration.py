"""
Self-service sign-up.

  POST /v1/auth/register {username, password, displayName?, email?, language?}

The admin picks who may do it (Admin -> Users): `closed` (default: only admins create accounts), `approval`
(anyone may ask; an admin lets them in) or `open` (anyone, straight away). Accounts created this way start
LIMITED: they can listen, like and keep playlists, but not add music, use the GPU, download files, change the
lyrics everyone sees or publish links, until an admin marks them as trusted.
"""
from __future__ import annotations

import logging
import re
import sqlite3
import time
from datetime import datetime, timedelta, timezone
from typing import Optional

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, Request, Response
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, Field

from . import config, settings_store
from .auth import create_account, email_in_use, get_account_by_id, normalize_email, require_user
from .cookies import set_session_cookies
from .db import connect
from .passwords import MIN_PASSWORD_LEN, check_new_password

logger = logging.getLogger("nocturne.registration")
router = APIRouter(prefix="/auth", tags=["auth"])

MODES = ("closed", "approval", "open")
_USERNAME_RE = re.compile(r"^[A-Za-z0-9](?:[A-Za-z0-9._-]{1,22})[A-Za-z0-9]$")
_RESERVED = {"admin", "administrator", "administrador", "root", "nocturne", "system", "support", "soporte", "moderator", "null", "api"}
PER_IP_HOUR = 3            # accounts created per address
TRIES_PER_IP_HOUR = 20     # requests per address, valid or not

_T = {
    "es": {
        "closed": "El registro está cerrado en este servidor. Pide una cuenta al administrador.",
        "username": "El usuario debe tener de 3 a 24 caracteres: letras sin acentos, números, punto, guion y guion bajo.",
        "password": f"Elige una contraseña más segura: {MIN_PASSWORD_LEN} caracteres o más, que no sea común ni igual que el usuario.",
        "email": "El correo no es válido.",
        "taken": "Ese usuario o correo no está disponible. Prueba con otro.",
        "limit": "Se han creado demasiadas cuentas en poco tiempo. Prueba más tarde.",
        "limited": "Tu cuenta aún no puede hacer esto. Pide al administrador que la marque como de confianza.",
        "pending": "Tu cuenta está pendiente de que el administrador la apruebe.",
    },
    "en": {
        "closed": "Sign-up is closed on this server. Ask the administrator for an account.",
        "username": "Usernames have 3 to 24 characters: unaccented letters, digits, dot, hyphen and underscore.",
        "password": f"Choose a stronger password: {MIN_PASSWORD_LEN} characters or more, not a common one nor your username.",
        "email": "The e-mail address is not valid.",
        "taken": "That username or e-mail is not available. Try another one.",
        "limit": "Too many accounts were created in a short time. Try again later.",
        "limited": "Your account cannot do this yet. Ask the administrator to mark it as trusted.",
        "pending": "Your account is waiting for the administrator to approve it.",
    },
}


def lang_of(request: Optional[Request], explicit: Optional[str] = None) -> str:
    v = explicit or (request.headers.get("accept-language", "") if request else "")
    return "en" if v.strip().lower().startswith("en") else "es"


def text(key: str, lang: str) -> str:
    return _T[lang][key]


def _err(status: int, code: str, key: str, lang: str, **kw) -> HTTPException:
    return HTTPException(status_code=status, detail={"message": text(key, lang), "code": code}, **kw)


def mode() -> str:
    m = settings_store.get(settings_store.REGISTRATION, "closed")
    return m if m in MODES else "closed"


# ── limited accounts ─────────────────────────────────────────────────────────

def is_trusted(account: Optional[dict]) -> bool:
    return bool(account) and (account.get("role") == "admin" or bool(account.get("trusted", 1)))


async def require_trusted(request: Request, account: dict = Depends(require_user)) -> dict:
    if not is_trusted(account):
        raise _err(403, "account_limited", "limited", lang_of(request, account.get("language")))
    return account


# ── sign-up ──────────────────────────────────────────────────────────────────

class RegisterBody(BaseModel):
    username: str = Field(max_length=64)
    password: str = Field(max_length=1024)
    displayName: Optional[str] = Field(default=None, max_length=200)
    email: Optional[str] = Field(default=None, max_length=300)
    language: Optional[str] = Field(default=None, max_length=8)
    website: Optional[str] = Field(default=None, max_length=300)     # hidden field: only bots fill it in


def _created_since(hours: int) -> int:
    since = (datetime.now(timezone.utc) - timedelta(hours=hours)).isoformat()
    with connect() as conn:
        return conn.execute("SELECT COUNT(*) FROM v1_accounts WHERE self_registered=1 AND created_at>?", (since,)).fetchone()[0]


def _self_registered() -> int:
    with connect() as conn:
        return conn.execute("SELECT COUNT(*) FROM v1_accounts WHERE self_registered=1").fetchone()[0]


def _create(body: RegisterBody, name: str, email: Optional[str], lang: str, pending: bool) -> Optional[dict]:
    """The new account, or None when the username / e-mail was taken meanwhile."""
    try:
        uid = create_account(body.username, body.password, display_name=name)
    except sqlite3.IntegrityError:
        return None
    try:
        with connect() as conn:
            conn.execute(
                "UPDATE v1_accounts SET email=?, language=?, trusted=0, self_registered=1, pending=?, disabled=? WHERE id=?",
                (email, lang, int(pending), int(pending), uid))
    except sqlite3.IntegrityError:
        with connect() as conn:
            conn.execute("DELETE FROM v1_accounts WHERE id=?", (uid,))
        return None
    return dict(get_account_by_id(uid))


_last_notice = 0.0


async def _notify_admin(username: str) -> None:
    """At most one e-mail an hour: a wave of requests must not eat the mail quota."""
    global _last_notice
    from . import emails, mailer
    if not config.ADMIN_NOTIFY_EMAIL or not mailer.is_configured() or time.time() - _last_notice < 3600:
        return
    _last_notice = time.time()
    try:
        await mailer.send_mail_async(config.ADMIN_NOTIFY_EMAIL, *emails.signup_request_email(username))
    except Exception as e:  # noqa: BLE001 - never fails the sign-up
        logger.warning("sign-up notice not sent: %s", type(e).__name__)


@router.post("/register")
async def register(body: RegisterBody, request: Request, response: Response, background: BackgroundTasks):
    from .ratelimit import _check, _get_ip
    lang = lang_of(request, body.language)
    current = mode()
    if current == "closed":
        raise _err(403, "registration_closed", "closed", lang)
    ip = _get_ip(request)
    wait = _check(("register_try", ip), TRIES_PER_IP_HOUR, 3600)
    if wait:
        raise _err(429, "rate_limited", "limit", lang, headers={"Retry-After": str(wait)})
    if (body.website or "").strip():
        response.status_code = 202           # a bot: looks accepted, nothing is created
        return {"status": "pending"}
    if not _USERNAME_RE.match(body.username) or body.username.lower() in _RESERVED:
        raise _err(400, "bad_request", "username", lang)
    if len(body.password) < MIN_PASSWORD_LEN or check_new_password(body.password, "") or body.username.lower() in body.password.lower():
        raise _err(400, "weak_password", "password", lang)
    try:
        email = normalize_email(body.email)
    except ValueError:
        raise _err(400, "invalid_email", "email", lang) from None
    name = re.sub(r"[\x00-\x1f\x7f<>]", "", body.displayName or "").strip()[:40] or body.username
    if _created_since(24) >= config.REGISTRATIONS_PER_DAY or _self_registered() >= config.REGISTRATIONS_MAX:
        raise _err(429, "rate_limited", "limit", lang)
    with connect() as conn:
        taken = conn.execute("SELECT 1 FROM v1_accounts WHERE username=? COLLATE NOCASE", (body.username,)).fetchone()
    if taken or (email and email_in_use(email)):
        raise _err(409, "not_available", "taken", lang)      # one message for both: does not reveal who has an account
    wait = _check(("register_ip", ip), PER_IP_HOUR, 3600)
    if wait:
        raise _err(429, "rate_limited", "limit", lang, headers={"Retry-After": str(wait)})
    account = await run_in_threadpool(_create, body, name, email, lang, current == "approval")
    if account is None:
        raise _err(409, "not_available", "taken", lang)
    logger.info("self-registered account %s (%s)", account["id"], current)
    if current == "approval":
        background.add_task(_notify_admin, account["username"])
        response.status_code = 202
        return {"status": "pending"}
    from .routes_auth import _build_session
    session = _build_session(account)
    set_session_cookies(response, session["accessToken"], session["refreshToken"])
    response.status_code = 201
    return {k: v for k, v in session.items() if k != "_family_id"}
