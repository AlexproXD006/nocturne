"""
Public playlists: an unguessable link to a playlist its owner made public.

  PUT  /v1/playlists/{id}/share   {public: bool}   owner / admin
  GET  /v1/shared/{token}                          anyone with the link (no account)
  GET  /lista/{token}                              the page behind the link (server-rendered, no script)

A public playlist shows its name, description, covers and song titles. Audio still needs an account on
this server. Going back to private deletes the token, so old links stop working for good.
"""
from __future__ import annotations

import asyncio
import re
import secrets
from html import escape
from typing import Optional
from urllib.parse import urlencode, urlsplit

from fastapi import APIRouter, Depends, HTTPException, Request, Response
from fastapi.responses import HTMLResponse
from pydantic import BaseModel

from . import config, playlists as pl, uploads
from .auth import require_user
from .registration import require_trusted
from .db import connect
from .mapping import tracks_to_wire

import database as nova_db  # NOVA's database module (sys.path set by playlists.py)

router = APIRouter(tags=["playlists"])

_TOKEN_RE = re.compile(r"^[A-Za-z0-9_-]{16,64}$")
PAGE_TRACKS = 200


class ShareBody(BaseModel):
    public: bool


def set_public(playlist_id: str, public: bool, account_id: str) -> Optional[str]:
    """Publishes (keeping the token if it already was public) or unpublishes. Returns the token or None."""
    with connect() as conn:
        if not public:
            conn.execute("DELETE FROM v1_playlist_shares WHERE playlist_id=?", (playlist_id,))
            return None
        conn.execute(
            "INSERT OR IGNORE INTO v1_playlist_shares(playlist_id, token, created_by, created_at) VALUES (?,?,?,?)",
            (playlist_id, secrets.token_urlsafe(16), account_id, pl._now()),
        )
        return conn.execute("SELECT token FROM v1_playlist_shares WHERE playlist_id=?", (playlist_id,)).fetchone()[0]


def _resolve(token: str) -> Optional[str]:
    if not _TOKEN_RE.match(token or ""):
        return None
    with connect() as conn:
        row = conn.execute("SELECT playlist_id FROM v1_playlist_shares WHERE token=?", (token,)).fetchone()
    return row["playlist_id"] if row and nova_db.get_playlist(row["playlist_id"]) else None


def _owner_name(owner_id: Optional[str]) -> str:
    """Only the display name the person chose: a username may be an e-mail address."""
    if not owner_id:
        return ""
    with connect() as conn:
        row = conn.execute("SELECT display_name FROM v1_accounts WHERE id=?", (owner_id,)).fetchone()
    name = (row["display_name"] or "").strip() if row else ""
    return "" if "@" in name else name


def public_view(token: str) -> Optional[dict]:
    with uploads.as_anybody():      # the same for whoever opens it, its owner included
        return _public_view(token)


def _public_view(token: str) -> Optional[dict]:
    playlist_id = _resolve(token)
    if not playlist_id:
        return None
    row, meta = nova_db.get_playlist(playlist_id), pl.get_meta(playlist_id)
    tracks = [{"title": w["title"], "artists": [a["name"] for a in w["artists"]],
               "duration": w["duration"], "artwork": w["artwork"]}
              for w in tracks_to_wire(nova_db.get_playlist_tracks(playlist_id))]
    out = {"id": playlist_id, "name": row.get("name") or "", "ownerName": _owner_name(pl.owner_of(meta)),
           "artwork": pl._artwork(pl._summaries([playlist_id])[playlist_id]["covers"]),
           "trackCount": len(tracks), "tracks": tracks}
    if (meta or {}).get("description"):
        out["description"] = meta["description"]
    return out


@router.put("/playlists/{playlist_id}/share")
async def share_playlist(playlist_id: str, body: ShareBody, account: dict = Depends(require_trusted)):
    from .routes_playlists import _load, _summary
    _load(playlist_id, account, manage=True)
    await asyncio.to_thread(set_public, playlist_id, body.public, account["id"])
    return await asyncio.to_thread(_summary, playlist_id, account)


@router.get("/shared/{token}")
async def shared_playlist(token: str, response: Response):
    view = await asyncio.to_thread(public_view, token)
    if not view:
        raise HTTPException(404, detail={"message": "Playlist not found.", "code": "not_found"})
    response.headers["Cache-Control"] = "no-store"
    response.headers["X-Robots-Tag"] = "noindex"
    return view


# ── The page behind the link ─────────────────────────────────────────────────

