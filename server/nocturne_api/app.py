"""
Nocturne /v1 sub-application.
Mounted as:  main_app.mount("/v1", v1_app)

Also exports:  setup_nocturne(main_app)  which does everything needed:
  1. Runs the additive DB migration.
  2. Creates an admin account if no accounts exist.
  3. Mounts the /v1 sub-app on main_app.
  4. Mounts the SPA at / on main_app.
"""
from __future__ import annotations

import logging
import os
import sys
from typing import Any

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse
from starlette.datastructures import MutableHeaders
from starlette.exceptions import HTTPException as StarletteHTTPException

from . import config, lifecycle, uploads
from .db import migrate
from .routes_auth import router as auth_router
from .routes_home import router as home_router
from .routes_library import router as library_router
from .routes_ownership import router as ownership_router
from .media import router as media_router
from .routes_lyrics import router as lyrics_router
from .routes_lyrics_plus import router as lyrics_plus_router
from .admin.routes import router as admin_router
from .routes_connect import router as connect_router
from .routes_updates import router as updates_router
from .routes_uploads import router as uploads_router
from .routes_playlists import router as playlists_router
from .routes_spotify import router as spotify_router
from .routes_stats import router as stats_router
from .routes_radio import router as radio_router
from .routes_mixes import router as mixes_router
from .routes_eq import router as eq_router
from .routes_listenbrainz import router as listenbrainz_router
from .diagnostics import note_failure, router as diagnostics_router
from .routes_offline import router as offline_router
from .share_link import router as share_router
from .clips import router as clips_router
from .pulse import router as pulse_router
from .registration import router as registration_router
from .avatars import router as avatars_router
from .shared_playlists import mount_shared, router as shared_playlists_router
from .routes_stems import router as stems_router
from .routes_download import router as download_router
from .routes_snippets import router as snippets_router
from .routes_social import router as social_router
from .chat import router as chat_router
from .push import router as push_router
from .routes_together import router as together_router
from .routes_youtube import router as youtube_router
from .app_passwords import router as app_passwords_router
from . import subsonic

logger = logging.getLogger("nocturne")

# ---------------------------------------------------------------------------
# Sub-application
# ---------------------------------------------------------------------------

v1_app = FastAPI(
    title="Nocturne API",
    version="1.0.0",
    openapi_url=None,
    docs_url=None,
    redoc_url=None,
)

# CORS — allow Nocturne desktop/Android/web origins
v1_app.add_middleware(
    CORSMiddleware,
    allow_origins=config.CORS_ORIGINS,
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["Authorization", "Content-Type", "X-Requested-With", "Range"],
    expose_headers=["Retry-After", "WWW-Authenticate", "Content-Range", "Accept-Ranges", "Content-Length"],
)


# ---------------------------------------------------------------------------
# Standard response headers middleware
# ---------------------------------------------------------------------------

