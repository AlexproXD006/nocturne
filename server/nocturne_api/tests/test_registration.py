"""Self-service sign-up: modes, validation, abuse limits, approval and what a limited account may not do."""
from __future__ import annotations

import pytest

from nocturne_api import ratelimit, registration as reg, settings_store
from nocturne_api.auth import create_account, get_account_by_username
from nocturne_api.db import connect

from .test_social import PEOPLE

PW = "luna-llena-2026"


def H(tok):
    return {"Authorization": f"Bearer {tok}"}


@pytest.fixture(autouse=True)
def clean(app, monkeypatch):
    with connect() as c:
        # Also those the tests about friends make: here their names have to be free.
        c.execute(f"DELETE FROM v1_accounts WHERE self_registered=1 OR username IN ({','.join('?' * len(PEOPLE))})", list(PEOPLE))
        c.execute("DELETE FROM v1_settings WHERE key='registration'")
    ratelimit._windows.clear()
    monkeypatch.setattr(reg, "PER_IP_HOUR", 50)
    yield
    ratelimit._windows.clear()


def mode(m):
    settings_store.put(settings_store.REGISTRATION, m)


async def signup(client, username="ana", password=PW, **kw):
    headers = kw.pop("headers", {"Accept-Language": "es"})
    return await client.post("/auth/register", json={"username": username, "password": password, **kw}, headers=headers)


async def test_closed_by_default(client):
    assert (await client.get("/info")).json()["registration"] == "closed"
    r = await signup(client)
    assert r.status_code == 403 and r.json()["code"] == "registration_closed" and "cerrado" in r.json()["message"]
    assert "closed" in (await signup(client, headers={"Accept-Language": "en-GB"})).json()["message"]
    assert get_account_by_username("ana") is None


async def test_only_admins_choose_the_mode(client, admin_token, user_token):
    assert (await client.put("/admin/settings", json={"registration": "open"}, headers=H(user_token))).status_code == 403
    assert (await client.put("/admin/settings", json={"registration": "whatever"}, headers=H(admin_token))).status_code == 400
    r = await client.put("/admin/settings", json={"registration": "approval"}, headers=H(admin_token))
    assert r.json()["registration"] == "approval" and (await client.get("/info")).json()["registration"] == "approval"


async def test_open_signs_in_at_once_as_a_limited_user(client):
    mode("open")
    r = await signup(client, displayName="<b>Ana</b>", email=" Ana@Example.com ")
    assert r.status_code == 201, r.text
    me = (await client.get("/me", headers=H(r.json()["accessToken"]))).json()
    assert me["role"] == "user" and me["limited"] is True and me["displayName"] == "bAna/b" and me["email"] == "ana@example.com"
    assert (await client.post("/auth/login", json={"username": "ana", "password": PW})).status_code == 200


async def test_cannot_ask_for_a_role_or_trust(client):
    mode("open")
    r = await signup(client, role="admin", trusted=True, canStreamYoutube=True)
    me = (await client.get("/me", headers=H(r.json()["accessToken"]))).json()
    assert me["role"] == "user" and me["limited"] is True and me["canStreamYoutube"] is False


@pytest.mark.parametrize("username", ["ab", "a" * 25, "con espacio", "ñandu", "Admin", "root", "-ana", "a@b.com", "<x>"])
async def test_bad_usernames(client, username):
    mode("open")
    assert (await signup(client, username)).status_code == 400


@pytest.mark.parametrize("password", ["corta", "contraseña123", "aaaaaaaaaaaa", "ana-ana-ana-1"])
async def test_weak_passwords(client, password):
    mode("open")
    r = await signup(client, password=password)
    assert r.status_code == 400 and r.json()["code"] == "weak_password"


async def test_taken_name_and_email_look_the_same(client):
    mode("open")
    assert (await signup(client, email="ana@example.com")).status_code == 201
    a, b = await signup(client, "ANA"), await signup(client, "otra", email="ANA@example.com")
    assert a.status_code == b.status_code == 409 and a.json() == b.json()
    assert (await signup(client, "otra", email="nope")).json()["code"] == "invalid_email"


