"""Account e-mail, welcome e-mail, password reset by e-mail (fake SMTP, nothing is sent)."""
import logging
import re
from datetime import datetime, timedelta, timezone

import pytest

from nocturne_api import config, mailer

def _code(r):
    j = r.json()
    return (j.get("detail") or j).get("code")


H = lambda t: {"Authorization": f"Bearer {t}"}
TEMP_PW = "Tmp-Welcome-pass-91"


class FakeSMTP:
    outbox = []
    fail = False

    def __init__(self):
        pass

    def send_message(self, msg):
        if FakeSMTP.fail:
            raise OSError("boom")
        FakeSMTP.outbox.append(msg)

    def quit(self):
        pass


@pytest.fixture(autouse=True)
def smtp(monkeypatch):
    for k, v in (("SMTP_HOST", "smtp.example.test"), ("SMTP_USER", "login@example.test"),
                 ("SMTP_PASSWORD", "s3cret-smtp-value"), ("SMTP_FROM", "no-reply@example.test"),
                 ("SMTP_DAILY_LIMIT", 1000)):
        monkeypatch.setattr(config, k, v)
    FakeSMTP.outbox, FakeSMTP.fail = [], False
    monkeypatch.setattr(mailer, "_open", lambda: FakeSMTP())


def _body(msg):
    text = msg.get_body(preferencelist=("plain",)).get_content()
    html = msg.get_body(preferencelist=("html",)).get_content()
    return text, html


async def _mk(client, admin_token, name, **extra):
    r = await client.post("/admin/users", json={"username": name, "password": TEMP_PW, **extra}, headers=H(admin_token))
    return r


async def test_welcome_email_sent_and_secret_hygiene(client, admin_token, caplog):
    caplog.set_level(logging.DEBUG)
    r = await _mk(client, admin_token, "wel_a", email="Wel.A@Example.com", displayName="Ana <b>")
    assert r.status_code == 201
    j = r.json()
    assert j["email"] == "wel.a@example.com" and j["welcomeEmail"] == {"sent": True}
    assert TEMP_PW not in r.text.replace('"welcomeEmail"', "")  # never echoed back
    assert len(FakeSMTP.outbox) == 1
    m = FakeSMTP.outbox[0]
    text, html = _body(m)
    assert m["To"] == "wel.a@example.com" and "Nocturne" in m["From"]
    assert TEMP_PW in text and "wel_a" in text
    assert "/app/" in text and "/descargar" in text and config.PUBLIC_URL in text
    assert "Ana &lt;b&gt;" in html and "Ana <b>" not in html
    assert TEMP_PW not in caplog.text and "s3cret-smtp-value" not in caplog.text
    # not stored in plaintext
    from nocturne_api.db import connect
    with connect() as conn:
        row = dict(conn.execute("SELECT * FROM v1_accounts WHERE username='wel_a'").fetchone())
    assert TEMP_PW not in repr(row)


async def test_welcome_english_and_default_rules(client, admin_token):
    r = await _mk(client, admin_token, "wel_en", email="wel_en@example.com", language="en")
    assert FakeSMTP.outbox[-1]["Subject"] == "Welcome to Nocturne"
    n = len(FakeSMTP.outbox)
    r = await _mk(client, admin_token, "wel_noemail")
    assert "welcomeEmail" not in r.json() and len(FakeSMTP.outbox) == n
    r = await _mk(client, admin_token, "wel_forced", sendWelcomeEmail=True)
    assert r.json()["welcomeEmail"] == {"sent": False, "error": "no_email"}
    r = await _mk(client, admin_token, "wel_off", email="wel_off@example.com", sendWelcomeEmail=False)
    assert "welcomeEmail" not in r.json() and len(FakeSMTP.outbox) == n


async def test_welcome_failure_does_not_fail_creation(client, admin_token):
    FakeSMTP.fail = True
    r = await _mk(client, admin_token, "wel_fail", email="wel_fail@example.com")
    assert r.status_code == 201
    assert r.json()["welcomeEmail"]["sent"] is False and r.json()["welcomeEmail"]["error"]


