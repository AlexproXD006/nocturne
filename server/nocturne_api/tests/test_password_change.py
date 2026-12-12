"""Mandatory password change for admin-created users."""
import pytest

H = lambda t: {"Authorization": f"Bearer {t}"}


async def _mk(client, admin_token, name, flag=None, pw="temporary-pass1"):
    body = {"username": name, "password": pw, "role": "user"}
    if flag is not None:
        body["mustChangePassword"] = flag
    r = await client.post("/admin/users", json=body, headers=H(admin_token))
    assert r.status_code == 201, r.text
    return r.json()


async def _login(client, name, pw="temporary-pass1"):
    r = await client.post("/auth/login", json={"username": name, "password": pw})
    assert r.status_code == 200, r.text
    return r.json()


async def test_flag_default_true_on_create_and_listing(client, admin_token):
    u = await _mk(client, admin_token, "pwc_a")
    assert u["mustChangePassword"] is True
    u2 = await _mk(client, admin_token, "pwc_b", flag=False)
    assert u2["mustChangePassword"] is False
    r = await client.get("/admin/users", headers=H(admin_token))
    by = {x["username"]: x for x in r.json()["users"]}
    assert by["pwc_a"]["mustChangePassword"] is True
    assert by["pwc_b"]["mustChangePassword"] is False
    assert by["testadmin"]["mustChangePassword"] is False


async def test_login_and_me_expose_flag(client, admin_token):
    await _mk(client, admin_token, "pwc_c")
    s = await _login(client, "pwc_c")
    assert s["user"]["mustChangePassword"] is True
    r = await client.get("/me", headers=H(s["accessToken"]))
    assert r.status_code == 200 and r.json()["mustChangePassword"] is True
    rr = await client.post("/auth/refresh", json={"refreshToken": s["refreshToken"]})
    assert rr.status_code == 200 and rr.json()["user"]["mustChangePassword"] is True


async def test_gate_blocks_and_allow_list(client, admin_token):
    await _mk(client, admin_token, "pwc_d")
    s = await _login(client, "pwc_d")
    for path in ("/library/tracks", "/me/eq", "/me/eq/presets"):
        r = await client.get(path, headers=H(s["accessToken"]))
        assert r.status_code == 403, path
        assert r.json()["code"] == "password_change_required"
    assert (await client.get("/me", headers=H(s["accessToken"]))).status_code == 200
    r = await client.post("/auth/logout", json={"refreshToken": s["refreshToken"]})
    assert r.status_code == 204


async def test_unflagged_user_not_gated(client, admin_token, user_token):
    r = await client.get("/me/eq", headers=H(user_token))
    assert r.status_code != 403


async def test_change_flow_clears_flag_and_revokes_others(client, admin_token):
    await _mk(client, admin_token, "pwc_e")
    s1 = await _login(client, "pwc_e")
    s2 = await _login(client, "pwc_e")
    r = await client.post("/me/password", headers=H(s1["accessToken"]),
                          json={"currentPassword": "temporary-pass1", "newPassword": "Brand-new-pass-77"})
    assert r.status_code == 200, r.text
    assert r.json()["user"]["mustChangePassword"] is False
    # current session continues and is no longer gated
    assert (await client.get("/me/eq", headers=H(s1["accessToken"]))).status_code != 403
    me = await client.get("/me", headers=H(s1["accessToken"]))
    assert me.json()["mustChangePassword"] is False
    # other session revoked
    assert (await client.get("/me", headers=H(s2["accessToken"]))).status_code == 401
    rr = await client.post("/auth/refresh", json={"refreshToken": s2["refreshToken"]})
    assert rr.status_code == 401
    rr = await client.post("/auth/refresh", json={"refreshToken": s1["refreshToken"]})
    assert rr.status_code == 200
    # old password dead, new works
    bad = await client.post("/auth/login", json={"username": "pwc_e", "password": "temporary-pass1"})
    assert bad.status_code == 401
    await _login(client, "pwc_e", "Brand-new-pass-77")
    from nocturne_api.auth import get_account_by_username
    assert get_account_by_username("pwc_e")["password_changed_at"]


async def test_policy_errors(client, admin_token):
    await _mk(client, admin_token, "pwc_f")
    s = await _login(client, "pwc_f")
    h = H(s["accessToken"])
    async def chg(cur, new):
        return await client.post("/me/password", headers=h, json={"currentPassword": cur, "newPassword": new})
    r = await chg("wrong-current", "Brand-new-pass-77")
    assert r.status_code == 401 and r.json()["code"] == "invalid_current_password"
    r = await chg("temporary-pass1", "temporary-pass1")
    assert r.status_code == 400 and r.json()["code"] == "same_password"
    from nocturne_api import ratelimit
    ratelimit._windows.clear()
    for weak in ("short1", "password123", "x" * 257, "aaaaaaaaaa"):
        ratelimit._windows.clear()
        r = await chg("temporary-pass1", weak)
        assert r.status_code == 400 and r.json()["code"] == "weak_password", weak
    # still flagged after failures
    assert (await client.get("/me", headers=h)).json()["mustChangePassword"] is True


async def test_change_rate_limited(client, admin_token):
    await _mk(client, admin_token, "pwc_g")
    s = await _login(client, "pwc_g")
    codes = []
    for _ in range(7):
        r = await client.post("/me/password", headers=H(s["accessToken"]),
                              json={"currentPassword": "nope", "newPassword": "Brand-new-pass-77"})
        codes.append(r.status_code)
    assert codes[:5] == [401] * 5 and 429 in codes[5:]


async def test_admin_reset_sets_flag(client, admin_token):
    u = await _mk(client, admin_token, "pwc_h", flag=False)
    assert (await _login(client, "pwc_h"))["user"]["mustChangePassword"] is False
    r = await client.patch(f"/admin/users/{u['id']}", headers=H(admin_token),
                           json={"password": "reset-pass-12345"})
    assert r.status_code == 200 and r.json()["mustChangePassword"] is True
    r = await client.patch(f"/admin/users/{u['id']}", headers=H(admin_token),
                           json={"password": "reset-pass-67890", "mustChangePassword": False})
    assert r.json()["mustChangePassword"] is False


async def test_migration_keeps_existing_accounts_unflagged(tmp_path, monkeypatch):
    import sqlite3
    from nocturne_api import db
    path = str(tmp_path / "old.db")
    c = sqlite3.connect(path)
    c.executescript("""CREATE TABLE v1_accounts (id TEXT PRIMARY KEY, username TEXT, display_name TEXT,
        password_hash TEXT, role TEXT NOT NULL DEFAULT 'user', disabled INTEGER NOT NULL DEFAULT 0,
        created_at TEXT, last_login_at TEXT);
        INSERT INTO v1_accounts(id,username,created_at) VALUES ('u1','old','x');""")
    c.commit(); c.close()
    monkeypatch.setattr(db, "connect", lambda: _conn(path))
    db.migrate(); db.migrate()
    c = sqlite3.connect(path)
    cols = {r[1] for r in c.execute("PRAGMA table_info(v1_accounts)")}
    assert {"must_change_password", "password_changed_at"} <= cols
    assert c.execute("SELECT must_change_password FROM v1_accounts WHERE id='u1'").fetchone()[0] == 0


def _conn(path):
    import sqlite3
    c = sqlite3.connect(path)
    c.row_factory = sqlite3.Row
    return c