_T = {
    "es": {"kind": "Lista", "by": "de {n}", "one": "1 canción", "many": "{n} canciones", "open": "Seguir en la web", "app": "Abrir en la app",
           "get": "Descargar la app", "note": "Para escucharla necesitas una cuenta en este servidor.",
           "more": "y {n} más", "desc": "{c} en Nocturne.", "gone": "Esta lista ya no está disponible",
           "gone2": "Puede que su dueño la haya vuelto privada o la haya borrado.", "home": "Ir a Nocturne", "h": "h", "m": "min"},
    "en": {"kind": "Playlist", "by": "by {n}", "one": "1 song", "many": "{n} songs", "open": "Continue on the web", "app": "Open in the app",
           "get": "Get the app", "note": "You need an account on this server to listen.",
           "more": "and {n} more", "desc": "{c} on Nocturne.", "gone": "This playlist is no longer available",
           "gone2": "Its owner may have made it private or deleted it.", "home": "Go to Nocturne", "h": "h", "m": "min"},
}

_CSS = """
@font-face{font-family:A;src:url(/l/fonts/archivo-var.woff2) format('woff2');font-weight:100 900;font-display:swap}
*{box-sizing:border-box;margin:0}html{background:#070a12;color:#f3f5fb;color-scheme:dark}
body{font:16px/1.45 A,system-ui,sans-serif;min-height:100svh;-webkit-font-smoothing:antialiased;overflow-x:hidden}
.bg{position:fixed;inset:-20%;z-index:-1;background:#101830 center/cover;filter:blur(90px) saturate(1.7);opacity:.62}
.bg+i{position:fixed;inset:0;z-index:-1;background:linear-gradient(#070a1240,#070a12d9 75%)}
main,header{width:min(100% - 40px,880px);margin-inline:auto}header{padding:22px 0}
header a{display:inline-flex;align-items:center;gap:10px;color:inherit;text-decoration:none;font-weight:700}
.hero{display:flex;gap:36px;align-items:flex-end;padding:26px 0 34px}
.cover{width:min(260px,62vw);aspect-ratio:1;border-radius:22px;object-fit:cover;flex:none;background:#1b2440;box-shadow:0 30px 70px -18px #000b,inset 0 0 0 1px #ffffff1f}
.k{font-size:14px;color:#ffffffb8}h1{font-size:clamp(34px,6.4vw,66px);line-height:1.02;letter-spacing:-.035em;font-weight:800;margin:6px 0 12px;overflow-wrap:anywhere;text-wrap:balance}
.d{color:#ffffffc7;max-width:52ch;overflow-wrap:anywhere}.meta{color:#ffffffb8;margin-top:10px}
.cta{display:flex;flex-wrap:wrap;gap:12px;margin-top:22px}.b{display:inline-flex;align-items:center;min-height:48px;padding:0 24px;border-radius:99px;font-weight:700;text-decoration:none;color:#0b1020;background:#f3f5fb;transition:transform .25s cubic-bezier(.34,1.45,.64,1)}
.b:hover{transform:scale(1.03)}.b:active{transform:scale(.97)}.b.g{color:#f3f5fb;background:#ffffff1c;box-shadow:inset 0 1px 0 #ffffff38,inset 0 0 0 1px #ffffff1a}.b:focus-visible{outline:3px solid #a9c5ff;outline-offset:3px}
.n{font-size:14px;color:#ffffff9e;margin-top:14px}
ol{list-style:none;padding:10px;margin-bottom:60px;border-radius:26px;background:#1e1d2499;box-shadow:inset 0 1px 0 #ffffff24,inset 0 0 0 1px #ffffff12}
li{display:grid;grid-template-columns:28px 46px 1fr auto;gap:14px;align-items:center;padding:8px 14px 8px 8px;border-radius:16px}
li>span:first-child{text-align:right;color:#ffffff8c;font-variant-numeric:tabular-nums}li img,li u{width:46px;height:46px;border-radius:9px;object-fit:cover;display:block;background:#ffffff14}
li b,li small{display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}li b{font-weight:600}li small{font-size:14px;color:#ffffffa8}li div{min-width:0}
time{color:#ffffff9e;font-variant-numeric:tabular-nums}.more{display:block;text-align:center;color:#ffffffa8;padding:14px}
.gone{min-height:70svh;display:grid;place-content:center;justify-items:center;text-align:center;gap:10px}.gone h1{font-size:clamp(28px,5vw,44px)}
@media(max-width:640px){.hero{flex-direction:column;align-items:center;text-align:center;gap:24px;padding-top:6px}.cta{justify-content:center}.d{margin-inline:auto}}
@media(prefers-reduced-motion:reduce){.b{transition:none}}
"""

_CSP = ("default-src 'none'; img-src 'self' {o}; style-src 'unsafe-inline'; font-src 'self'; "
        "base-uri 'none'; form-action 'none'; frame-ancestors 'none'")


def _lang(accept: str) -> str:
    first = (accept or "").split(",")[0].strip().lower()
    return "es" if not first or first.startswith(("es", "ca", "gl", "eu")) else "en"


def _clock(sec) -> str:
    s = int(sec or 0)
    return f"{s // 3600}:{s % 3600 // 60:02d}:{s % 60:02d}" if s >= 3600 else f"{s // 60}:{s % 60:02d}"


def _art(images: list[dict], want: int) -> str:
    best = sorted(images or [], key=lambda i: abs((i.get("width") or 0) - want))
    return best[0]["url"] if best else ""


