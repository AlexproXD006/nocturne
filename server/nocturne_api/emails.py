"""
E-mail templates (plain string templates, no Jinja). Every user-supplied value
is escaped with html.escape in the HTML part. Each builder returns
(subject, text, html). Spanish is the default; English when lang == "en".

Look: Midnight Glass (dark navy, ice-blue accent #8fb4ff). E-mail clients need
inline styles and table layout, so this stays deliberately plain.
"""
from __future__ import annotations

from html import escape

from . import config

BG = "#070a12"
CARD = "#0f1729"
LINE = "#25304a"
INK = "#eef2fa"
MUTE = "#a9b4c9"
ACCENT = "#8fb4ff"
ON_ACCENT = "#06101f"

RESET_TTL_MINUTES = 30


def norm_lang(lang: str | None) -> str:
    return "en" if (lang or "").strip().lower().startswith("en") else "es"


def _links() -> dict:
    base = config.PUBLIC_URL
    return {"web": base, "app": base + "/app/", "download": base + "/descargar"}


def _p(text: str) -> str:
    return f'<p style="margin:0 0 14px;color:{MUTE};font-size:15px;line-height:1.6">{escape(text)}</p>'


def _button(label: str, url: str) -> str:
    return (
        f'<p style="margin:22px 0"><a href="{escape(url, quote=True)}" style="display:inline-block;'
        f"background:{ACCENT};color:{ON_ACCENT};text-decoration:none;font-weight:700;font-size:15px;"
        f'padding:13px 26px;border-radius:999px">{escape(label)}</a></p>'
    )


def _code(label: str, value: str) -> str:
    return (
        f'<tr><td style="padding:6px 0;color:{MUTE};font-size:13px;width:130px">{escape(label)}</td>'
        f'<td style="padding:6px 0;color:{INK};font-size:15px;font-family:ui-monospace,Consolas,monospace">'
        f"{escape(value)}</td></tr>"
    )


def _wrap(title: str, body_html: str, footer: str) -> str:
    return (
        '<!doctype html><html><head><meta charset="utf-8">'
        '<meta name="viewport" content="width=device-width,initial-scale=1">'
        f'<meta name="color-scheme" content="dark"><title>{escape(title)}</title></head>'
        f'<body style="margin:0;padding:0;background:{BG}">'
        f'<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:{BG};padding:28px 12px">'
        '<tr><td align="center">'
        f'<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px">'
        f'<tr><td style="padding:0 6px 14px;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;'
        f'font-size:20px;font-weight:700;color:{ACCENT};letter-spacing:-.01em">Nocturne</td></tr>'
        f'<tr><td style="background:{CARD};border:1px solid {LINE};border-radius:20px;padding:28px 26px;'
        f'font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif">'
        f'<h1 style="margin:0 0 16px;font-size:22px;line-height:1.25;color:{INK}">{escape(title)}</h1>'
        f"{body_html}</td></tr>"
        f'<tr><td style="padding:14px 8px;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;'
        f'font-size:12px;line-height:1.5;color:#74809a">{escape(footer)}</td></tr>'
        "</table></td></tr></table></body></html>"
    )


def welcome_email(lang: str | None, display_name: str, username: str, temp_password: str) -> tuple[str, str, str]:
    """Welcome + temporary password (the only place the password ever appears)."""
    L = _links()
    name = (display_name or username).strip() or username
    if norm_lang(lang) == "en":
        subject = "Welcome to Nocturne"
        title = f"Welcome, {name}"
        intro = "An account has been created for you on Nocturne, your music from your own server."
        lbl_user, lbl_pw = "Username", "Temporary password"
        warn = "You will be asked to change this password the first time you sign in. Do not share it."
        use = "Open Nocturne:"
        l_web, l_app, l_dl = "Website", "Web player", "Download the apps"
        foot = "You received this because an administrator created a Nocturne account for this address."
        btn = "Open the web player"
    else:
        subject = "Te damos la bienvenida a Nocturne"
        title = f"Te damos la bienvenida, {name}"
        intro = "Se ha creado una cuenta para ti en Nocturne, tu música desde tu propio servidor."
        lbl_user, lbl_pw = "Usuario", "Contraseña temporal"
        warn = "Al iniciar sesión por primera vez tendrás que cambiar esta contraseña. No la compartas."
        use = "Abre Nocturne:"
        l_web, l_app, l_dl = "Web", "Reproductor web", "Descargar las apps"
        foot = "Recibes este correo porque un administrador ha creado una cuenta de Nocturne para esta dirección."
        btn = "Abrir el reproductor web"

    text = (
        f"{title}\n\n{intro}\n\n{lbl_user}: {username}\n{lbl_pw}: {temp_password}\n\n{warn}\n\n{use}\n"
        f"- {l_web}: {L['web']}\n- {l_app}: {L['app']}\n- {l_dl}: {L['download']}\n\n-- Nocturne\n{foot}\n"
    )
    body = (
        _p(intro)
        + f'<table role="presentation" cellpadding="0" cellspacing="0" style="margin:6px 0 16px;width:100%;'
        f'border-top:1px solid {LINE};border-bottom:1px solid {LINE}">{_code(lbl_user, username)}{_code(lbl_pw, temp_password)}</table>'
        + _p(warn)
        + _button(btn, L["app"])
        + f'<p style="margin:0;color:{MUTE};font-size:13px;line-height:1.7">'
        f'<a href="{escape(L["web"], quote=True)}" style="color:{ACCENT}">{escape(l_web)}</a> &middot; '
        f'<a href="{escape(L["app"], quote=True)}" style="color:{ACCENT}">{escape(l_app)}</a> &middot; '
        f'<a href="{escape(L["download"], quote=True)}" style="color:{ACCENT}">{escape(l_dl)}</a></p>'
    )
    return subject, text, _wrap(title, body, foot)


