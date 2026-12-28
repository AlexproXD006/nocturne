"""
Configuration — all settings read from environment variables.
Fails fast at import time if required secrets are missing or too short.
"""
from __future__ import annotations

import os
import sys
from pathlib import Path


def _require(name: str, min_len: int = 0) -> str:
    val = os.getenv(name, "").strip()
    if not val:
        print(f"FATAL: environment variable {name} is required but not set", file=sys.stderr)
        sys.exit(1)
    if len(val) < min_len:
        print(
            f"FATAL: {name} must be at least {min_len} characters "
            f"(got {len(val)})",
            file=sys.stderr,
        )
        sys.exit(1)
    return val


def _optional(name: str, default: str = "") -> str:
    return os.getenv(name, default).strip()


def _bool(name: str, default: bool = True) -> bool:
    val = os.getenv(name, "").strip().lower()
    if val in ("0", "false", "no", "off"):
        return False
    if val in ("1", "true", "yes", "on"):
        return True
    return default


# ── Required secrets (fail fast) ──────────────────────────────────────────────
# These are only validated when the app is NOT running in test mode
_TESTING = os.getenv("NOCTURNE_TESTING", "").strip().lower() in ("1", "true")

if _TESTING:
    JWT_SECRET: str = os.getenv("NOCTURNE_JWT_SECRET", "test-jwt-secret-must-be-32-bytes-long!")
    MEDIA_SECRET: str = os.getenv("NOCTURNE_MEDIA_SECRET", "test-media-secret-32bytes-longxxxx!")
else:
    JWT_SECRET = _require("NOCTURNE_JWT_SECRET", min_len=32)
    MEDIA_SECRET = _require("NOCTURNE_MEDIA_SECRET", min_len=32)

if not _TESTING and JWT_SECRET == MEDIA_SECRET:
    print("FATAL: NOCTURNE_JWT_SECRET and NOCTURNE_MEDIA_SECRET must be DIFFERENT", file=sys.stderr)
    sys.exit(1)

# ── Public URL ─────────────────────────────────────────────────────────────────
PUBLIC_URL: str = _optional("NOCTURNE_PUBLIC_URL", "http://localhost:8000").rstrip("/")

# Is our public URL https?
_public_url_is_https: bool = PUBLIC_URL.startswith("https://")

# ── Database ───────────────────────────────────────────────────────────────────
_music_dir = _optional("MUSIC_DIR", "./music")
DB_PATH: str = _optional("NOCTURNE_DB_PATH", str(Path(_music_dir) / "nocturne.db"))

# Ask Deezer's public API for album order, years and genres (catalog_sync.py).
CATALOG_ONLINE: bool = _bool("NOCTURNE_CATALOG_ONLINE", True)

# Listen to every song once, at the lowest priority: volume, tempo, key and likeness (sound.py).
SOUND_ANALYSIS: bool = _bool("NOCTURNE_SOUND_ANALYSIS", True)
# A download that sounds poor (mono, or cut at 12 kHz) is changed for the label's version (better_audio.py).
BETTER_AUDIO: bool = _bool("NOCTURNE_BETTER_AUDIO", True)

# ── Directories ────────────────────────────────────────────────────────────────
DATA_DIR: str = _optional("NOCTURNE_DATA_DIR", str(Path(_music_dir) / ".nocturne_data"))
WEB_DIR: str = _optional("NOCTURNE_WEB_DIR", "/opt/nocturne/web")
# Static product landing page served at "/" (the web player lives under /app).
# Canonical public web origin; browsers hitting a legacy host on a page route
# (landing, /app, /descargar) get a 301 to it. /v1 and file downloads never redirect.
# NOCTURNE_LEGACY_HOSTS: comma-separated hostnames (empty = no host redirects).
CANONICAL_WEB_URL: str = _optional("NOCTURNE_CANONICAL_WEB_URL", "https://nocturne.alexcloudweb.es").rstrip("/")
LEGACY_HOSTS: list[str] = [
    h.strip().lower() for h in _optional("NOCTURNE_LEGACY_HOSTS", "").split(",") if h.strip()
]
LANDING_DIR: str = _optional("NOCTURNE_LANDING_DIR", "/opt/nocturne/landing")
# Release downloads (APK / Windows zip / descargar.html) and the in-app update
# feed latest.json. Kept outside WEB_DIR so they survive web-release cutovers.
DOWNLOADS_DIR: str = _optional("NOCTURNE_DOWNLOADS_DIR", "/opt/nocturne/downloads")

# ── App releases (GitHub) ──────────────────────────────────────────────────────
# "owner/name" whose GitHub Releases provide app downloads and the in-app
# update feed. Empty string disables GitHub (local downloads/latest.json only).
RELEASES_REPO: str = os.getenv("NOCTURNE_RELEASES_REPO", "AlexproXD006/nocturne").strip()

# ── Messages with the app closed ──────────────────────────────────────────────
# Web Push (push.py): this server talks to the services of the browsers and phones of its people.
PUSH: bool = _bool("NOCTURNE_PUSH", True)

