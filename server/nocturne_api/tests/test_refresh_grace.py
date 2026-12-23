"""Refresh token rotation that survives lost answers and still detects stolen tokens."""
from __future__ import annotations

import secrets
import sqlite3
import time
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest

from nocturne_api import tokens
from nocturne_api.auth import create_account
from nocturne_api.db import connect


async def _login(client) -> dict:
    name = "grace_" + secrets.token_hex(4)
    create_account(name, "gracetest12345!", role="user")
    r = await client.post("/auth/login", json={"username": name, "password": "gracetest12345!"})
    assert r.status_code == 200
    return r.json()


async def _refresh(client, raw: str):
    return await client.post("/auth/refresh", json={"refreshToken": raw})


async def _me(client, access: str):
    return await client.get("/me", headers={"Authorization": f"Bearer {access}"})


def _set(raw: str, column: str, seconds_ago: float) -> None:
    value = (datetime.now(timezone.utc) - timedelta(seconds=seconds_ago)).isoformat()
    with connect() as conn:
        conn.execute(f"UPDATE v1_refresh_tokens SET {column}=? WHERE token_hash=?", (value, tokens._hash_token(raw)))


def _assert_denied(response, code: str, reason: str) -> None:
    assert response.status_code == 401
    assert response.json() == {"message": "Session expired or revoked.", "code": code, "reason": reason}


async def test_normal_refresh(client):
    r0 = (await _login(client))["refreshToken"]
    r = await _refresh(client, r0)
    assert r.status_code == 200
    assert r.json()["refreshToken"] != r0
    assert (await _me(client, r.json()["accessToken"])).status_code == 200


async def test_two_refreshes_at_once_both_survive(client):
    r0 = (await _login(client))["refreshToken"]
    a, b = await _refresh(client, r0), await _refresh(client, r0)
    assert a.status_code == b.status_code == 200
    for answer in (a, b):
        assert (await _refresh(client, answer.json()["refreshToken"])).status_code == 200


async def test_siblings_are_bounded(client):
    r0 = (await _login(client))["refreshToken"]
    answers = [await _refresh(client, r0) for _ in range(tokens._MAX_SIBLINGS + 1)]
    assert all(a.status_code == 200 for a in answers)
    _assert_denied(await _refresh(client, answers[0].json()["refreshToken"]), "session_revoked", "superseded")
    assert (await _refresh(client, answers[-1].json()["refreshToken"])).status_code == 200


async def test_lost_answer_an_hour_ago(client):
    r0 = (await _login(client))["refreshToken"]
    lost = (await _refresh(client, r0)).json()["refreshToken"]
    _set(r0, "used_at", 3600)

    again = await _refresh(client, r0)
    assert again.status_code == 200
    _assert_denied(await _refresh(client, lost), "session_revoked", "superseded")
    assert (await _refresh(client, again.json()["refreshToken"])).status_code == 200


async def test_old_token_after_new_one_was_used_in_a_request(client):
    r0 = (await _login(client))["refreshToken"]
    new = (await _refresh(client, r0)).json()
    assert (await _me(client, new["accessToken"])).status_code == 200
    _set(r0, "used_at", 3600)

    _assert_denied(await _refresh(client, r0), "session_revoked", "reuse")
    _assert_denied(await _refresh(client, new["refreshToken"]), "session_revoked", "reuse")
    r = await _me(client, new["accessToken"])
    assert r.status_code == 401 and r.json()["code"] == "session_revoked"


async def test_old_token_after_new_one_was_refreshed(client):
    r0 = (await _login(client))["refreshToken"]
    r1 = (await _refresh(client, r0)).json()["refreshToken"]
    r2 = (await _refresh(client, r1)).json()["refreshToken"]
    _set(r0, "used_at", 3600)

    _assert_denied(await _refresh(client, r0), "session_revoked", "reuse")
    _assert_denied(await _refresh(client, r2), "session_revoked", "reuse")


async def test_revocation_reason_is_never_rewritten(client):
    session = await _login(client)
    r0 = session["refreshToken"]
    user_id = session["user"]["id"]
    tokens.revoke_all_user_families(user_id)

    for _ in range(2):
        _assert_denied(await _refresh(client, r0), "session_revoked", "password_change")
    with connect() as conn:
        family = conn.execute("SELECT id FROM v1_token_families WHERE user_id=?", (user_id,)).fetchone()["id"]
    tokens.revoke_family(family, reason="logout")
    _assert_denied(await _refresh(client, r0), "session_revoked", "password_change")


async def test_missing_token_keeps_cookies(client):
    client.cookies.clear()
    r = await client.post("/auth/refresh", json={})
    assert r.status_code == 400
    assert "set-cookie" not in r.headers


async def test_expired_and_unknown(client):
    r0 = (await _login(client))["refreshToken"]
    _set(r0, "expires_at", 60)
    _assert_denied(await _refresh(client, r0), "token_expired", "expired")
    _assert_denied(await _refresh(client, "not-a-token"), "token_expired", "unknown")


async def test_disabled_account(client):
    session = await _login(client)
    with connect() as conn:
        conn.execute("UPDATE v1_accounts SET disabled=1 WHERE id=?", (session["user"]["id"],))
    _assert_denied(await _refresh(client, session["refreshToken"]), "account_disabled", "disabled")


async def test_busy_database_is_503_and_the_token_stays_good(client, monkeypatch):
    r0 = (await _login(client))["refreshToken"]

    def impatient():
        conn = connect()
        conn.execute("PRAGMA busy_timeout=50")
        return conn

    holder = connect()
    try:
        holder.execute("BEGIN IMMEDIATE")
        with monkeypatch.context() as patch:
            patch.setattr(tokens, "connect", impatient)
            r = await _refresh(client, r0)
    finally:
        holder.rollback()
        holder.close()
    assert r.status_code == 503
    assert r.json()["code"] == "busy"
    assert r.headers["retry-after"] == "2"
    assert "set-cookie" not in r.headers
    assert (await _refresh(client, r0)).status_code == 200