async def test_approval_flow(client, admin_token, monkeypatch):
    from nocturne_api.admin import routes as adm
    sent = []

    async def mail(to, builder, *args):
        sent.append((to, builder(*args)[0]))
        return {"sent": True}
    monkeypatch.setattr(adm, "_mail_result", mail)
    mode("approval")
    r = await signup(client, email="ana@example.com", language="es")
    assert r.status_code == 202 and r.json() == {"status": "pending"}
    r = await client.post("/auth/login", json={"username": "ana", "password": PW})
    assert r.status_code == 403 and r.json()["code"] == "account_pending"
    assert (await client.post("/auth/login", json={"username": "ana", "password": "wrong-password"})).status_code == 401
    u = next(x for x in (await client.get("/admin/users", headers=H(admin_token))).json()["users"] if x["username"] == "ana")
    assert u["pending"] and u["selfRegistered"] and not u["trusted"]
    r = await client.patch(f"/admin/users/{u['id']}", json={"approve": True}, headers=H(admin_token))
    assert r.json()["pending"] is False and r.json()["disabled"] is False and r.json()["trusted"] is False
    assert sent == [("ana@example.com", "Tu cuenta de Nocturne está lista")]
    assert (await client.post("/auth/login", json={"username": "ana", "password": PW})).status_code == 200


async def test_bots_and_floods(client, monkeypatch):
    mode("open")
    r = await signup(client, "bot1", website="http://spam")
    assert r.status_code == 202 and get_account_by_username("bot1") is None
    monkeypatch.setattr(reg, "PER_IP_HOUR", 2)
    codes = [(await signup(client, f"persona{i}")).status_code for i in range(3)]
    assert codes == [201, 201, 429]
    ratelimit._windows.clear()
    monkeypatch.setattr(reg.config, "REGISTRATIONS_PER_DAY", 2)
    assert (await signup(client, "persona9")).status_code == 429
    monkeypatch.setattr(reg.config, "REGISTRATIONS_PER_DAY", 50)
    monkeypatch.setattr(reg.config, "REGISTRATIONS_MAX", 2)
    assert (await signup(client, "persona9")).status_code == 429


LIMITED = [("POST", "/tracks/track001/stems", None), ("GET", "/tracks/track001/stems/zip", None), ("PUT", "/tracks/track001/lyrics", {"format": "lrc", "content": "[00:01.00]x"}),
           ("DELETE", "/tracks/track001/lyrics", None), ("PUT", "/tracks/track001/lyrics/offset", {"offsetMs": 100}), ("GET", "/tracks/track001/download", None),
           ("GET", "/tracks/track001/lyrics/translation?to=es", None), ("POST", "/tracks/track001/lyrics/publish-lrclib", None), ("PUT", "/playlists/x/share", {"public": True})]


async def test_limited_accounts_listen_but_do_not_change_anything_shared(client, admin_token):
    mode("open")
    s = (await signup(client)).json()
    h = H(s["accessToken"])
    for method, path, body in LIMITED:
        r = await client.request(method, path, json=body, headers=h)
        assert r.status_code == 403 and r.json()["code"] == "account_limited", path
    assert (await client.get("/library/tracks", headers=h)).status_code == 200
    assert (await client.post("/playlists", json={"name": "Mía"}, headers=h)).status_code == 201
    assert (await client.put("/tracks/track001/liked", headers=h)).status_code == 204
    await client.patch(f"/admin/users/{s['user']['id']}", json={"trusted": True}, headers=H(admin_token))
    assert (await client.get("/me", headers=h)).json()["limited"] is False
    assert (await client.put("/tracks/track001/lyrics/offset", json={"offsetMs": 0}, headers=h)).status_code == 200


async def test_limited_spotify_import_downloads_nothing(client, monkeypatch):
    from nocturne_api import config, spotify, spotify_import as si
    monkeypatch.setattr(config, "SPOTIFY_CLIENT_ID", "x")
    monkeypatch.setattr(config, "SPOTIFY_CLIENT_SECRET", "y")
    monkeypatch.setattr(si, "ensure_worker", lambda: None)

    async def meta(uid, pid):
        return {"name": "L", "images": []}
    monkeypatch.setattr(spotify, "read_meta", meta)
    mode("open")
    h = H((await signup(client)).json()["accessToken"])
    r = await client.post("/spotify/imports", json={"playlist": "P" * 22, "download": True}, headers=h)
    assert r.status_code == 202
    with connect() as c:
        assert c.execute("SELECT download FROM v1_spotify_imports WHERE id=?", (r.json()["id"],)).fetchone()[0] == 0


async def test_accounts_made_by_an_admin_stay_trusted(client):
    if not get_account_by_username("de_confianza"):
        create_account("de_confianza", PW)
    r = await client.post("/auth/login", json={"username": "de_confianza", "password": PW})
    assert r.json()["user"]["limited"] is False