# ── Upload ─────────────────────────────────────────────────────────────────────
UPLOAD_MAX_MB: int = int(_optional("NOCTURNE_UPLOAD_MAX_MB", "200"))
UPLOAD_MAX_BYTES: int = UPLOAD_MAX_MB * 1024 * 1024
# What each account may upload for itself (uploads.py), in GB; 0 turns it off. Nothing is taken in when it would leave
# the disk with less than this free.
USER_UPLOAD_BYTES: int = int(float(_optional("NOCTURNE_USER_UPLOAD_GB", "3") or 3) * 1024 ** 3)
UPLOAD_MIN_FREE_BYTES: int = 5 * 1024 ** 3

# ── CORS ───────────────────────────────────────────────────────────────────────
_default_cors = "http://localhost:5173"
# Nocturne's own apps run at these fixed origins. They always get in, whatever the variable says, so that a server whose
# list was written before an app moved (Windows went from app:// to tauri.localhost in 2.0) does not lock it out. No web
# page can have any of them: a browser resolves *.localhost to the user's own computer.
APP_ORIGINS: tuple[str, ...] = ("app://nocturne", "http://tauri.localhost", "https://localhost", "capacitor://localhost")
CORS_ORIGINS: list[str] = list(dict.fromkeys([
    *(o.strip() for o in _optional("NOCTURNE_CORS_ORIGINS", _default_cors).split(",") if o.strip()),
    *APP_ORIGINS,
]))

# ── Trusted proxies ────────────────────────────────────────────────────────────
TRUSTED_PROXIES: list[str] = [
    p.strip() for p in _optional("NOCTURNE_TRUSTED_PROXIES", "").split(",") if p.strip()
]

# ── Token lifetimes ────────────────────────────────────────────────────────────
ACCESS_TOKEN_TTL: int = 900          # 15 min
REFRESH_TOKEN_TTL: int = 30 * 86400  # 30 days
# A used refresh token is still honoured this long (concurrent refreshes of one app).
REFRESH_GRACE_S: int = int(_optional("NOCTURNE_REFRESH_GRACE", "30"))

# ── Cookie security ────────────────────────────────────────────────────────────
# Set Secure flag on cookies when public URL is HTTPS
COOKIE_SECURE: bool = _public_url_is_https

# ── HSTS ───────────────────────────────────────────────────────────────────────
HSTS_ENABLED: bool = _bool("NOCTURNE_HSTS", default=True)

# ── Jobs ───────────────────────────────────────────────────────────────────────
MAX_JOBS: int = int(_optional("NOCTURNE_MAX_JOBS", "2"))

# ── Music root (for path containment checks) ──────────────────────────────────
MUSIC_ROOT: str = str(Path(_music_dir).resolve())

# ── Art cache ─────────────────────────────────────────────────────────────────
ART_CACHE_DIR: str = str(Path(DATA_DIR) / "art_cache")

# ── Instagram Stories sharing ──────────────────────────────────────────────────
# Public numeric Facebook App ID (NOT a secret; Instagram's `source_application`). Empty = the
# apps hide "Compartir en historia de Instagram". A malformed value is ignored. See docs/INSTAGRAM.md.
def _facebook_app_id(raw: str) -> str:
    raw = (raw or "").strip()
    return raw if raw.isdigit() and 5 <= len(raw) <= 25 else ""


FACEBOOK_APP_ID: str = _facebook_app_id(_optional("NOCTURNE_FACEBOOK_APP_ID"))

# ── Outgoing e-mail (SMTP, e.g. Brevo) ───────────────────────────────────────
# Optional: when SMTP_HOST/USER/PASSWORD are empty, e-mail is simply disabled.
# The password is never logged. NOCTURNE_SMTP_DAILY_LIMIT caps what this server
# sends per day (the Brevo quota may be shared with other apps).
SMTP_HOST: str = _optional("SMTP_HOST")
SMTP_PORT: int = int(_optional("SMTP_PORT", "587") or "587")
SMTP_USER: str = _optional("SMTP_USER")
SMTP_PASSWORD: str = os.getenv("SMTP_PASSWORD", "")
SMTP_FROM: str = _optional("SMTP_FROM")
SMTP_FROM_NAME: str = _optional("SMTP_FROM_NAME", "Nocturne")
SMTP_STARTTLS: bool = _bool("SMTP_STARTTLS", True)
SMTP_TIMEOUT: float = float(_optional("SMTP_TIMEOUT", "15") or "15")
SMTP_DAILY_LIMIT: int = int(_optional("NOCTURNE_SMTP_DAILY_LIMIT", "100") or "100")
# Optional: where admin notifications (new lyrics reports) go. Empty = no notifications.
ADMIN_NOTIFY_EMAIL: str = _optional("NOCTURNE_ADMIN_NOTIFY_EMAIL")

