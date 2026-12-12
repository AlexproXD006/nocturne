import smtplib

import pytest

from nocturne_api import config, mailer


@pytest.fixture
def smtp_env(monkeypatch):
    monkeypatch.setattr(config, "SMTP_HOST", "smtp.example.test")
    monkeypatch.setattr(config, "SMTP_PORT", 587)
    monkeypatch.setattr(config, "SMTP_USER", "login@example.test")
    monkeypatch.setattr(config, "SMTP_PASSWORD", "s3cret-key-value")
    monkeypatch.setattr(config, "SMTP_FROM", "no-reply@example.test")
    monkeypatch.setattr(config, "SMTP_FROM_NAME", "Nocturne")
    monkeypatch.setattr(config, "SMTP_STARTTLS", True)
    monkeypatch.setattr(config, "SMTP_DAILY_LIMIT", 2)
    from nocturne_api.db import connect

    conn = connect()
    conn.execute("CREATE TABLE IF NOT EXISTS v1_mail_quota (day TEXT PRIMARY KEY, sent INTEGER NOT NULL DEFAULT 0)")
    conn.execute("DELETE FROM v1_mail_quota")
    conn.commit()
    conn.close()


class FakeSMTP:
    instances = []
    fail_login = None

    def __init__(self, host, port, timeout=None):
        self.host, self.port, self.timeout = host, port, timeout
        self.calls, self.sent, self.sock = [], [], None
        FakeSMTP.instances.append(self)

    def ehlo(self):
        self.calls.append("ehlo")

    def starttls(self, context=None):
        self.calls.append("starttls")

    def login(self, user, pw):
        self.calls.append(("login", user))
        if FakeSMTP.fail_login:
            raise FakeSMTP.fail_login

    def send_message(self, msg):
        self.sent.append(msg)

    def quit(self):
        self.calls.append("quit")

    def close(self):
        self.calls.append("close")


@pytest.fixture(autouse=True)
def fake_smtp(monkeypatch):
    FakeSMTP.instances.clear()
    FakeSMTP.fail_login = None
    monkeypatch.setattr(smtplib, "SMTP", FakeSMTP)
    yield FakeSMTP


def test_not_configured_is_reported(monkeypatch):
    monkeypatch.setattr(config, "SMTP_USER", "")
    assert not mailer.is_configured()
    with pytest.raises(mailer.MailError) as e:
        mailer.check_connection()
    assert e.value.code == "not_configured"


def test_check_connection_starttls_and_login_sends_nothing(smtp_env):
    r = mailer.check_connection()
    s = FakeSMTP.instances[-1]
    assert r["ok"] and s.timeout == config.SMTP_TIMEOUT
    assert s.calls[:3] == ["ehlo", "starttls", "ehlo"] and ("login", "login@example.test") in s.calls
    assert s.sent == []


def test_send_text_and_html(smtp_env):
    mailer.send_mail("user@example.test", "Hola", "texto", "<p>html</p>")
    msg = FakeSMTP.instances[-1].sent[0]
    assert msg["To"] == "user@example.test" and "Nocturne" in msg["From"]
    assert msg.get_content_type() == "multipart/alternative"
    assert mailer.sent_today() == 1


def test_daily_limit(smtp_env):
    mailer.send_mail("a@example.test", "1", "x")
    mailer.send_mail("b@example.test", "2", "x")
    with pytest.raises(mailer.MailError) as e:
        mailer.send_mail("c@example.test", "3", "x")
    assert e.value.code == "daily_limit"


def test_unauthorized_ip_and_auth_errors_never_leak_password(smtp_env, caplog):
    FakeSMTP.fail_login = smtplib.SMTPAuthenticationError(525, b"5.7.1 Unauthorized IP address")
    with pytest.raises(mailer.MailError) as e:
        mailer.check_connection()
    assert e.value.code == "unauthorized_ip"
    FakeSMTP.fail_login = smtplib.SMTPAuthenticationError(535, b"5.7.8 Authentication failed s3cret-key-value")
    with pytest.raises(mailer.MailError) as e:
        mailer.check_connection()
    assert e.value.code == "auth_failed"
    assert "s3cret-key-value" not in str(e.value) and "s3cret-key-value" not in caplog.text


def test_rejects_header_injection(smtp_env):
    with pytest.raises(mailer.MailError):
        mailer.send_mail("x@example.test\r\nBcc: evil@example.test", "s", "t")
    with pytest.raises(mailer.MailError):
        mailer.send_mail("x@example.test", "s\r\nBcc: y", "t")
