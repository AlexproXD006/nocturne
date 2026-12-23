"""
JWT access tokens and refresh token management.
"""
from __future__ import annotations

import hashlib
import logging
import secrets
import sqlite3
import time
from dataclasses import dataclass
from datetime import datetime, timedelta, timezone
from typing import Optional

import jwt  # PyJWT

from . import config
from .db import connect

_ACCESS_ALG = "HS256"
_MAX_SIBLINGS = 5
_CONFIRMED_MAX = 4096
# A confirmation runs on the event loop: it must not wait for a locked database.
_CONFIRM_BUSY_MS = 200
_CONFIRM_RETRY_S = 5.0

logger = logging.getLogger("nocturne.auth")

# Refresh tokens already marked as received (insertion ordered), to write each one once.
_confirmed: dict[str, None] = {}
# Failed confirmations: when each may be tried again (insertion ordered).
_confirm_retry: dict[str, float] = {}


# ---------------------------------------------------------------------------
# Access tokens
# ---------------------------------------------------------------------------

def create_access_token(user_id: str, family_id: str, refresh_id: Optional[str] = None) -> tuple[str, int]:
    """Returns (token, expires_at unix timestamp).

    `refresh_id` is the refresh token issued with it: using the access token proves the client got both.
    """
    now = int(time.time())
    exp = now + config.ACCESS_TOKEN_TTL
    jti = secrets.token_hex(16)
    payload = {
        "sub": user_id,
        "fid": family_id,
        "iat": now,
        "exp": exp,
        "jti": jti,
        "typ": "access",
    }
    if refresh_id:
        payload["rid"] = refresh_id
    token = jwt.encode(payload, config.JWT_SECRET, algorithm=_ACCESS_ALG)
    return token, exp


def decode_access_token(token: str) -> Optional[dict]:
    """
    Returns the payload dict or None if invalid/expired.
    Strictly pins algorithm to HS256; rejects 'none' and others.
    """
    try:
        payload = jwt.decode(
            token,
            config.JWT_SECRET,
            algorithms=[_ACCESS_ALG],
            options={"require": ["exp", "sub", "fid", "jti", "typ"]},
        )
        if payload.get("typ") != "access":
            return None
        return payload
    except jwt.PyJWTError:
        return None


# ---------------------------------------------------------------------------
# Refresh tokens
# ---------------------------------------------------------------------------

def _hash_token(raw: str) -> str:
    return hashlib.sha256(raw.encode()).hexdigest()


def _insert_refresh_token(conn: sqlite3.Connection, user_id: str, family_id: str, now: datetime,
                          parent_id: Optional[str] = None) -> tuple[str, str]:
    raw = secrets.token_urlsafe(32)
    token_id = "rt_" + secrets.token_hex(16)
    expires_at = now + timedelta(seconds=config.REFRESH_TOKEN_TTL)
    conn.execute(
        """
        INSERT INTO v1_refresh_tokens
            (id, family_id, user_id, token_hash, created_at, expires_at, parent_id)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        """,
        (token_id, family_id, user_id, _hash_token(raw), now.isoformat(), expires_at.isoformat(), parent_id),
    )
    return raw, token_id


def create_refresh_token(user_id: str, family_id: str) -> tuple[str, str]:
    """
    Creates a new refresh token in the given family.
    Returns (raw_token, token_id).
    """
    with connect() as conn:
        return _insert_refresh_token(conn, user_id, family_id, datetime.now(timezone.utc))


def confirm_refresh(refresh_id: str) -> None:
    """Records that the client holds this refresh token (it used the access token sent with it).
    Never raises: the request that proves it must go on."""
    if refresh_id in _confirmed or time.monotonic() < _confirm_retry.get(refresh_id, 0.0):
        return
    try:
        with connect() as conn:
            conn.execute(f"PRAGMA busy_timeout={_CONFIRM_BUSY_MS}")
            conn.execute("UPDATE v1_refresh_tokens SET confirmed_at=? WHERE id=? AND confirmed_at IS NULL",
                         (datetime.now(timezone.utc).isoformat(), refresh_id))
    except sqlite3.Error as exc:
        logger.warning("could not confirm a refresh token: %s", exc)
        _remember(_confirm_retry, refresh_id, time.monotonic() + _CONFIRM_RETRY_S)
        return
    _confirm_retry.pop(refresh_id, None)
    _remember(_confirmed, refresh_id, None)


def _remember(memory: dict, key: str, value: object) -> None:
    memory[key] = value
    if len(memory) > _CONFIRMED_MAX:
        del memory[next(iter(memory))]


def create_token_family(user_id: str) -> str:
    """Creates a new token family and returns its id."""
    family_id = "fam_" + secrets.token_hex(16)
    now = datetime.now(timezone.utc).isoformat()
    with connect() as conn:
        conn.execute(
            "INSERT INTO v1_token_families(id, user_id, created_at) VALUES (?,?,?)",
            (family_id, user_id, now),
        )
    return family_id


@dataclass(frozen=True)
class Rotated:
    raw: str
    token_id: str
    user_id: str
    family_id: str


class RefreshDenied(Exception):
    """The refresh token cannot be used any more. `reason` tells the app what to explain."""

    def __init__(self, reason: str):
        super().__init__(reason)
        self.reason = reason     # unknown | expired | superseded | reuse | logout | password_change | ...