# ── Spotify account connection + playlist import ──────────────────────────────
# App credentials (https://developer.spotify.com/dashboard). Both spellings are
# accepted: SPOTIPY_* is what spotipy/spotdl read, SPOTIFY_* is the older alias.
SPOTIFY_CLIENT_ID: str = _optional("SPOTIPY_CLIENT_ID") or _optional("SPOTIFY_CLIENT_ID")
SPOTIFY_CLIENT_SECRET: str = _optional("SPOTIPY_CLIENT_SECRET") or _optional("SPOTIFY_CLIENT_SECRET")
# OAuth redirect URI — must be registered EXACTLY in the Spotify app settings.
SPOTIFY_REDIRECT_URI: str = _optional(
    "NOCTURNE_SPOTIFY_REDIRECT_URI", f"{PUBLIC_URL}/v1/spotify/callback"
)
# Import downloads: max parallel YouTube downloads (capped at 2) and the pause
# between starting two downloads, in seconds.
# Parallel YouTube downloads per Spotify import. Empty/"auto" = one per CPU the
# container can use (read at the start of each import, so adding cores live
# helps the next import), clamped to 2..8. A number overrides it (1..8).
SPOTIFY_IMPORT_CONCURRENCY_RAW: str = (_optional("NOCTURNE_SPOTIFY_IMPORT_CONCURRENCY", "auto") or "auto").strip().lower()
# Self-service sign-up (off until an admin turns it on): new accounts a day and in total.
REGISTRATIONS_PER_DAY: int = int(_optional("NOCTURNE_REGISTRATIONS_PER_DAY", "20") or 20)
REGISTRATIONS_MAX: int = int(_optional("NOCTURNE_REGISTRATIONS_MAX", "200") or 200)
SPOTIFY_IMPORTS_PER_DAY: int = int(_optional("NOCTURNE_SPOTIFY_IMPORTS_PER_DAY", "20") or 20)   # per user; admins have no limit
SPOTIFY_IMPORT_DELAY: float = float(_optional("NOCTURNE_SPOTIFY_IMPORT_DELAY", "1") or 1)


def spotify_import_concurrency() -> int:
    raw = SPOTIFY_IMPORT_CONCURRENCY_RAW
    if raw not in ("", "auto"):
        try:
            return max(1, min(8, int(raw)))
        except ValueError:
            pass
    try:
        cpus = len(os.sched_getaffinity(0))
    except (AttributeError, OSError):
        cpus = os.cpu_count() or 2
    return max(2, min(8, cpus))


SPOTIFY_IMPORT_CONCURRENCY: int = spotify_import_concurrency()


# ── Stem separation (vocals / drums / bass / other) ──────────────────────────
# Runs Demucs in a subprocess of a dedicated venv (torch+CUDA) so the API venv stays light.
STEMS_DIR: str = _optional("NOCTURNE_STEMS_DIR", str(Path(MUSIC_ROOT) / ".stems"))
STEMS_MAX_GB: float = float(_optional("NOCTURNE_STEMS_MAX_GB", "20") or 20)
# "melband_htdemucs": vocals/instrumental from Mel-Band RoFormer (Kimberley Jensen, MIT), drums/bass/other
# from Demucs htdemucs_ft (MIT). "htdemucs_ft": Demucs alone (the 1.1.5 behaviour).
STEMS_MODEL: str = _optional("NOCTURNE_STEMS_MODEL", "melband_htdemucs")
STEMS_ROFORMER_PYTHON: str = _optional("NOCTURNE_STEMS_ROFORMER_PYTHON", "/opt/music-server/roformer-venv/bin/python")
STEMS_MODELS_DIR: str = _optional("NOCTURNE_STEMS_MODELS_DIR", "/opt/music-server/.stems-models")
STEMS_PYTHON: str = _optional("NOCTURNE_STEMS_PYTHON", "/opt/music-server/stems-venv/bin/python")
STEMS_DAILY_LIMIT: int = int(_optional("NOCTURNE_STEMS_DAILY_LIMIT", "10") or 10)
STEMS_TIMEOUT_S: int = int(_optional("NOCTURNE_STEMS_TIMEOUT_S", "1800") or 1800)

# ── Lyric videos drawn here ─────────────────────────────────────────────────
# A headless Chromium (chrome-headless-shell). With it and an NVIDIA card the server draws the videos (clip_render.py).
CLIP_BROWSER: str = _optional("NOCTURNE_CLIP_BROWSER", "/opt/nocturne/chrome/chrome-headless-shell")

# ── YouTube streaming (optional; off until an admin enables it) ─────────────
# Audio cache of streamed videos (LRU by last access) and per-user limits.
YT_CACHE_DIR: str = _optional("NOCTURNE_YT_CACHE_DIR", str(Path(MUSIC_ROOT) / ".ytcache"))
YT_CACHE_GB: float = float(_optional("NOCTURNE_YT_CACHE_GB", "5") or 5)
YT_SEARCHES_PER_HOUR: int = int(_optional("NOCTURNE_YT_SEARCHES_PER_HOUR", "60") or 60)
YT_PLAYS_PER_DAY: int = int(_optional("NOCTURNE_YT_PLAYS_PER_DAY", "200") or 200)
YT_JS_RUNTIME: str = _optional("YTDLP_JS_RUNTIME", "node")