def _shell(lang: str, title: str, head: str, body: str) -> str:
    return (f'<!doctype html><html lang="{lang}"><head><meta charset="utf-8">'
            f'<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover"><title>{escape(title)}</title>'
            f'<meta name="robots" content="noindex"><meta name="theme-color" content="#070a12">'
            f'<link rel="icon" type="image/svg+xml" href="/favicon.svg">{head}<style>{_CSS}</style></head><body>'
            f'<header><a href="/"><img src="/l/icon.svg" alt="" width="32" height="32">Nocturne</a></header>{body}</body></html>')


def _app_link(token: str) -> str:
    """What opens the installed app (app/src/shared/appLinks.ts). It says which server it is of: each person has theirs."""
    base = urlsplit(config.PUBLIC_URL)
    return "nocturne://open?" + urlencode({"lista": token, "server": f"{base.scheme}://{base.netloc}"})


def render_page(view: Optional[dict], token: str, lang: str) -> str:
    t = _T[lang]
    if not view:
        return _shell(lang, "Nocturne", "", f'<main class="gone"><h1>{t["gone"]}</h1><p class="d">{t["gone2"]}</p>'
                                            f'<p class="cta"><a class="b" href="/">{t["home"]}</a></p></main>')
    n = view["trackCount"]
    count = t["one"] if n == 1 else t["many"].format(n=n)
    mins = round(sum(x["duration"] or 0 for x in view["tracks"]) / 60)
    length = f'{mins // 60} {t["h"]} {mins % 60} {t["m"]}' if mins >= 60 else f'{mins} {t["m"]}'
    big, url = _art(view["artwork"], 640), f"{config.PUBLIC_URL}/lista/{token}"
    desc = view.get("description") or t["desc"].format(c=count)
    og = {"og:type": "music.playlist", "og:site_name": "Nocturne", "og:title": view["name"], "og:description": desc, "og:url": url}
    if big:
        og["og:image"] = big
    head = "".join(f'<meta property="{k}" content="{escape(v)}">' for k, v in og.items())
    head += f'<meta name="description" content="{escape(desc)}"><meta name="twitter:card" content="summary">'
    kind = t["kind"] + (" " + t["by"].format(n=view["ownerName"]) if view["ownerName"] else "")
    rows = []
    for i, x in enumerate(view["tracks"][:PAGE_TRACKS], 1):
        a = _art(x["artwork"], 300)
        img = f'<img src="{escape(a)}" alt="" width="46" height="46" loading="lazy">' if a else "<u></u>"
        rows.append(f'<li><span>{i}</span>{img}<div><b>{escape(x["title"])}</b><small>{escape(", ".join(x["artists"]))}</small></div>'
                    f'<time>{_clock(x["duration"])}</time></li>')
    rest = n - PAGE_TRACKS
    more = f'<span class="more">{t["more"].format(n=rest)}</span>' if rest > 0 else ""
    # The URL goes inside a CSS string: only a signed URL of ours, percent-safe characters.
    bg = f' style="background-image:url(&quot;{escape(big)}&quot;)"' if big and re.fullmatch(r"[\w\-.:/?&=%~+]+", big) else ""
    cover = f'<img class="cover" src="{escape(big)}" alt="" width="260" height="260">' if big else '<div class="cover"></div>'
    return _shell(lang, f'{view["name"]} · Nocturne', head,
                  f'<div class="bg"{bg}></div><i></i><main><section class="hero">{cover}<div><p class="k">{escape(kind)}</p>'
                  f'<h1>{escape(view["name"])}</h1>' + (f'<p class="d">{escape(view["description"])}</p>' if view.get("description") else "") +
                  f'<p class="meta">{count} · {length}</p><p class="cta"><a class="b" href="/app/?lista={token}">{t["open"]}</a>'
                  f'<a class="b g" href="{escape(_app_link(token))}">{t["app"]}</a>'
                  f'<a class="b g" href="/descargar">{t["get"]}</a></p><p class="n">{t["note"]}</p></div></section>'
                  + (f"<ol>{''.join(rows)}{more}</ol>" if rows else "") + "</main>")


def mount_shared(app) -> None:
    """The /lista/{token} page on the root app (before the SPA's catch-all mount)."""
    from .web import _add_security, _legacy_guard

    @app.api_route("/lista/{token}", methods=["GET", "HEAD"], dependencies=[Depends(_legacy_guard)], include_in_schema=False)
    async def _page(token: str, request: Request):
        view = await asyncio.to_thread(public_view, token)
        html = render_page(view, token, _lang(request.headers.get("accept-language", "")))
        resp = HTMLResponse(html, status_code=200 if view else 404)
        resp.headers["Cache-Control"] = "no-store"
        resp.headers["X-Robots-Tag"] = "noindex"
        resp.headers["Vary"] = "Accept-Language"
        resp.headers["Content-Security-Policy"] = _CSP.format(o=config.PUBLIC_URL)
        return _add_security(resp)
