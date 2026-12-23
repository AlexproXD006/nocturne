"""
Who is calling: u + t + s, u + p, or apiKey, always with an app password (never the account's own).
"""
from __future__ import annotations

import hashlib
import hmac
from typing import Callable, Optional

from fastapi import Request

from .. import app_passwords, ratelimit
from ..auth import get_account_by_id, get_account_by_username
from ..registration import text
from .answer import SubsonicError

FAILURES_ALLOWED = 20
FAILURE_WINDOW = 300

_MESSAGES = {
    "es": {
        "wrong": "Usa una contraseña de aplicación: créala en Nocturne, en Ajustes › Otras apps.",
        "disabled": "Esta cuenta está desactivada.",
        "password_change": "Antes tienes que cambiar tu contraseña en Nocturne.",
    },
    "en": {
        "wrong": "Use an app password: create it in Nocturne, under Settings › Other apps.",
        "disabled": "This account is disabled.",
        "password_change": "You must change your password in Nocturne first.",
    },
}


def language_of(account: Optional[dict]) -> str:
    """English unless the account is known to speak Spanish."""
    return "es" if account and account.get("language") == "es" else "en"


def _asked_language(request: Request) -> str:
    """What the app asks for. A failed sign-in must not use the account's: it would tell that it exists."""
    return "es" if request.headers.get("accept-language", "").strip().lower().startswith("es") else "en"


def _matcher(password: Optional[str], token: Optional[str], salt: Optional[str]) -> Callable[[str], bool]:
    """Whether an app password is the one the request proves to know."""
    if password is not None:
        if password.startswith("enc:"):
            try:
                password = bytes.fromhex(password[4:]).decode()
            except ValueError:
                return lambda candidate: False
        given = password.encode()
        return lambda candidate: hmac.compare_digest(candidate.encode(), given)
    given = (token or "").lower().encode()
    return lambda candidate: hmac.compare_digest(
        hashlib.md5((candidate + (salt or "")).encode()).hexdigest().encode(), given)


def authenticate(params: dict[str, list[str]], request: Request) -> dict:
    """The account row, or SubsonicError."""
    def one(name: str) -> Optional[str]:
        return params[name][0] if name in params else None

    key, username, password, token, salt = (one(n) for n in ("apiKey", "u", "p", "t", "s"))
    if key is not None:
        if any(v is not None for v in (username, password, token, salt)):
            raise SubsonicError(43, "Multiple conflicting authentication mechanisms provided.")
    elif username is None or (password is None and (token is None or salt is None)):
        raise SubsonicError(10, "Required parameter is missing: u with p, or u with t and s, or apiKey.")

    failures = ("subsonic", ratelimit._get_ip(request))
    wait = ratelimit.blocked(failures, FAILURES_ALLOWED, FAILURE_WINDOW)
    if wait:
        raise SubsonicError(0, "Too many failed attempts. Try again later.", 429, {"Retry-After": str(wait)})

    if key is not None:
        user_id = app_passwords.owner_of_key(key)
        account = get_account_by_id(user_id) if user_id else None
        matches = _matcher(key, None, None)
    else:
        account = get_account_by_username(username)
        matches = _matcher(password, token, salt)
    row = app_passwords.find(account["id"], matches) if account else None
    if not row:
        ratelimit.note(failures)
        raise SubsonicError(44 if key is not None else 40, _MESSAGES[_asked_language(request)]["wrong"])

    lang = language_of(account)
    if account.get("pending"):
        raise SubsonicError(50, text("pending", lang))
    if account.get("disabled"):
        raise SubsonicError(50, _MESSAGES[lang]["disabled"])
    if account.get("must_change_password"):
        raise SubsonicError(50, _MESSAGES[lang]["password_change"])
    app_passwords.mark_used(row, (one("c") or "")[:60] or None)
    return account