def temp_password_email(lang: str | None, display_name: str, username: str, temp_password: str) -> tuple[str, str, str]:
    """New temporary password after an administrator reset."""
    L = _links()
    name = (display_name or username).strip() or username
    if norm_lang(lang) == "en":
        subject = "Your new temporary Nocturne password"
        title = f"New temporary password, {name}"
        intro = "An administrator has reset your Nocturne password."
        lbl_user, lbl_pw = "Username", "Temporary password"
        warn = "You will be asked to change it the next time you sign in. If you did not expect this, contact your administrator."
        foot = "You received this because an administrator reset the password of your Nocturne account."
        btn = "Open the web player"
    else:
        subject = "Tu nueva contraseña temporal de Nocturne"
        title = f"Nueva contraseña temporal, {name}"
        intro = "Un administrador ha restablecido tu contraseña de Nocturne."
        lbl_user, lbl_pw = "Usuario", "Contraseña temporal"
        warn = "Tendrás que cambiarla la próxima vez que inicies sesión. Si no lo esperabas, avisa a tu administrador."
        foot = "Recibes este correo porque un administrador ha restablecido la contraseña de tu cuenta de Nocturne."
        btn = "Abrir el reproductor web"
    text = f"{title}\n\n{intro}\n\n{lbl_user}: {username}\n{lbl_pw}: {temp_password}\n\n{warn}\n\n{L['app']}\n\n-- Nocturne\n{foot}\n"
    body = (
        _p(intro)
        + f'<table role="presentation" cellpadding="0" cellspacing="0" style="margin:6px 0 16px;width:100%;'
        f'border-top:1px solid {LINE};border-bottom:1px solid {LINE}">{_code(lbl_user, username)}{_code(lbl_pw, temp_password)}</table>'
        + _p(warn)
        + _button(btn, L["app"])
    )
    return subject, text, _wrap(title, body, foot)


def reset_link_email(lang: str | None, display_name: str, link: str) -> tuple[str, str, str]:
    """Password-reset link (single use, RESET_TTL_MINUTES)."""
    if norm_lang(lang) == "en":
        subject = "Reset your Nocturne password"
        title = "Reset your password"
        intro = f"We received a request to reset the password of your Nocturne account. The link works once and expires in {RESET_TTL_MINUTES} minutes."
        btn = "Choose a new password"
        alt = "If the button does not work, copy this address into your browser:"
        warn = "If you did not request this, ignore this e-mail: your password will not change."
        foot = "You received this because a password reset was requested for your Nocturne account."
    else:
        subject = "Restablece tu contraseña de Nocturne"
        title = "Restablece tu contraseña"
        intro = f"Hemos recibido una solicitud para restablecer la contraseña de tu cuenta de Nocturne. El enlace funciona una sola vez y caduca en {RESET_TTL_MINUTES} minutos."
        btn = "Elegir una contraseña nueva"
        alt = "Si el botón no funciona, copia esta dirección en tu navegador:"
        warn = "Si no lo has solicitado tú, ignora este correo: tu contraseña no cambiará."
        foot = "Recibes este correo porque se ha solicitado restablecer la contraseña de tu cuenta de Nocturne."
    text = f"{title}\n\n{intro}\n\n{link}\n\n{warn}\n\n-- Nocturne\n{foot}\n"
    body = (
        _p(intro)
        + _button(btn, link)
        + f'<p style="margin:0 0 14px;color:{MUTE};font-size:12px;line-height:1.5;word-break:break-all">{escape(alt)}<br>'
        f'<a href="{escape(link, quote=True)}" style="color:{ACCENT}">{escape(link)}</a></p>'
        + _p(warn)
    )
    return subject, text, _wrap(title, body, foot)


def password_changed_email(lang: str | None, display_name: str) -> tuple[str, str, str]:
    """Notice after a successful password reset."""
    L = _links()
    if norm_lang(lang) == "en":
        subject = "Your Nocturne password was changed"
        title = "Password changed"
        intro = "The password of your Nocturne account has just been changed and all your sessions were signed out."
        warn = "If it was not you, reset it again right away and tell your administrator."
        btn = "Sign in"
        foot = "Security notice from Nocturne."
    else:
        subject = "Tu contraseña de Nocturne ha cambiado"
        title = "Contraseña cambiada"
        intro = "La contraseña de tu cuenta de Nocturne se acaba de cambiar y se han cerrado todas tus sesiones."
        warn = "Si no has sido tú, restablécela de nuevo cuanto antes y avisa a tu administrador."
        btn = "Iniciar sesión"
        foot = "Aviso de seguridad de Nocturne."
    text = f"{title}\n\n{intro}\n\n{warn}\n\n{L['app']}\n\n-- Nocturne\n{foot}\n"
    body = _p(intro) + _p(warn) + _button(btn, L["app"])
    return subject, text, _wrap(title, body, foot)