def rotate_refresh_token(raw_token: str) -> Rotated:
    """Exchanges a refresh token for the next one of its family.

    A used token is accepted again in two cases, because the client may never have got the answer:
      * it was used a moment ago (two parts of the same app refreshing at once): a sibling is issued;
      * no token issued for it was ever used: those are replaced.
    Anything else is a stolen token being replayed: the whole family is revoked.
    """
    now = datetime.now(timezone.utc)
    now_iso = now.isoformat()
    conn = connect()
    try:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute(
            """
            SELECT rt.id, rt.family_id, rt.user_id, rt.used_at, rt.revoked_at, rt.expires_at,
                   tf.revoked_at AS family_revoked_at, tf.revoked_reason
            FROM v1_refresh_tokens rt JOIN v1_token_families tf ON rt.family_id = tf.id
            WHERE rt.token_hash = ?
            """,
            (_hash_token(raw_token),),
        ).fetchone()
        if row is None:
            raise RefreshDenied("unknown")
        if row["family_revoked_at"] is not None:
            raise RefreshDenied(row["revoked_reason"] or "revoked")   # the original reason is never rewritten
        if row["revoked_at"] is not None:
            raise RefreshDenied("superseded")
        if row["expires_at"] < now_iso:
            raise RefreshDenied("expired")

        if row["used_at"] is None:
            conn.execute("UPDATE v1_refresh_tokens SET used_at=? WHERE id=?", (now_iso, row["id"]))
        else:
            children = conn.execute(
                "SELECT id, used_at, confirmed_at, revoked_at FROM v1_refresh_tokens WHERE parent_id=?",
                (row["id"],),
            ).fetchall()
            alive = [c for c in children if c["revoked_at"] is None]
            recent = (now - datetime.fromisoformat(row["used_at"])).total_seconds() <= config.REFRESH_GRACE_S
            if alive and recent and len(children) < _MAX_SIBLINGS:
                pass                                                  # both answers stay valid
            elif alive and all(c["used_at"] is None and c["confirmed_at"] is None for c in alive):
                conn.executemany("UPDATE v1_refresh_tokens SET revoked_at=? WHERE id=?",
                                 [(now_iso, c["id"]) for c in alive])
            else:
                conn.execute("UPDATE v1_token_families SET revoked_at=?, revoked_reason='reuse' WHERE id=?",
                             (now_iso, row["family_id"]))
                conn.execute("UPDATE v1_refresh_tokens SET revoked_at=? WHERE family_id=? AND revoked_at IS NULL",
                             (now_iso, row["family_id"]))
                conn.commit()
                raise RefreshDenied("reuse")

        new_raw, new_id = _insert_refresh_token(conn, row["user_id"], row["family_id"], now, parent_id=row["id"])
        conn.commit()
        return Rotated(new_raw, new_id, row["user_id"], row["family_id"])
    except BaseException:
        conn.rollback()      # no-op after a commit
        raise
    finally:
        conn.close()


def revoke_family(family_id: str, reason: str = "logout") -> None:
    now_iso = datetime.now(timezone.utc).isoformat()
    with connect() as conn:
        conn.execute(
            "UPDATE v1_token_families SET revoked_at=?, revoked_reason=? WHERE id=? AND revoked_at IS NULL",
            (now_iso, reason, family_id),
        )
        conn.execute(
            "UPDATE v1_refresh_tokens SET revoked_at=? WHERE family_id=? AND revoked_at IS NULL",
            (now_iso, family_id),
        )


def revoke_all_user_families(user_id: str, reason: str = "password_change") -> None:
    now_iso = datetime.now(timezone.utc).isoformat()
    with connect() as conn:
        conn.execute(
            "UPDATE v1_token_families SET revoked_at=?, revoked_reason=? WHERE user_id=? AND revoked_at IS NULL",
            (now_iso, reason, user_id),
        )
        conn.execute(
            """
            UPDATE v1_refresh_tokens SET revoked_at=?
            WHERE user_id=? AND revoked_at IS NULL
            """,
            (now_iso, user_id),
        )
        conn.execute("DELETE FROM v1_app_passwords WHERE user_id=?", (user_id,))  # other music apps sign out too


def revoke_other_user_families(user_id: str, keep_family_id: Optional[str], reason: str = "password_change") -> None:
    """Revoke every active session of the user except keep_family_id."""
    now_iso = datetime.now(timezone.utc).isoformat()
    keep = keep_family_id or ""
    with connect() as conn:
        conn.execute(
            "UPDATE v1_token_families SET revoked_at=?, revoked_reason=? "
            "WHERE user_id=? AND revoked_at IS NULL AND id<>?",
            (now_iso, reason, user_id, keep),
        )
        conn.execute(
            "UPDATE v1_refresh_tokens SET revoked_at=? "
            "WHERE user_id=? AND revoked_at IS NULL AND family_id<>?",
            (now_iso, user_id, keep),
        )
        conn.execute("DELETE FROM v1_app_passwords WHERE user_id=?", (user_id,))  # other music apps sign out too


def get_family_by_token_hash(raw_token: str) -> Optional[str]:
    """Returns the family_id for a raw token (without consuming it), or None."""
    h = _hash_token(raw_token)
    with connect() as conn:
        row = conn.execute(
            "SELECT family_id FROM v1_refresh_tokens WHERE token_hash=?", (h,)
        ).fetchone()
    return row["family_id"] if row else None


def is_family_revoked(family_id: str) -> bool:
    with connect() as conn:
        row = conn.execute(
            "SELECT revoked_at FROM v1_token_families WHERE id=?", (family_id,)
        ).fetchone()
    return row is None or row["revoked_at"] is not None
