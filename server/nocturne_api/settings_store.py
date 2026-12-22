"""Server settings stored in the Nocturne DB (v1_settings, key/value), editable from Admin."""
from __future__ import annotations

from typing import Optional

from .db import connect

YOUTUBE_STREAMING = "youtubeStreaming"
REGISTRATION = "registration"            # closed | approval | open (see registration.py)


def get(key: str, default: Optional[str] = None) -> Optional[str]:
    with connect() as conn:
        row = conn.execute("SELECT value FROM v1_settings WHERE key=?", (key,)).fetchone()
    return row["value"] if row else default


def put(key: str, value: str, user_id: Optional[str] = None) -> None:
    with connect() as conn:
        conn.execute(
            "INSERT INTO v1_settings(key,value,updated_at,updated_by) VALUES(?,?,datetime('now'),?) "
            "ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at, "
            "updated_by=excluded.updated_by",
            (key, value, user_id),
        )


def get_bool(key: str, default: bool = False) -> bool:
    v = get(key)
    if v is None:
        return default
    return v.strip().lower() in ("1", "true", "yes", "on")


def put_bool(key: str, value: bool, user_id: Optional[str] = None) -> None:
    put(key, "1" if value else "0", user_id)


def youtube_enabled() -> bool:
    """YouTube streaming is OFF unless an admin turns it on."""
    return get_bool(YOUTUBE_STREAMING, False)


def can_stream_youtube(account: Optional[dict]) -> bool:
    """Effective permission: feature enabled AND (admin OR per-user flag)."""
    if not account or not youtube_enabled():
        return False
    return account.get("role") == "admin" or bool(account.get("can_stream_youtube"))
