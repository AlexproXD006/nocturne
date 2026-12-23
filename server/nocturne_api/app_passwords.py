"""
App passwords: what other music apps (OpenSubsonic, /rest) sign in with.

  GET    /v1/me/app-passwords         -> {items, serverUrl, username}
  POST   /v1/me/app-passwords {name}  -> the new one, password included (the only time it is shown)
  DELETE /v1/me/app-passwords/{id}    -> 204

Nothing secret is stored: a password is derived from the server's key, the account, the row's id and its
date, so it can be checked again and a copy of the database gives nothing away. The first group is the id.
"""
from __future__ import annotations

import hashlib
import hmac
import secrets
from datetime import datetime, timedelta, timezone
from typing import Callable, Optional

from fastapi import APIRouter, Depends, HTTPException, Response
from pydantic import BaseModel

from . import config
from .auth import require_user
from .db import connect

ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz"
MAX_PER_ACCOUNT = 20
NAME_MAX = 60
_ID_LEN = 4
_SECRET_LEN = 16
_USED_EVERY = timedelta(hours=1)

router = APIRouter(tags=["app passwords"])


def _err(status: int, message: str, code: str) -> HTTPException:
    return HTTPException(status_code=status, detail={"message": message, "code": code})


def _password(user_id: str, password_id: str, created_at: str) -> str:
    """Without dashes."""
    key = hmac.new(config.MEDIA_SECRET.encode(), b"app-passwords", hashlib.sha256).digest()
    digest = hmac.new(key, f"{user_id}|{password_id}|{created_at}".encode(), hashlib.sha256).digest()
    # 256 is a multiple of the alphabet's 32, so every letter is equally likely.
    return password_id + "".join(ALPHABET[b % len(ALPHABET)] for b in digest[:_SECRET_LEN])


def _dashed(password: str) -> str:
    return "-".join(password[i:i + 4] for i in range(0, len(password), 4))


def find(user_id: str, matches: Callable[[str], bool]) -> Optional[dict]:
    """The row of this account whose password `matches` accepts, tried with and without dashes."""
    with connect() as conn:
        rows = conn.execute("SELECT * FROM v1_app_passwords WHERE user_id=?", (user_id,)).fetchall()
    for row in rows:
        plain = _password(user_id, row["id"], row["created_at"])
        if matches(plain) or matches(_dashed(plain)):
            return dict(row)
    return None


def owner_of_key(key: str) -> Optional[str]:
    """The account that may own this key, going by its id; `find` still has to confirm it."""
    with connect() as conn:
        row = conn.execute("SELECT user_id FROM v1_app_passwords WHERE id=?",
                           (key.replace("-", "")[:_ID_LEN],)).fetchone()
    return row["user_id"] if row else None


def mark_used(row: dict, client: Optional[str]) -> None:
    """At most one write an hour, unless a different app is using it."""
    now = datetime.now(timezone.utc)
    last = row.get("last_used_at")
    if last and row.get("last_used_by") == client and now - datetime.fromisoformat(last) < _USED_EVERY:
        return
    with connect() as conn:
        conn.execute("UPDATE v1_app_passwords SET last_used_at=?, last_used_by=? WHERE id=?",
                     (now.isoformat(), client, row["id"]))


@router.get("/me/app-passwords")
def list_app_passwords(account: dict = Depends(require_user)):
    with connect() as conn:
        rows = conn.execute(
            "SELECT * FROM v1_app_passwords WHERE user_id=? ORDER BY created_at DESC", (account["id"],)
        ).fetchall()
    return {
        "items": [{"id": r["id"], "name": r["name"], "createdAt": r["created_at"],
                   "lastUsedAt": r["last_used_at"], "lastUsedBy": r["last_used_by"]} for r in rows],
        "serverUrl": config.PUBLIC_URL,
        "username": account["username"],
    }


class AppPasswordBody(BaseModel):
    name: Optional[str] = None


@router.post("/me/app-passwords", status_code=201)
def create_app_password(body: AppPasswordBody, account: dict = Depends(require_user)):
    name = (body.name or "").strip()
    if not name or len(name) > NAME_MAX:
        raise _err(400, f"Name must be 1–{NAME_MAX} characters.", "bad_request")
    created_at = datetime.now(timezone.utc).isoformat()
    conn = connect()
    try:
        with conn:
            conn.execute("BEGIN IMMEDIATE")  # two requests at once must not go over the limit
            count = conn.execute("SELECT COUNT(*) FROM v1_app_passwords WHERE user_id=?",
                                 (account["id"],)).fetchone()[0]
            if count >= MAX_PER_ACCOUNT:
                raise _err(409, f"You already have {MAX_PER_ACCOUNT} app passwords. Delete one first.",
                           "limit_reached")
            while True:
                password_id = "".join(secrets.choice(ALPHABET) for _ in range(_ID_LEN))
                if not conn.execute("SELECT 1 FROM v1_app_passwords WHERE id=?", (password_id,)).fetchone():
                    break
            conn.execute("INSERT INTO v1_app_passwords(id, user_id, name, created_at) VALUES (?,?,?,?)",
                         (password_id, account["id"], name, created_at))
    finally:
        conn.close()
    return {"id": password_id, "name": name, "createdAt": created_at,
            "password": _dashed(_password(account["id"], password_id, created_at))}


@router.delete("/me/app-passwords/{password_id}", status_code=204)
def delete_app_password(password_id: str, account: dict = Depends(require_user)):
    with connect() as conn:
        deleted = conn.execute("DELETE FROM v1_app_passwords WHERE id=? AND user_id=?",
                               (password_id, account["id"])).rowcount
    if not deleted:
        raise _err(404, "App password not found.", "not_found")
    return Response(status_code=204)