async def test_email_validation_and_uniqueness(client, admin_token):
    assert (await _mk(client, admin_token, "em_bad", email="not-an-email")).status_code == 400
    assert (await _mk(client, admin_token, "em_ok", email="dup@example.com")).status_code == 201
    r = await _mk(client, admin_token, "em_dup", email="DUP@example.com")
    assert r.status_code == 409 and _code(r) == "email_taken"
    users = (await client.get("/admin/users", headers=H(admin_token))).json()["users"]
    assert any(u["email"] == "dup@example.com" for u in users)
    uid = next(u["id"] for u in users if u["username"] == "em_ok")
    r = await client.patch(f"/admin/users/{uid}", json={"email": ""}, headers=H(admin_token))
    assert r.json()["email"] is None
    r = await client.patch(f"/admin/users/{uid}", json={"email": "new@example.com"}, headers=H(admin_token))
    assert r.json()["email"] == "new@example.com"


async def test_admin_reset_password_sends_temp_password(client, admin_token, caplog):
    caplog.set_level(logging.DEBUG)
    uid = (await _mk(client, admin_token, "rs_a", email="rs_a@example.com")).json()["id"]
    FakeSMTP.outbox.clear()
    new = "Another-Temp-Pw-77"
    r = await client.patch(f"/admin/users/{uid}", json={"password": new, "sendEmail": True}, headers=H(admin_token))
    assert r.json()["passwordEmail"] == {"sent": True}
    assert new in _body(FakeSMTP.outbox[0])[0]
    assert new not in caplog.text
    r = await client.patch(f"/admin/users/{uid}", json={"password": new + "x"}, headers=H(admin_token))
    assert "passwordEmail" not in r.json()


async def test_me_email_requires_current_password(client, user_token):
    r = await client.patch("/me", json={"email": "me@example.com"}, headers=H(user_token))
    assert r.status_code == 401
    r = await client.patch("/me", json={"email": "me@example.com", "currentPassword": "wrong-wrong"}, headers=H(user_token))
    assert r.status_code == 401
    r = await client.patch("/me", json={"email": "bad", "currentPassword": "testuser12345!"}, headers=H(user_token))
    assert r.status_code == 400
    r = await client.patch("/me", json={"email": "Me@Example.com", "currentPassword": "testuser12345!", "language": "en"}, headers=H(user_token))
    assert r.status_code == 200 and r.json()["user"]["email"] == "me@example.com"
    assert (await client.get("/me", headers=H(user_token))).json()["email"] == "me@example.com"
    r = await client.patch("/me", json={"language": "xx"}, headers=H(user_token))
    assert r.status_code == 400
    r = await client.patch("/me", json={"email": None, "currentPassword": "testuser12345!"}, headers=H(user_token))
    assert r.json()["user"]["email"] is None


# ── forgot / reset ────────────────────────────────────────────────────────────

def _link_token(msg):
    text, _ = _body(msg)
    m = re.search(r"/reset-password\?token=([A-Za-z0-9_-]+)", text)
    assert m
    return m.group(1)


async def _acct(client, admin_token, name, email, pw=TEMP_PW):
    r = await _mk(client, admin_token, name, email=email, mustChangePassword=True, sendWelcomeEmail=False)
    assert r.status_code == 201
    FakeSMTP.outbox.clear()


async def test_forgot_generic_response_no_enumeration(client, admin_token):
    await _acct(client, admin_token, "fg_a", "fg_a@example.com")
    bodies = []
    for login in ("fg_a", "fg_a@example.com", "nobody-here", "nobody@example.com", "   "):
        r = await client.post("/auth/forgot-password", json={"login": login})
        assert r.status_code == 202
        bodies.append(r.json())
    assert all(b == bodies[0] for b in bodies)
    assert len(FakeSMTP.outbox) == 2  # username + e-mail lookups of the real account