async def test_confirm_refresh_writes_once(client, monkeypatch):
    access = (await _login(client))["accessToken"]
    refresh_id = tokens.decode_access_token(access)["rid"]
    opened = []

    def counting():
        opened.append(1)
        return connect()

    monkeypatch.setattr(tokens, "connect", counting)
    tokens.confirm_refresh(refresh_id)
    tokens.confirm_refresh(refresh_id)
    assert len(opened) == 1
    with connect() as conn:
        row = conn.execute("SELECT confirmed_at FROM v1_refresh_tokens WHERE id=?", (refresh_id,)).fetchone()
    assert row["confirmed_at"]


def _fake_clock(monkeypatch) -> list[float]:
    """The clock of the retry delay, moved by the test."""
    now = [1000.0]
    monkeypatch.setattr(tokens, "time", SimpleNamespace(monotonic=lambda: now[0], time=time.time))
    return now


async def test_confirm_refresh_failure_is_retried_later(client, monkeypatch):
    refresh_id = tokens.decode_access_token((await _login(client))["accessToken"])["rid"]

    def broken():
        raise sqlite3.OperationalError("database is locked")

    clock = _fake_clock(monkeypatch)
    with monkeypatch.context() as patch:
        patch.setattr(tokens, "connect", broken)
        tokens.confirm_refresh(refresh_id)          # must not raise: the request goes on
    assert refresh_id not in tokens._confirmed
    clock[0] += tokens._CONFIRM_RETRY_S - 0.1
    tokens.confirm_refresh(refresh_id)              # too soon: not even tried
    assert refresh_id not in tokens._confirmed
    clock[0] += 0.2
    tokens.confirm_refresh(refresh_id)
    assert refresh_id in tokens._confirmed
    assert refresh_id not in tokens._confirm_retry


async def test_locked_database_does_not_hold_up_requests(client, monkeypatch):
    access = (await _login(client))["accessToken"]
    refresh_id = tokens.decode_access_token(access)["rid"]
    clock = _fake_clock(monkeypatch)

    def confirmed_at():
        with connect() as conn:
            return conn.execute("SELECT confirmed_at FROM v1_refresh_tokens WHERE id=?",
                                (refresh_id,)).fetchone()["confirmed_at"]

    holder = connect()
    try:
        holder.execute("BEGIN IMMEDIATE")
        start = time.perf_counter()
        r = await _me(client, access)
        assert time.perf_counter() - start < 1.0
        assert r.status_code == 200
    finally:
        holder.rollback()
        holder.close()
    assert confirmed_at() is None
    clock[0] += tokens._CONFIRM_RETRY_S + 0.1
    assert (await _me(client, access)).status_code == 200
    assert confirmed_at()


async def test_failed_confirmations_memory_is_bounded(client, monkeypatch):
    def broken():
        raise sqlite3.OperationalError("database is locked")

    monkeypatch.setattr(tokens, "_confirm_retry", {})
    monkeypatch.setattr(tokens, "_CONFIRMED_MAX", 2)
    monkeypatch.setattr(tokens, "connect", broken)
    for refresh_id in ("rt_d", "rt_e", "rt_f"):
        tokens.confirm_refresh(refresh_id)
    assert list(tokens._confirm_retry) == ["rt_e", "rt_f"]


def _clears_session_cookies(response) -> bool:
    cookies = response.headers.get_list("set-cookie")
    return all(any(c.startswith(f'{name}=""') and "Max-Age=0" in c for c in cookies)
               for name in ("nocturne_refresh", "nocturne_access"))


@pytest.mark.parametrize("reason", ["unknown", "expired", "reuse", "logout", "disabled"])
async def test_dead_session_clears_cookies(client, reason):
    session = await _login(client)
    raw = session["refreshToken"]
    if reason == "unknown":
        raw = "not-a-token"
    elif reason == "expired":
        _set(raw, "expires_at", 60)
    elif reason == "reuse":
        await _refresh(client, (await _refresh(client, raw)).json()["refreshToken"])
        _set(raw, "used_at", 3600)
    elif reason == "logout":
        assert (await client.post("/auth/logout", json={"refreshToken": raw})).status_code == 204
    else:
        with connect() as conn:
            conn.execute("UPDATE v1_accounts SET disabled=1 WHERE id=?", (session["user"]["id"],))
    client.cookies.clear()                          # the cookie would win over the body
    r = await _refresh(client, raw)
    assert r.status_code == 401
    assert r.json()["reason"] == reason
    assert r.headers["www-authenticate"] == "Bearer"
    assert _clears_session_cookies(r)


async def test_event_stream_authentication_confirms(client):
    from nocturne_api.routes_connect import _authenticate_sse

    access = (await _login(client))["accessToken"]
    await _authenticate_sse(None, access)
    with connect() as conn:
        row = conn.execute("SELECT confirmed_at FROM v1_refresh_tokens WHERE id=?",
                           (tokens.decode_access_token(access)["rid"],)).fetchone()
    assert row["confirmed_at"]


async def test_confirmed_memory_is_bounded(client, monkeypatch):
    monkeypatch.setattr(tokens, "_confirmed", {})
    monkeypatch.setattr(tokens, "_CONFIRMED_MAX", 2)
    for refresh_id in ("rt_a", "rt_b", "rt_c"):
        tokens.confirm_refresh(refresh_id)
    assert list(tokens._confirmed) == ["rt_b", "rt_c"]
