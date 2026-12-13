"""
Small outgoing e-mail helper (SMTP with STARTTLS, e.g. Brevo's smtp-relay).

- Sends plain text + optional HTML (multipart/alternative).
- Timeout on every network step; never raises into request handlers unless asked.
- Logs failures WITHOUT the password (the SMTP password is never formatted into
  a message or exception text we produce).
- Daily cap (NOCTURNE_SMTP_DAILY_LIMIT) stored in nocturne.db, because the
  provider quota may be shared with other apps.

CLI (run as the service user, with the service environment):
    python -m nocturne_api.mailer check            # connect + STARTTLS + login, sends nothing
    python -m nocturne_api.mailer send <to> [subject]   # sends ONE test e-mail
"""
from __future__ import annotations

import asyncio
import logging
import smtplib
import ssl
import sys
from datetime import datetime, timezone
from email.message import EmailMessage
from email.utils import formataddr, make_msgid

from . import config

log = logging.getLogger("nocturne.mailer")


class MailError(Exception):
    """Sending failed; `code` is a short machine-readable reason."""

    def __init__(self, code: str, message: str):
        super().__init__(message)
        self.code = code


def is_configured() -> bool:
    return bool(config.SMTP_HOST and config.SMTP_USER and config.SMTP_PASSWORD and config.SMTP_FROM)


def _mask(addr: str) -> str:
    """j***@example.com: recipients are personal data, keep them out of the logs."""
    local, _, domain = (addr or "").partition("@")
    return f"{local[:1]}***@{domain}" if domain else "***"


def _scrub(text: str) -> str:
    """Remove the password from any text we might log (defence in depth)."""
    pw = config.SMTP_PASSWORD
    return text.replace(pw, "***") if pw else text


def _explain(exc: Exception) -> MailError:
    if isinstance(exc, smtplib.SMTPAuthenticationError):
        detail = exc.smtp_error.decode(errors="replace") if isinstance(exc.smtp_error, bytes) else str(exc.smtp_error)
        if exc.smtp_code == 525 or "Unauthorized IP" in detail:
            return MailError("unauthorized_ip", f"SMTP {exc.smtp_code}: unauthorized IP address (authorize this server's IP in Brevo)")
        return MailError("auth_failed", f"SMTP {exc.smtp_code}: authentication failed (check the SMTP login, not the account e-mail)")
    if isinstance(exc, smtplib.SMTPResponseException):
        detail = exc.smtp_error.decode(errors="replace") if isinstance(exc.smtp_error, bytes) else str(exc.smtp_error)
        if exc.smtp_code == 525 or "Unauthorized IP" in detail:
            return MailError("unauthorized_ip", f"SMTP {exc.smtp_code}: unauthorized IP address (authorize this server's IP in Brevo)")
        return MailError("smtp_error", _scrub(f"SMTP {exc.smtp_code}: {detail}"))
    if isinstance(exc, (TimeoutError, OSError)) and not isinstance(exc, smtplib.SMTPException):
        return MailError("connect_failed", _scrub(f"cannot reach {config.SMTP_HOST}:{config.SMTP_PORT}: {exc.__class__.__name__}: {exc}"))
    return MailError("smtp_error", _scrub(f"{exc.__class__.__name__}: {exc}"))


def _open() -> smtplib.SMTP:
    """Connect, STARTTLS (verified certificate) and log in."""
    smtp = smtplib.SMTP(config.SMTP_HOST, config.SMTP_PORT, timeout=config.SMTP_TIMEOUT)
    try:
        smtp.ehlo()
        if config.SMTP_STARTTLS:
            smtp.starttls(context=ssl.create_default_context())
            smtp.ehlo()
        smtp.login(config.SMTP_USER, config.SMTP_PASSWORD)
        return smtp
    except Exception:
        try:
            smtp.close()
        except Exception:
            pass
        raise


def check_connection() -> dict:
    """Connect + STARTTLS + login, then quit. Sends nothing."""
    if not is_configured():
        raise MailError("not_configured", "SMTP is not configured (SMTP_HOST/USER/PASSWORD/FROM)")
    try:
        smtp = _open()
        tls = getattr(smtp.sock, "version", lambda: None)() if smtp.sock else None
        smtp.quit()
        return {"ok": True, "host": config.SMTP_HOST, "port": config.SMTP_PORT, "starttls": config.SMTP_STARTTLS, "tls": tls}
    except MailError:
        raise
    except Exception as exc:  # noqa: BLE001
        err = _explain(exc)
        log.warning("SMTP check failed: %s", err)
        raise err from None


# ── daily cap ─────────────────────────────────────────────────────────────────

def _today() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%d")


