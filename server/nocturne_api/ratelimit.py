"""
Simple in-process sliding-window rate limiter for auth endpoints.
Not suitable for multi-process deployments; for single-worker uvicorn this is fine.
"""
from __future__ import annotations

import time
from collections import defaultdict, deque
from threading import Lock
from typing import Optional

from fastapi import Request, HTTPException

_lock = Lock()
# Stores (ip, bucket) -> deque of timestamps
_windows: dict[tuple[str, str], deque] = defaultdict(deque)

# Default limits
_LOGIN_LIMIT = 10       # attempts
_LOGIN_WINDOW = 60      # seconds

# Per-IP login: 10 / 60 s
# Per-(IP+username): 5 / 60 s


def _get_ip(request: Request) -> str:
    # Trust X-Forwarded-For only from known proxies (config.TRUSTED_PROXIES)
    from . import config
    xff = request.headers.get("X-Forwarded-For", "")
    if xff and request.client and str(request.client.host) in config.TRUSTED_PROXIES:
        ip = xff.split(",")[0].strip()
        return ip or str(request.client.host)
    return str(request.client.host) if request.client else "unknown"


def _check(key: tuple, limit: int, window: int) -> Optional[int]:
    """Returns seconds to wait if rate-limited, else None."""
    now = time.monotonic()
    with _lock:
        dq = _windows[key]
        # Evict old entries
        while dq and now - dq[0] >= window:
            dq.popleft()
        if len(dq) >= limit:
            retry_after = int(window - (now - dq[0])) + 1
            return max(1, retry_after)
        dq.append(now)
        return None


def blocked(key: tuple, limit: int, window: int) -> Optional[int]:
    """Like `_check`, without counting this attempt: for limits on failures only (see `note`)."""
    now = time.monotonic()
    with _lock:
        dq = _windows[key]
        while dq and now - dq[0] >= window:
            dq.popleft()
        if len(dq) >= limit:
            return max(1, int(window - (now - dq[0])) + 1)
        return None


def note(key: tuple) -> None:
    with _lock:
        _windows[key].append(time.monotonic())


def check_login(request: Request, username: str) -> None:
    """Raises 429 if the IP or (IP+username) has hit the rate limit."""
    ip = _get_ip(request)

    # Per-IP: 10 / 60s
    wait = _check(("login_ip", ip), _LOGIN_LIMIT, _LOGIN_WINDOW)
    if wait:
        raise HTTPException(
            status_code=429,
            detail={"message": "Too many login attempts. Try again later.", "code": "rate_limited"},
            headers={"Retry-After": str(wait)},
        )

    # Per-(IP+username): 5 / 60s
    wait = _check(("login_user", ip, username.lower()), 5, _LOGIN_WINDOW)
    if wait:
        raise HTTPException(
            status_code=429,
            detail={"message": "Too many login attempts. Try again later.", "code": "rate_limited"},
            headers={"Retry-After": str(wait)},
        )


def record_login_failure(request: Request, username: str) -> None:
    """Record a failed attempt in the DB for auditing (non-blocking)."""
    try:
        ip = _get_ip(request)
        from .db import connect
        from datetime import datetime, timezone
        with connect() as conn:
            conn.execute(
                "INSERT INTO v1_login_attempts(username, ip, at, success) VALUES (?,?,?,0)",
                (username.lower(), ip, datetime.now(timezone.utc).isoformat()),
            )
    except Exception:
        pass


def record_login_success(request: Request, username: str) -> None:
    try:
        ip = _get_ip(request)
        from .db import connect
        from datetime import datetime, timezone
        with connect() as conn:
            conn.execute(
                "INSERT INTO v1_login_attempts(username, ip, at, success) VALUES (?,?,?,1)",
                (username.lower(), ip, datetime.now(timezone.utc).isoformat()),
            )
    except Exception:
        pass


def check_password_change(request: Request, user_id: str) -> None:
    """Raises 429 after 5 attempts / 60 s per user (and 10 / 60 s per IP)."""
    ip = _get_ip(request)
    for key, limit in ((("pwchange_ip", ip), 10), (("pwchange_user", user_id), 5)):
        wait = _check(key, limit, _LOGIN_WINDOW)
        if wait:
            raise HTTPException(
                status_code=429,
                detail={"message": "Too many attempts. Try again later.", "code": "rate_limited"},
                headers={"Retry-After": str(wait)},
            )


# ---- password reset by e-mail (protects the shared SMTP quota) --------------
_FORGOT_WINDOW = 3600
FORGOT_PER_IP = 10        # requests / hour / IP
FORGOT_PER_ACCOUNT = 3    # e-mails / hour / login (existing or not: same behaviour)


def allow_forgot(request: Request, login: str) -> bool:
    """True if a reset e-mail may be sent. Never raises (the endpoint always answers 202)."""
    ip = _get_ip(request)
    if _check(("forgot_ip", ip), FORGOT_PER_IP, _FORGOT_WINDOW):
        return False
    if _check(("forgot_login", login.strip().lower()), FORGOT_PER_ACCOUNT, _FORGOT_WINDOW):
        return False
    return True


def check_reset_attempt(request: Request) -> None:
    """Raises 429 after 10 reset-password submissions / 15 min per IP."""
    wait = _check(("reset_ip", _get_ip(request)), 10, 900)
    if wait:
        raise HTTPException(
            status_code=429,
            detail={"message": "Too many attempts. Try again later.", "code": "rate_limited"},
            headers={"Retry-After": str(wait)},
        )
