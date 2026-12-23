"""
POST /v1/auth/login
POST /v1/auth/refresh
POST /v1/auth/logout
"""
from __future__ import annotations

import logging
from datetime import datetime, timezone
from typing import Optional

from fastapi import APIRouter, HTTPException, Request, Response
from fastapi.responses import JSONResponse
from pydantic import BaseModel

from .auth import (
    get_account_by_username,
    update_last_login,
    create_account,
    admin_count,
    total_account_count,
    get_account_by_id,
)
from .cookies import (
    set_session_cookies,
    clear_session_cookies,
    get_refresh_token_from_cookie,
)
from .mapping import user_to_wire
from .passwords import verify_password, dummy_verify
from .ratelimit import check_login, record_login_failure, record_login_success
from .tokens import (
    create_access_token,
    create_refresh_token,
    create_token_family,
    rotate_refresh_token,
    RefreshDenied,
    revoke_family,
    get_family_by_token_hash,
)
from . import config

router = APIRouter(prefix="/auth", tags=["auth"])

_refresh_log = logging.getLogger("nocturne.auth")

_401 = {"message": "Invalid username or password.", "code": "unauthorized"}


class LoginBody(BaseModel):
    username: str
    password: str


class RefreshBody(BaseModel):
    refreshToken: Optional[str] = None


class LogoutBody(BaseModel):
    refreshToken: Optional[str] = None


def _build_session(account: dict) -> dict:
    family_id = create_token_family(account["id"])
    refresh_token, refresh_id = create_refresh_token(account["id"], family_id)
    access_token, exp = create_access_token(account["id"], family_id, refresh_id)
    return {
        "accessToken": access_token,
        "refreshToken": refresh_token,
        "expiresIn": config.ACCESS_TOKEN_TTL,
        "user": user_to_wire(account),
        "_family_id": family_id,
    }


@router.post("/login")
async def login(body: LoginBody, request: Request, response: Response):
    check_login(request, body.username)

    account = get_account_by_username(body.username)
    if not account:
        dummy_verify()
        record_login_failure(request, body.username)
        raise HTTPException(status_code=401, detail=_401)

    ok, needs_rehash = verify_password(body.password, account["password_hash"] or "")
    if not ok:
        record_login_failure(request, body.username)
        raise HTTPException(status_code=401, detail=_401)

    if account.get("pending"):
        from .registration import lang_of, text
        raise HTTPException(
            status_code=403,
            detail={"message": text("pending", lang_of(request, account.get("language"))), "code": "account_pending"},
        )
    if account.get("disabled"):
        raise HTTPException(
            status_code=403,
            detail={"message": "Account is disabled.", "code": "forbidden"},
        )

    if needs_rehash:
        from .passwords import hash_password
        from .db import connect
        with connect() as conn:
            conn.execute(
                "UPDATE v1_accounts SET password_hash=? WHERE id=?",
                (hash_password(body.password), account["id"]),
            )

    session = _build_session(account)
    update_last_login(account["id"])
    record_login_success(request, body.username)

    # Set cookies for web app (same-origin); Bearer clients ignore them
    set_session_cookies(response, session["accessToken"], session["refreshToken"])

    return {k: v for k, v in session.items() if k != "_family_id"}


def _refresh_denied(code: str, reason: str) -> JSONResponse:
    # Returned, not raised: the error handler builds its own response and the cleared cookies would be lost.
    response = JSONResponse(
        status_code=401,
        content={"message": "Session expired or revoked.", "code": code, "reason": reason},
        headers={"WWW-Authenticate": "Bearer"},
    )
    clear_session_cookies(response)
    return response


@router.post("/refresh")
async def refresh(body: RefreshBody, request: Request, response: Response):
    # Accept token from body or cookie (cookie takes precedence for web app)
    raw = get_refresh_token_from_cookie(request) or body.refreshToken
    if not raw:
        raise HTTPException(
            status_code=400,
            detail={"message": "refreshToken is required.", "code": "bad_request"},
        )

    try:
        rotated = rotate_refresh_token(raw)
        account = get_account_by_id(rotated.user_id)
    except RefreshDenied as denied:
        code = "token_expired" if denied.reason in ("unknown", "expired") else "session_revoked"
        return _refresh_denied(code, denied.reason)
    except Exception as exc:  # a busy database must not sign anybody out
        _refresh_log.warning("refresh failed: %s", type(exc).__name__)
        raise HTTPException(
            status_code=503,
            detail={"message": "The server is busy. Try again.", "code": "busy"},
            headers={"Retry-After": "2"},
        )
    if not account or account.get("disabled"):
        return _refresh_denied("account_disabled", "disabled")

    new_raw = rotated.raw
    access_token, _ = create_access_token(rotated.user_id, rotated.family_id, rotated.token_id)

    set_session_cookies(response, access_token, new_raw)
    return {
        "accessToken": access_token,
        "refreshToken": new_raw,
        "expiresIn": config.ACCESS_TOKEN_TTL,
        "user": user_to_wire(account),
    }


@router.post("/logout", status_code=204)
async def logout(body: LogoutBody, request: Request, response: Response):
    raw = get_refresh_token_from_cookie(request) or body.refreshToken
    if raw:
        try:
            family_id = get_family_by_token_hash(raw)
            if family_id:
                revoke_family(family_id, reason="logout")
        except Exception:
            pass

    clear_session_cookies(response)
    return Response(status_code=204)