def signup_request_email(username: str) -> tuple[str, str, str]:
    """To the admin: someone asked for an account."""
    link = config.PUBLIC_URL + "/app/"
    subject, title = "Nocturne: alguien ha pedido una cuenta", "Solicitud de cuenta"
    intro = f"«{username}» ha pedido una cuenta. Puede haber más solicitudes: este aviso llega como mucho una vez por hora."
    how = "Apruébala o bórrala en Administración → Usuarios."
    body = _p(intro) + _p(how) + _button("Abrir Nocturne", link)
    return subject, f"{title}\n\n{intro}\n{how}\n\n{link}\n", _wrap(title, body, "Recibes este correo porque administras este servidor de Nocturne.")


def mailbox_email() -> tuple[str, str, str]:
    """To the admin: there is something new in the mailbox. What it says stays in the app."""
    link = config.PUBLIC_URL + "/app/"
    subject, title = "Nocturne: hay algo nuevo en el buzón", "Buzón de Nocturne"
    intro = "Ha llegado una sugerencia o un informe de error. Puede haber más: este aviso llega como mucho una vez por hora."
    how = "Lo tienes en Administración → Buzón."
    return subject, f"{title}\n\n{intro}\n{how}\n\n{link}\n", _wrap(title, _p(intro) + _p(how) + _button("Abrir Nocturne", link), "Recibes este correo porque administras este servidor de Nocturne.")


def approved_email(lang: str | None, display_name: str) -> tuple[str, str, str]:
    """The admin let a sign-up in."""
    L = _links()
    if norm_lang(lang) == "en":
        subject, title = "Your Nocturne account is ready", f"You're in, {display_name}"
        intro, btn = "The administrator has approved your account. Sign in with the username and password you chose.", "Open Nocturne"
        foot = "You received this because an account was requested with this address."
    else:
        subject, title = "Tu cuenta de Nocturne está lista", f"Ya puedes entrar, {display_name}"
        intro, btn = "El administrador ha aprobado tu cuenta. Entra con el usuario y la contraseña que elegiste.", "Abrir Nocturne"
        foot = "Recibes este correo porque se pidió una cuenta con esta dirección."
    return subject, f"{title}\n\n{intro}\n\n{L['app']}\n\n-- Nocturne\n{foot}\n", _wrap(title, _p(intro) + _button(btn, L["app"]), foot)


REPORT_REASON_ES = {"wrong_song": "Letra de otra canción", "out_of_sync": "Desincronizada",
                    "incomplete": "Incompleta", "other": "Otro motivo"}


def lyrics_reports_email(items: list[dict]) -> tuple[str, str, str]:
    """Admin notice about new "wrong lyrics" reports (one report or a digest).
    Each item: title, artist, user, reason, comment, when (already formatted, Europe/Madrid)."""
    L = _links()
    n = len(items)
    if n == 1:
        subject = f"Nocturne: letra reportada - {items[0]['title']}"
        title = "Nueva letra reportada"
        intro = "Un usuario ha marcado una letra como incorrecta."
    else:
        subject = f"Nocturne: {n} letras reportadas"
        title = f"{n} letras reportadas"
        intro = f"Se han recibido {n} reportes de letras incorrectas."
    foot = "Aviso automático de Nocturne. Gestiona los reportes en la pestaña de administración (Letras)."
    text_parts, html_parts = [title, "", intro, ""], [_p(intro)]
    for it in items:
        reason = REPORT_REASON_ES.get(it["reason"], it["reason"])
        comment = (it.get("comment") or "").strip()
        text_parts += [f"- {it['title']} - {it['artist']}", f"  Usuario: {it['user']}",
                       f"  Motivo: {reason}" + (f" ({comment})" if comment else ""),
                       f"  Fecha: {it['when']} (Europe/Madrid)", ""]
        rows = (_code("Canción", f"{it['title']} - {it['artist']}") + _code("Usuario", it["user"])
                + _code("Motivo", reason) + (_code("Comentario", comment) if comment else "")
                + _code("Fecha", f"{it['when']} (Madrid)"))
        html_parts.append(f'<table role="presentation" width="100%" cellpadding="0" cellspacing="0" '
                          f'style="margin:0 0 14px;border-top:1px solid {LINE}">{rows}</table>')
    text_parts += [L["app"], "", "-- Nocturne", foot]
    html_parts.append(_button("Abrir Nocturne", L["app"]))
    return subject, "\n".join(text_parts) + "\n", _wrap(title, "".join(html_parts), foot)
