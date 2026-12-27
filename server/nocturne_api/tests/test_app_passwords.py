"""Tests for the passwords other music apps sign in with."""
from __future__ import annotations

import re
import secrets
import sqlite3

import pytest

from nocturne_api import config

pytestmark = pytest.mark.asyncio


async def _account(client, role: str = "user") -> tuple[dict, str, str]:
    """(headers, user id, username) of a new account."""
    from nocturne_api.auth import create_account
    username = f"apw_{secrets.token_hex(5)}"
    user_id = create_account(username, "account-pass-12345", role=role)
    r = await client.post("/auth/login", json={"username": username, "password": "account-pass-12345"})
    return {"Authorization": f"Bearer {r.json()['accessToken']}"}, user_id, username


async def _new(client, headers, name="Phone") -> dict:
    r = await client.post("/me/app-passwords", json={"name": name}, headers=headers)
    assert r.status_code == 201, r.text
    return r.json()


def _count(user_id: str) -> int:
    from nocturne_api.db import connect
    with connect() as conn:
        return conn.execute("SELECT COUNT(*) FROM v1_app_passwords WHERE user_id=?", (user_id,)).fetchone()[0]


async def test_info_advertises_it(client):
    assert (await client.get("/info")).json()["capabilities"]["openSubsonic"] is True


async def test_create_list_and_delete(client):
    headers, _, username = await _account(client)
    made = await _new(client, headers, "  Phone  ")
    assert made["name"] == "Phone"
    assert re.fullmatch(r"([0-9a-hjkmnp-tv-z]{4}-){4}[0-9a-hjkmnp-tv-z]{4}", made["password"])
    assert made["password"].startswith(made["id"])

    listed = (await client.get("/me/app-passwords", headers=headers)).json()
    assert listed["serverUrl"] == "http://testserver" and listed["username"] == username
    assert listed["items"] == [{"id": made["id"], "name": "Phone", "createdAt": made["createdAt"],
                                "lastUsedAt": None, "lastUsedBy": None}]

    assert (await client.delete(f"/me/app-passwords/{made['id']}", headers=headers)).status_code == 204
    assert (await client.get("/me/app-passwords", headers=headers)).json()["items"] == []
    assert (await client.delete(f"/me/app-passwords/{made['id']}", headers=headers)).status_code == 404


async def test_the_password_is_not_stored(client):
    headers, _, _ = await _account(client)
    password = (await _new(client, headers))["password"]
    conn = sqlite3.connect(config.DB_PATH)
    try:
        dump = "\n".join(conn.iterdump())
    finally:
        conn.close()
    assert password not in dump and password.replace("-", "") not in dump


async def test_name_limit_and_ownership(client):
    headers, _, _ = await _account(client)
    other, _, _ = await _account(client)
    for bad in ("", "   ", "x" * 61):
        r = await client.post("/me/app-passwords", json={"name": bad}, headers=headers)
        assert r.status_code == 400 and r.json()["code"] == "bad_request"
    first = await _new(client, headers, "x" * 60)
    assert (await client.delete(f"/me/app-passwords/{first['id']}", headers=other)).status_code == 404
    for _ in range(19):
        await _new(client, headers)
    r = await client.post("/me/app-passwords", json={"name": "one more"}, headers=headers)
    assert r.status_code == 409 and r.json()["code"] == "limit_reached"
    assert (await client.get("/me/app-passwords")).status_code == 401


async def test_changing_the_account_password_deletes_them(client):
    headers, user_id, _ = await _account(client)
    await _new(client, headers)
    r = await client.post("/me/password", headers=headers,
                          json={"currentPassword": "account-pass-12345", "newPassword": "another-pass-98765"})
    assert r.status_code == 200, r.text
    assert _count(user_id) == 0


async def test_resetting_by_email_deletes_them(client):
    import hashlib
    from datetime import datetime, timedelta, timezone
    from nocturne_api.db import connect
    headers, user_id, _ = await _account(client)
    await _new(client, headers)
    raw = secrets.token_urlsafe(32)
    now = datetime.now(timezone.utc)
    with connect() as conn:
        conn.execute(
            "INSERT INTO v1_password_resets(id, user_id, token_hash, created_at, expires_at) VALUES (?,?,?,?,?)",
            ("pr_" + secrets.token_hex(8), user_id, hashlib.sha256(raw.encode()).hexdigest(), now.isoformat(),
             (now + timedelta(minutes=5)).isoformat()))
    r = await client.post("/auth/reset-password", json={"token": raw, "newPassword": "another-pass-98765"})
    assert r.status_code == 200, r.text
    assert _count(user_id) == 0


async def test_admin_password_change_and_account_deletion(client, admin_token):
    from nocturne_api.db import connect
    admin = {"Authorization": f"Bearer {admin_token}"}
    headers, user_id, _ = await _account(client)
    await _new(client, headers)
    r = await client.patch(f"/admin/users/{user_id}", json={"password": "set-by-admin-12345"}, headers=admin)
    assert r.status_code == 200, r.text
    assert _count(user_id) == 0

    with connect() as conn:
        conn.execute("INSERT INTO v1_app_passwords(id, user_id, name, created_at) VALUES ('zzz1',?,'x','now')",
                     (user_id,))
        conn.execute("INSERT INTO v1_subsonic_queue(user_id, track_ids, changed_at) VALUES (?,'[]','now')",
                     (user_id,))
        conn.execute("INSERT INTO v1_plays(user_id, track_id, played_at, seconds) VALUES (?,'track001','now',100)", (user_id,))
        conn.execute("INSERT INTO v1_playlist_meta(playlist_id, owner_id, created_at, updated_at) VALUES ('pl_gone',?,'now','now')",
                     (user_id,))
        conn.execute("INSERT INTO v1_playlist_shares(playlist_id, token, created_at) VALUES ('pl_gone','gone-token','now')")
    assert (await client.delete(f"/admin/users/{user_id}", headers=admin)).status_code == 204
    assert _count(user_id) == 0
    with connect() as conn:
        assert not conn.execute("SELECT 1 FROM v1_playlist_shares WHERE playlist_id='pl_gone'").fetchone()
        conn.execute("DELETE FROM v1_playlist_meta WHERE playlist_id='pl_gone'")
        personal = [t for (t,) in conn.execute("SELECT name FROM sqlite_master WHERE type='table'").fetchall()
                    if any(c[1] == "user_id" for c in conn.execute(f"PRAGMA table_info({t})"))]
        # What they did for everybody stays: corrected lyrics and the reports about them.
        left = {t for t in personal if conn.execute(f"SELECT 1 FROM {t} WHERE user_id=?", (user_id,)).fetchone()}
    assert "v1_plays" in personal and left == set()
    with connect() as conn:
        assert not conn.execute("SELECT 1 FROM v1_subsonic_queue WHERE user_id=?", (user_id,)).fetchone()