def _reserve_quota() -> None:
    from .db import connect

    conn = connect()
    try:
        conn.execute("CREATE TABLE IF NOT EXISTS v1_mail_quota (day TEXT PRIMARY KEY, sent INTEGER NOT NULL DEFAULT 0)")
        row = conn.execute("SELECT sent FROM v1_mail_quota WHERE day=?", (_today(),)).fetchone()
        sent = int(row[0]) if row else 0
        if sent >= config.SMTP_DAILY_LIMIT:
            raise MailError("daily_limit", f"daily e-mail limit reached ({config.SMTP_DAILY_LIMIT})")
        conn.execute(
            "INSERT INTO v1_mail_quota(day, sent) VALUES(?, 1) ON CONFLICT(day) DO UPDATE SET sent = sent + 1",
            (_today(),),
        )
        conn.commit()
    finally:
        conn.close()


def sent_today() -> int:
    from .db import connect

    conn = connect()
    try:
        conn.execute("CREATE TABLE IF NOT EXISTS v1_mail_quota (day TEXT PRIMARY KEY, sent INTEGER NOT NULL DEFAULT 0)")
        row = conn.execute("SELECT sent FROM v1_mail_quota WHERE day=?", (_today(),)).fetchone()
        return int(row[0]) if row else 0
    finally:
        conn.close()


# ── sending ───────────────────────────────────────────────────────────────────

def build_message(to: str, subject: str, text: str, html: str | None = None, reply_to: str | None = None) -> EmailMessage:
    if not to or "@" not in to or any(c in to for c in "\r\n"):
        raise MailError("bad_recipient", "invalid recipient address")
    if any(c in subject for c in "\r\n"):
        raise MailError("bad_subject", "invalid subject")
    msg = EmailMessage()
    msg["From"] = formataddr((config.SMTP_FROM_NAME, config.SMTP_FROM)) if config.SMTP_FROM_NAME else config.SMTP_FROM
    msg["To"] = to
    msg["Subject"] = subject
    msg["Message-ID"] = make_msgid(domain=config.SMTP_FROM.split("@")[-1] if "@" in config.SMTP_FROM else None)
    if reply_to:
        msg["Reply-To"] = reply_to
    msg.set_content(text)
    if html:
        msg.add_alternative(html, subtype="html")
    return msg


def send_mail(to: str, subject: str, text: str, html: str | None = None, reply_to: str | None = None) -> None:
    """Send one e-mail synchronously. Raises MailError on failure (already logged)."""
    if not is_configured():
        raise MailError("not_configured", "SMTP is not configured")
    msg = build_message(to, subject, text, html, reply_to)
    _reserve_quota()
    try:
        smtp = _open()
        try:
            smtp.send_message(msg)
        finally:
            try:
                smtp.quit()
            except Exception:
                pass
        log.info("E-mail sent to %s (subject %r)", _mask(to), subject)
    except MailError:
        raise
    except Exception as exc:  # noqa: BLE001
        err = _explain(exc)
        log.error("E-mail to %s failed: %s", _mask(to), err)
        raise err from None


async def send_mail_async(to: str, subject: str, text: str, html: str | None = None, reply_to: str | None = None) -> None:
    """Async wrapper for request handlers (runs the blocking SMTP work in a thread)."""
    await asyncio.to_thread(send_mail, to, subject, text, html, reply_to)


# ── CLI ───────────────────────────────────────────────────────────────────────

def _main(argv: list[str]) -> int:
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
    if len(argv) >= 1 and argv[0] == "check":
        try:
            r = check_connection()
        except MailError as e:
            print(f"FAIL [{e.code}] {e}")
            return 1
        print(f"OK: connected to {r['host']}:{r['port']}, STARTTLS={'on' if r['starttls'] else 'off'} ({r['tls']}), login accepted. Nothing was sent.")
        return 0
    if len(argv) >= 2 and argv[0] == "send":
        to = argv[1]
        subject = argv[2] if len(argv) > 2 else "Nocturne: correo de prueba"
        text = "Este es un correo de prueba de tu servidor Nocturne.\n\nSi lo recibes, el envío por SMTP funciona."
        html = (
            "<div style=\"font-family:system-ui,sans-serif;background:#070a12;color:#e6ecf8;padding:24px;border-radius:16px\">"
            "<h2 style=\"margin:0 0 8px;color:#8fb4ff\">Nocturne</h2>"
            "<p>Este es un correo de prueba de tu servidor Nocturne.</p>"
            "<p>Si lo recibes, el envío por SMTP funciona.</p></div>"
        )
        try:
            send_mail(to, subject, text, html)
        except MailError as e:
            print(f"FAIL [{e.code}] {e}")
            return 1
        print(f"OK: one e-mail sent to {to}. Sent today: {sent_today()}/{config.SMTP_DAILY_LIMIT}")
        return 0
    print(__doc__)
    return 2


if __name__ == "__main__":
    sys.exit(_main(sys.argv[1:]))