class _StandardHeaders:
    """Pure ASGI: unlike BaseHTTPMiddleware it leaves audio and event streams alone."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        async def send_with_headers(message):
            if message["type"] == "http.response.start":
                headers = MutableHeaders(scope=message)
                headers["X-Content-Type-Options"] = "nosniff"
                headers["Referrer-Policy"] = "no-referrer"
                # Cache-Control: no-store on all /v1 JSON responses
                if "json" in headers.get("content-type", ""):
                    headers["Cache-Control"] = "no-store"
            await send(message)

        await self.app(scope, receive, send_with_headers)


v1_app.add_middleware(_StandardHeaders)


class _Anybody:
    """Whoever asks is nobody in particular until auth.py recognises them (uploads.py)."""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] == "lifespan":
            await self.app(scope, receive, send)
            return
        with uploads.as_anybody():
            await self.app(scope, receive, send)


v1_app.add_middleware(_Anybody)


# ---------------------------------------------------------------------------
# Exception handlers
# ---------------------------------------------------------------------------

@v1_app.exception_handler(StarletteHTTPException)
async def http_exception_handler(request: Request, exc: StarletteHTTPException):
    # Pass through detail if it's already a dict with our shape
    if isinstance(exc.detail, dict) and "message" in exc.detail:
        content = exc.detail
    else:
        content = {"message": str(exc.detail), "code": "error"}
    headers: dict[str, str] = {}
    if exc.status_code == 401:
        headers["WWW-Authenticate"] = "Bearer"
    if hasattr(exc, "headers") and exc.headers:
        headers.update(exc.headers)
    return JSONResponse(status_code=exc.status_code, content=content, headers=headers)


@v1_app.exception_handler(RequestValidationError)
async def validation_exception_handler(request: Request, exc: RequestValidationError):
    errors = exc.errors()
    msg = errors[0]["msg"] if errors else "Bad request"
    return JSONResponse(
        status_code=400,
        content={"message": msg, "code": "bad_request"},
    )


@v1_app.exception_handler(Exception)
async def generic_exception_handler(request: Request, exc: Exception):
    logger.exception("Unhandled exception on %s %s", request.method, request.url.path)
    route = getattr(request.scope.get("route"), "path", "?")
    await run_in_threadpool(note_failure, f"{request.method} {route}", exc)
    return JSONResponse(
        status_code=500,
        content={"message": "Internal server error.", "code": "server_error"},
    )


# ---------------------------------------------------------------------------
# Routers
# ---------------------------------------------------------------------------

v1_app.include_router(home_router)
v1_app.include_router(auth_router)
v1_app.include_router(library_router)
v1_app.include_router(ownership_router)
v1_app.include_router(uploads_router)
v1_app.include_router(media_router)
v1_app.include_router(lyrics_router)
v1_app.include_router(lyrics_plus_router)
v1_app.include_router(admin_router)
v1_app.include_router(connect_router)
v1_app.include_router(updates_router)
v1_app.include_router(playlists_router)
v1_app.include_router(spotify_router)
v1_app.include_router(stats_router)
v1_app.include_router(radio_router)
v1_app.include_router(mixes_router)
v1_app.include_router(eq_router)
v1_app.include_router(listenbrainz_router)
v1_app.include_router(diagnostics_router)
v1_app.include_router(offline_router)
v1_app.include_router(share_router)
v1_app.include_router(shared_playlists_router)
v1_app.include_router(pulse_router)
v1_app.include_router(registration_router)
v1_app.include_router(avatars_router)
v1_app.include_router(clips_router)
v1_app.include_router(stems_router)
v1_app.include_router(download_router)
v1_app.include_router(snippets_router)
v1_app.include_router(chat_router)
v1_app.include_router(push_router)
v1_app.include_router(social_router)
v1_app.include_router(together_router)
v1_app.include_router(youtube_router)
v1_app.include_router(app_passwords_router)


# ---------------------------------------------------------------------------
# Public entry point
# ---------------------------------------------------------------------------

def setup_nocturne(main_app: Any, mount_web: bool = True) -> None:
    """
    Call this once at startup from NOVA's main.py.
    main_app: the NOVA FastAPI() instance.
    mount_web: set False to skip the SPA mount (useful during Phase 2 before
               the old frontend is removed in Phase 4).
    """
    logger.info("Nocturne: running DB migration…")
    try:
        migrate()
    except Exception as e:
        logger.error("Nocturne DB migration failed: %s", e)
        raise

    # Create the first admin account if none exists
    _ensure_first_admin()

    # Spotify imports don't survive a restart: mark interrupted ones as failed.
    try:
        from .spotify_import import recover_interrupted
        n = recover_interrupted()
        if n:
            logger.info("Nocturne: marked %d interrupted Spotify import(s) as failed", n)
    except Exception as e:
        logger.error("Nocturne: Spotify import recovery failed: %s", e)

    # The log of who added each song starts with what the finished tasks tell.
    try:
        from .ownership import write_down_the_past
        n = write_down_the_past()
        if n:
            logger.info("Nocturne: found who added %d of the songs already here", n)
    except Exception as e:
        logger.error("Nocturne: the log of added songs could not be started: %s", type(e).__name__)

    # Download/import jobs in flight before the restart can never finish.
    try:
        from .jobs_recovery import recover_interrupted_jobs, watchdog_loop
        n = recover_interrupted_jobs()
        if n:
            logger.info("Nocturne: marked %d interrupted job(s) as failed", n)
        # setup_nocturne runs inside the startup event, so a loop is running.
        import asyncio
        try:
            main_app.state.jobs_watchdog = lifecycle.track(asyncio.get_running_loop().create_task(watchdog_loop()))
        except RuntimeError:
            pass
    except Exception as e:
        logger.error("Nocturne: job recovery failed: %s", e)

    # A library cleanup change cut short by the restart is undone.
    try:
        from .cleanup import recover_interrupted as recover_cleanup
        n = recover_cleanup()
        if n:
            logger.info("Nocturne: undid %d interrupted cleanup change(s)", n)
    except Exception as e:
        logger.error("Nocturne: cleanup recovery failed: %s", e)

    # ListenBrainz scrobble queue (persisted; retries with backoff).
    try:
        import asyncio
        from .listenbrainz import worker_loop as _lb_worker
        main_app.state.lb_worker = lifecycle.track(asyncio.get_running_loop().create_task(_lb_worker()))
    except Exception as e:
        logger.error("Nocturne: ListenBrainz worker not started: %s", type(e).__name__)

    # Lyrics: debounced report e-mails, the 6-hourly retry of missing lyrics, and the
    # incremental lyric-phrase (FTS5) index backfill. All single-worker safe.
    try:
        import asyncio
        from . import lyrics_fts, lyrics_reports, lyrics_retry
        loop = asyncio.get_running_loop()
        main_app.state.lyrics_report_mail = lifecycle.track(loop.create_task(lyrics_reports.mail_loop()))
        main_app.state.lyrics_retry = lifecycle.track(loop.create_task(lyrics_retry.retry_loop()))
        main_app.state.lyrics_fts_backfill = lifecycle.track(loop.create_task(asyncio.to_thread(lyrics_fts.backfill)))
    except Exception as e:
        logger.error("Nocturne: lyrics background tasks not started: %s", type(e).__name__)

    # Low-priority warm-up of the small cover thumbnails (cached on disk).
    try:
        from .thumbs import start_warmup
        start_warmup()
    except Exception as e:
        logger.error("Nocturne: thumbnail warm-up not started: %s", type(e).__name__)

    # Album order, years and genres of what is new in the library (its own thread).
    try:
        from . import catalog_sync
        catalog_sync.start()
    except Exception as e:
        logger.error("Nocturne: catalogue sync not started: %s", type(e).__name__)

    # Volume, tempo, key and likeness of what is new in the library (its own thread and process).
    try:
        from . import sound
        sound.start()
    except Exception as e:
        logger.error("Nocturne: sound analysis not started: %s", type(e).__name__)

    # Mount /v1 sub-application
    main_app.mount("/v1", v1_app)
    logger.info("Nocturne: /v1 API mounted.")
    subsonic.mount(main_app)  # before the web, whose mount at / would swallow it

    # Landing at / (+ /l/ assets), web player SPA under /app (Phase 4 onwards)
    if mount_web:
        from .web import mount_spa, mount_downloads, mount_landing
        # Explicit routes first: downloads, then landing; SPA mount (/app) last.
        mount_downloads(main_app)
        mount_landing(main_app)
        mount_shared(main_app)
        if os.path.isdir(config.WEB_DIR):
            mount_spa(main_app)
            logger.info("Nocturne: SPA mounted at /app from %s", config.WEB_DIR)
        else:
            logger.warning(
                "Nocturne: WEB_DIR=%s not found, SPA not mounted.", config.WEB_DIR
            )


def _ensure_first_admin() -> None:
    """
    If no accounts exist, create the initial admin from env vars
    NOCTURNE_ADMIN_USER / NOCTURNE_ADMIN_PASS.
    If those are not set, skip (admin can be created via CLI).
    """
    from .auth import total_account_count, create_account
    if total_account_count() > 0:
        return

    username = os.getenv("NOCTURNE_ADMIN_USER", "").strip()
    password = os.getenv("NOCTURNE_ADMIN_PASS", "").strip()
    if not username or not password:
        logger.warning(
            "Nocturne: no accounts exist and NOCTURNE_ADMIN_USER/NOCTURNE_ADMIN_PASS "
            "not set. Use `python -m nocturne_api.cli create-admin` to create one."
        )
        return

    if len(password) < 10:
        logger.error(
            "Nocturne: NOCTURNE_ADMIN_PASS is too short (< 10 chars). Admin not created."
        )
        return

    user_id = create_account(username, password, role="admin")
    logger.info("Nocturne: created initial admin account '%s' (id=%s)", username, user_id)