async def test_reset_flow_end_to_end(client, admin_token, caplog):
    caplog.set_level(logging.DEBUG)
    await _acct(client, admin_token, "fg_b", "fg_b@example.com")
    login = (await client.post("/auth/login", json={"username": "fg_b", "password": TEMP_PW})).json()
    await client.post("/auth/forgot-password", json={"login": "fg_b"})
    assert len(FakeSMTP.outbox) == 1
    tok = _link_token(FakeSMTP.outbox[0])
    from nocturne_api.db import connect
    with connect() as conn:
        rows = [dict(r) for r in conn.execute("SELECT * FROM v1_password_resets")]
    assert all(tok not in repr(r) for r in rows)  # only the hash is stored

    # weak password keeps the token usable
    r = await client.post("/auth/reset-password", json={"token": tok, "newPassword": "password123"})
    assert r.status_code == 400 and _code(r) == "weak_password"
    r = await client.post("/auth/reset-password", json={"token": tok, "newPassword": TEMP_PW})
    assert _code(r) == "same_password"

    new = "Brand-New-pass-42"
    r = await client.post("/auth/reset-password", json={"token": tok, "newPassword": new})
    assert r.status_code == 200
    # single use
    r = await client.post("/auth/reset-password", json={"token": tok, "newPassword": new + "z"})
    assert r.status_code == 400 and _code(r) == "invalid_token"
    # old password dead, new one works, must_change cleared, old sessions revoked
    assert (await client.post("/auth/login", json={"username": "fg_b", "password": TEMP_PW})).status_code == 401
    j = (await client.post("/auth/login", json={"username": "fg_b", "password": new})).json()
    assert j["user"]["mustChangePassword"] is False
    assert (await client.get("/me", headers=H(login["accessToken"]))).status_code == 401
    # notice e-mail
    assert len(FakeSMTP.outbox) == 2 and "ha cambiado" in FakeSMTP.outbox[1]["Subject"]
    assert tok not in caplog.text and new not in caplog.text and TEMP_PW not in caplog.text


async def test_new_request_invalidates_previous_and_expiry(client, admin_token):
    await _acct(client, admin_token, "fg_c", "fg_c@example.com")
    await client.post("/auth/forgot-password", json={"login": "fg_c"})
    t1 = _link_token(FakeSMTP.outbox[-1])
    await client.post("/auth/forgot-password", json={"login": "fg_c"})
    t2 = _link_token(FakeSMTP.outbox[-1])
    assert t1 != t2
    r = await client.post("/auth/reset-password", json={"token": t1, "newPassword": "Brand-New-pass-42"})
    assert r.status_code == 400
    from nocturne_api.db import connect
    past = (datetime.now(timezone.utc) - timedelta(minutes=1)).isoformat()
    with connect() as conn:
        conn.execute("UPDATE v1_password_resets SET expires_at=? WHERE used_at IS NULL", (past,))
    r = await client.post("/auth/reset-password", json={"token": t2, "newPassword": "Brand-New-pass-42"})
    assert r.status_code == 400 and _code(r) == "invalid_token"
    assert (await client.post("/auth/reset-password", json={"token": "garbage", "newPassword": "Brand-New-pass-42"})).status_code == 400


async def test_forgot_rate_limits_and_quota_protection(client, admin_token):
    await _acct(client, admin_token, "fg_d", "fg_d@example.com")
    for _ in range(6):
        r = await client.post("/auth/forgot-password", json={"login": "fg_d"})
        assert r.status_code == 202
    assert len(FakeSMTP.outbox) == 3  # 3 / hour / account, the rest silently dropped
    from nocturne_api import ratelimit
    ratelimit._windows.clear()
    n = len(FakeSMTP.outbox)
    for i in range(14):
        assert (await client.post("/auth/forgot-password", json={"login": f"ghost{i}"})).status_code == 202
    await client.post("/auth/forgot-password", json={"login": "fg_d"})
    assert len(FakeSMTP.outbox) == n  # per-IP cap (10/h) reached


async def test_forgot_without_email_or_smtp_sends_nothing(client, admin_token, monkeypatch):
    r = await _mk(client, admin_token, "fg_e", sendWelcomeEmail=False)
    await client.post("/auth/forgot-password", json={"login": "fg_e"})
    assert FakeSMTP.outbox == []
    await _acct(client, admin_token, "fg_f", "fg_f@example.com")
    monkeypatch.setattr(config, "SMTP_PASSWORD", "")
    assert (await client.post("/auth/forgot-password", json={"login": "fg_f"})).status_code == 202
    assert FakeSMTP.outbox == []
    from nocturne_api.db import connect
    with connect() as conn:
        assert conn.execute("SELECT COUNT(*) FROM v1_password_resets WHERE user_id=(SELECT id FROM v1_accounts WHERE username='fg_f')").fetchone()[0] == 0
