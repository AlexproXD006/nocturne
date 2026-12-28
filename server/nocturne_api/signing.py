"""
HMAC-based short-lived signed URLs for media (stream) and artwork.
The token is appended as ?sig=<token>&exp=<unix_ts>.
"""
from __future__ import annotations

import hashlib
import hmac
import time
from typing import Optional

from . import config, uploads

_STREAM_TTL = 3600      # 1 hour
_ART_TTL = 86400 * 7    # 7 days (art is static; long TTL keeps browser caches useful)


def _sign(secret: str, path: str, exp: int) -> str:
    msg = f"{path}|{exp}".encode()
    return hmac.new(secret.encode(), msg, hashlib.sha256).hexdigest()[:32]


def _for(path: str, user_id: Optional[str]) -> str:
    """What is signed of a link: the account it is for goes in the signature too."""
    return f"{path}|{user_id}" if user_id else path


def sign_song(track_id: str, path: str, exp: int) -> str:
    """The query that lets `path`, something of a song, be read without a session. That of a song that is not public
    only works for the account it was made for (uploads.py)."""
    user_id = uploads.link_owner(track_id)
    return f"sig={_sign(config.MEDIA_SECRET, _for(path, user_id), exp)}&exp={exp}" + (f"&u={user_id}" if user_id else "")


def open_song(path: str, sig: str, exp: str, user_id: Optional[str]) -> bool:
    """False if the link is not good. If it is, the rest of the request sees what the account it was made for does, or
    what anybody does: the song may not be there for them any more."""
    if not verify_media_url(_for(path, user_id), sig, exp):
        return False
    uploads.open_link(user_id)
    return True


def sign_stream_url(track_id: str) -> tuple[str, str]:
    """Returns (absolute_url, expires_at_iso)."""
    exp = int(time.time()) + _STREAM_TTL
    path = f"/v1/media/stream/{track_id}"
    url = f"{config.PUBLIC_URL}{path}?{sign_song(track_id, path, exp)}"
    from datetime import datetime, timezone
    expires_at = datetime.fromtimestamp(exp, tz=timezone.utc).isoformat()
    return url, expires_at


def _stable_art_exp() -> int:
    """Expiry rounded up to a day boundary: the same art URL is returned all day long (stable
    browser-cache key) and is always valid for at least _ART_TTL - 1 day."""
    day = 86400
    return ((int(time.time()) + _ART_TTL) // day + 1) * day


def sign_art_url(track_id: str, size: Optional[int] = None, version: Optional[str] = None) -> str:
    """Returns absolute URL for artwork, with long-lived signature.

    `version` is an optional cache-busting token (e.g. a short hash of the cover
    file's path+mtime). Only the path is signed (never the query string), so
    adding ?v= does not affect verify_media_url(); it only makes the URL change
    when the cover changes, defeating the week-long `immutable` cache.
    """
    return sign_art_urls(track_id, [size], version)[0]


def sign_art_urls(track_id: str, sizes: list[Optional[int]], version: Optional[str] = None) -> list[str]:
    """sign_art_url for several sizes: the signature doesn't depend on the size, so it is computed once."""
    exp = _stable_art_exp()
    path = f"/v1/media/art/{track_id}"
    signature = [sign_song(track_id, path, exp)]
    urls = []
    for size in sizes:
        query = [f"s={size}"] if size else []
        if version:
            query.append(f"v={version}")
        urls.append(f"{config.PUBLIC_URL}{path}?{'&'.join(query + signature)}")
    return urls


def sign_mix_art_url(name: str) -> str:
    """Absolute URL of a generated mix cover (file name inside .covers/mixes/)."""
    exp = int(time.time()) + _ART_TTL
    path = f"/v1/media/mix-art/{name}"
    sig = _sign(config.MEDIA_SECRET, path, exp)
    return f"{config.PUBLIC_URL}{path}?sig={sig}&exp={exp}"


def sign_avatar_url(name: str) -> str:
    """Absolute URL of a profile photo. The file name changes with the photo, so clients may cache it."""
    exp = _stable_art_exp()
    path = f"/v1/media/avatar/{name}"
    return f"{config.PUBLIC_URL}{path}?sig={_sign(config.MEDIA_SECRET, path, exp)}&exp={exp}"


def verify_media_url(path: str, sig: str, exp_str: str) -> bool:
    """Returns True if the signature is valid and not expired."""
    try:
        exp = int(exp_str)
    except (ValueError, TypeError):
        return False
    if int(time.time()) > exp:
        return False
    expected = _sign(config.MEDIA_SECRET, path, exp)
    return hmac.compare_digest(expected, sig)


# ── YouTube streaming ────────────────────────────────────────────────────────
# The stream URL carries the user id (`u`) so the proxy can re-check the permission
# on every Range request without headers (native players / Chromecast / Android Auto).

_YT_STREAM_TTL = 6 * 3600


def _yt_path(video_id: str, user_id: str) -> str:
    return f"/v1/youtube/{video_id}/stream|{user_id}"


def sign_youtube_stream_url(video_id: str, user_id: str, fmt: str = "m4a") -> tuple[str, str]:
    """Returns (absolute_url, expires_at_iso)."""
    from datetime import datetime, timezone
    exp = int(time.time()) + _YT_STREAM_TTL
    sig = _sign(config.MEDIA_SECRET, _yt_path(video_id, user_id), exp)
    url = f"{config.PUBLIC_URL}/v1/youtube/{video_id}/stream?u={user_id}&fmt={fmt}&sig={sig}&exp={exp}"
    return url, datetime.fromtimestamp(exp, tz=timezone.utc).isoformat()


def verify_youtube_stream(video_id: str, user_id: str, sig: str, exp: str) -> bool:
    return verify_media_url(_yt_path(video_id, user_id), sig, exp)


def _yt_video_path(video_id: str, height: int, user_id: str) -> str:
    return f"/v1/youtube/{video_id}/video/{int(height)}|{user_id}"


def sign_youtube_video_url(video_id: str, height: int, user_id: str) -> tuple[str, str]:
    """Video-only rendition `height` of a YouTube video, proxied by the server. Returns (url, expires_at_iso)."""
    from datetime import datetime, timezone
    exp = int(time.time()) + _YT_STREAM_TTL
    sig = _sign(config.MEDIA_SECRET, _yt_video_path(video_id, height, user_id), exp)
    url = f"{config.PUBLIC_URL}/v1/youtube/{video_id}/video/{int(height)}?u={user_id}&sig={sig}&exp={exp}"
    return url, datetime.fromtimestamp(exp, tz=timezone.utc).isoformat()


def verify_youtube_video(video_id: str, height: int, user_id: str, sig: str, exp: str) -> bool:
    return verify_media_url(_yt_video_path(video_id, height, user_id), sig, exp)


def sign_youtube_art_url(video_id: str, size: int = 640) -> str:
    exp = _stable_art_exp()
    sig = _sign(config.MEDIA_SECRET, f"/v1/youtube/{video_id}/art", exp)
    return f"{config.PUBLIC_URL}/v1/youtube/{video_id}/art?s={size}&sig={sig}&exp={exp}"


def verify_youtube_art(video_id: str, sig: str, exp: str) -> bool:
    return verify_media_url(f"/v1/youtube/{video_id}/art", sig, exp)