# ---------------------------------------------------------------------------
# Password reset by e-mail
# ---------------------------------------------------------------------------

import hashlib
import hmac
import logging
import secrets as _secrets
from datetime import timedelta

from fastapi import BackgroundTasks

from . import emails, mailer
from .auth import get_account_by_email
from .db import connect
from .passwords import check_new_password, hash_password
from .ratelimit import allow_forgot, check_reset_attempt
from .tokens import revoke_all_user_families

_log = logging.getLogger("nocturne.auth")

_FORGOT_BODY = {
    "ok": True,
    "message": "If an account matches and has an e-mail address, we have sent a link to reset the password.",
}


class ForgotBody(BaseModel):
    login: str


class ResetBody(BaseModel):
    token: str
    newPassword: str


def _hash_reset_token(raw: str) -> str:
    return hashlib.sha256(raw.encode()).hexdigest()


async def _send_quiet(to: str, message: tuple[str, str, str]) -> None:
    """Send an e-mail; never raises, never logs bodies/tokens."""
    try:
        await mailer.send_mail_async(to, *message)
    except mailer.MailError as e:
        _log.warning("auth e-mail not sent (%s)", e.code)
    except Exception as e:  # noqa: BLE001
        _log.warning("auth e-mail not sent (%s)", e.__class__.__name__)


async def _process_forgot(login: str, allowed: bool) -> None:
    if not allowed or not mailer.is_configured():
        return
    account = get_account_by_username(login)
    if not account and "@" in login:
        account = get_account_by_email(login)
    if not account or account.get("disabled") or not account.get("email"):
        return
    now = datetime.now(timezone.utc)
    raw = _secrets.token_urlsafe(32)
    with connect() as conn:
        conn.execute(
            "UPDATE v1_password_resets SET used_at=? WHERE user_id=? AND used_at IS NULL",
            (now.isoformat(), account["id"]),
        )
        conn.execute(
            "INSERT INTO v1_password_resets(id, user_id, token_hash, created_at, expires_at) VALUES (?,?,?,?,?)",
            ("pr_" + _secrets.token_hex(8), account["id"], _hash_reset_token(raw), now.isoformat(),
             (now + timedelta(minutes=emails.RESET_TTL_MINUTES)).isoformat()),
        )
    link = f"{config.PUBLIC_URL}/reset-password?token={raw}"
    await _send_quiet(account["email"], emails.reset_link_email(account.get("language"), account.get("display_name") or "", link))


@router.post("/forgot-password", status_code=202)
async def forgot_password(body: ForgotBody, request: Request, background: BackgroundTasks):
    """Always 202 with the same body (no user enumeration). The work happens after the response."""
    login = (body.login or "").strip()[:254]
    if login:
        background.add_task(_process_forgot, login, allow_forgot(request, login))
    return _FORGOT_BODY


@router.post("/reset-password")
async def reset_password(body: ResetBody, request: Request, background: BackgroundTasks):
    check_reset_attempt(request)
    bad = HTTPException(status_code=400, detail={"message": "This link is invalid or has expired.", "code": "invalid_token"})
    raw = (body.token or "").strip()
    if not raw or len(raw) > 200:
        raise bad
    th = _hash_reset_token(raw)
    now = datetime.now(timezone.utc)
    with connect() as conn:
        row = conn.execute(
            "SELECT id, user_id, token_hash, expires_at, used_at FROM v1_password_resets WHERE token_hash=?", (th,)
        ).fetchone()
    if (not row or not hmac.compare_digest(row["token_hash"], th) or row["used_at"]
            or datetime.fromisoformat(row["expires_at"]) <= now):
        raise bad
    account = get_account_by_id(row["user_id"])
    if not account or account.get("disabled"):
        raise bad

    pw = body.newPassword or ""
    err = check_new_password(pw, "")
    if not err:
        ok, _ = verify_password(pw, account.get("password_hash") or "")
        if ok:
            err = "same_password"
    if err == "same_password":
        raise HTTPException(status_code=400, detail={"message": "The new password must differ from the current one.", "code": "same_password"})
    if err:
        raise HTTPException(status_code=400, detail={"message": "Password is too weak (min 8 characters, not a common password).", "code": "weak_password"})

    with connect() as conn:
        claimed = conn.execute(
            "UPDATE v1_password_resets SET used_at=? WHERE id=? AND used_at IS NULL", (now.isoformat(), row["id"])
        ).rowcount
        if not claimed:
            raise bad
        conn.execute(
            "UPDATE v1_accounts SET password_hash=?, must_change_password=0, password_changed_at=? WHERE id=?",
            (hash_password(pw), now.isoformat(), account["id"]),
        )
        conn.execute("UPDATE v1_password_resets SET used_at=? WHERE user_id=? AND used_at IS NULL", (now.isoformat(), account["id"]))
    revoke_all_user_families(account["id"], reason="password_reset")
    if account.get("email") and mailer.is_configured():
        background.add_task(_send_quiet, account["email"], emails.password_changed_email(account.get("language"), account.get("display_name") or ""))
    return {"ok": True}
