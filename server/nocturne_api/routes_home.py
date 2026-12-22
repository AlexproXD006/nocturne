"""
GET /v1/info
GET /v1/home
GET /v1/search
GET /v1/users/me
"""
from __future__ import annotations

import logging
import os
import sys
# NOVA backend modules (database, downloader, ...) live in <server root>/backend.
sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "backend"))

from fastapi import APIRouter, Depends, Query, HTTPException, Request
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel
from typing import Optional

from .auth import require_user, optional_user
from .mapping import track_to_wire, album_to_wire, playlist_to_wire, user_to_wire
from . import clips, config, lyrics_publish, pulse, registration, settings_store, stems

import database as nova_db

router = APIRouter(tags=["home"])


@router.get("/info")
async def server_info():
    # SPOTIPY_* (what spotipy/spotdl read) or the older SPOTIFY_* alias.
    has_spotify = bool(config.SPOTIFY_CLIENT_ID and config.SPOTIFY_CLIENT_SECRET)
    sources = []
    if has_spotify:
        sources.append("spotify")
    sources.append("youtube")

    instagram_app_id = config.FACEBOOK_APP_ID
    body = {
        "name": "Nocturne Music Server",
        "version": "1.0.0",
        "apiVersion": 1,
        "registration": registration.mode(),
        "capabilities": {
            "lyrics": True,
            "lyricsEditor": True,
            "lyricsReports": True,
            "lyricsHistory": True,
            "lyricsSearchByText": True,
            "lyricsTranslation": True,
            "stems": stems.available(),
            "trackDownload": True,
            "youtubeVideo": True,
            "playlistSharing": True,
            "trackPulse": pulse.available(),
            "trackClips": clips.available(),
            "stemsMix": stems.available(),
            "stemsKaraoke": stems.available() and stems.karaoke_available(),
            "stemsGpu": stems.available() and stems.gpu_available(),
            "lyricsTranslationTargets": True,
            "lyricsPublish": lyrics_publish.enabled(),
            "likes": True,
            "scrobble": True,
            "admin": True,
            "connect": True,
            "playlists": True,
            "radio": True,
            "mixes": True,
            "listenbrainz": True,
            "offline": True,
            "shareLink": True,
            "transcode": False,
            "spotifyImport": has_spotify,
            "spotifyLinks": has_spotify,
            "sources": sources,
            "uploadMaxBytes": config.UPLOAD_MAX_BYTES,
            "instagramStories": bool(instagram_app_id),
            "youtubeStreaming": settings_store.youtube_enabled(),
        },
    }
    if instagram_app_id:
        # Public id (not a secret): the mobile apps pass it as Instagram's `source_application`.
        body["integrations"] = {"instagramStories": {"appId": instagram_app_id}}
    return body


@router.get("/home")
async def home(account: dict = Depends(require_user)):
    from .routes_library import _liked_set

    liked = _liked_set(account["id"])

    new_tracks = nova_db.get_new_tracks(days=30, limit=20)
    top_tracks = nova_db.get_top_tracks(limit=20)
    unplayed = nova_db.get_unplayed_tracks(limit=20)
    recent = nova_db.get_recently_played_tracks(limit=20)
    # Only playlists this user may see (own + shared), already in wire format.
    from . import playlists as _pl
    playlists, _ = _pl.list_wire(account, 0, 10)

    sections = []

    # "Hecho para ti": daily mixes. Never let a mix failure break Home; hidden if < 10 tracks.
    try:
        from . import mixes as _mx
        import asyncio, json
        mix_rows = await asyncio.to_thread(_mx.get_mixes, account)
        if sum(len(json.loads(r["track_ids"])) for r in mix_rows) >= _mx.MIN_TRACKS:
            sections.append({
                "id": "made-for-you",
                "title": "Made for you",
                "kind": "playlists",
                "items": [_mx.to_wire(r) for r in mix_rows],
            })
    except Exception:
        import logging
        logging.getLogger("nocturne").exception("home: mixes failed")

    if new_tracks:
        sections.append({
            "id": "new-tracks",
            "title": "Recently Added",
            "kind": "tracks",
            "items": [track_to_wire(t, liked=t["id"] in liked) for t in new_tracks],
        })

    if top_tracks:
        sections.append({
            "id": "top-tracks",
            "title": "Most Played",
            "kind": "tracks",
            "items": [track_to_wire(t, liked=t["id"] in liked) for t in top_tracks],
        })

    if unplayed:
        sections.append({
            "id": "unplayed",
            "title": "Never Played",
            "kind": "tracks",
            "items": [track_to_wire(t, liked=t["id"] in liked) for t in unplayed],
        })

    if recent:
        sections.append({
            "id": "recently-played",
            "title": "Recently Played",
            "kind": "tracks",
            "items": [track_to_wire(t, liked=t["id"] in liked) for t in recent],
        })

    if playlists:
        sections.append({
            "id": "playlists",
            "title": "Playlists",
            "kind": "playlists",
            "items": playlists,
        })

    return {"sections": sections}


@router.get("/search")
async def search(
    q: str = Query(..., min_length=1),
    account: dict = Depends(require_user),
):
    from .routes_library import _liked_set
    from .mapping import artist_to_wire

    liked = _liked_set(account["id"])

    # LIKE search (FTS index is broken: returns 0 rows for terms that exist)
    rows = nova_db.search_tracks(q)

    tracks = [track_to_wire(t, liked=t["id"] in liked) for t in rows[:20]]

    # Collect albums and artists from results
    seen_albums: set = set()
    seen_artists: set = set()
    albums = []
    artists_list = []

    for t in rows:
        a_str = t.get("artist", "")
        al_str = t.get("album", "")
        from .mapping import _parse_artists
        for a_name in _parse_artists(a_str):
            if a_name not in seen_artists:
                seen_artists.add(a_name)
                artists_list.append(artist_to_wire(a_name))
        if al_str and al_str not in seen_albums:
            seen_albums.add(al_str)

    # Also do album-level results
    all_albums = nova_db.get_all_albums()
    q_lower = q.lower()
    for r in all_albums:
        if q_lower in (r.get("album") or "").lower() or q_lower in (r.get("artist") or "").lower():
            al_rows = nova_db.get_album_tracks(r["album"], r["artist"])
            tid = al_rows[0]["id"] if al_rows else r.get("album", "")
            row_with_art = dict(r)
            row_with_art["track_id_for_art"] = tid
            if r.get("album") not in seen_albums:
                seen_albums.add(r.get("album"))
                albums.append(album_to_wire(row_with_art))

    result = {
        "tracks": tracks,
        "albums": albums[:10],
        "artists": artists_list[:10],
        "playlists": [],
    }
    # Lyric-phrase matches (new key; older clients ignore it).
    if len(q.strip()) >= 3:
        try:
            from .routes_lyrics_plus import search_lyrics_items
            result["lyrics"] = await run_in_threadpool(search_lyrics_items, q.strip(), 10, account["id"])
        except Exception as exc:  # noqa: BLE001
            logging.getLogger(__name__).warning("lyrics section of /search failed: %s", type(exc).__name__)
            result["lyrics"] = []
    return result


# API.md specifies GET /v1/me; clients call it on session restore. It used to
# exist only as /users/me, so restores 404ed and the app lost the server info
# (and with it the Admin menu). Keep both paths.
@router.get("/me")
@router.get("/users/me")
async def get_me(account: dict = Depends(require_user)):
    out = user_to_wire(account)
    out["canStreamYoutube"] = settings_store.can_stream_youtube(account)
    return out


class ChangePasswordBody(BaseModel):
    currentPassword: str
    newPassword: str


@router.post("/me/password")
async def change_my_password(body: ChangePasswordBody, request: Request, account: dict = Depends(require_user)):
    """Self-service password change. Clears must_change_password and revokes
    every other session; the caller's own session (token family) is kept."""
    from datetime import datetime, timezone
    from .db import connect
    from .passwords import verify_password, hash_password, check_new_password, dummy_verify, CHANGE_MAX_LEN
    from .ratelimit import check_password_change
    from .tokens import revoke_other_user_families

    check_password_change(request, account["id"])
    if len(body.currentPassword) > 1024:
        raise HTTPException(status_code=401, detail={"message": "Current password is incorrect.", "code": "invalid_current_password"})
    ok, _ = verify_password(body.currentPassword, account.get("password_hash") or "")
    if not ok:
        raise HTTPException(status_code=401, detail={"message": "Current password is incorrect.", "code": "invalid_current_password"})

    err = check_new_password(body.newPassword, body.currentPassword)
    if err == "same_password":
        raise HTTPException(status_code=400, detail={"message": "The new password must differ from the current one.", "code": "same_password"})
    if err:
        raise HTTPException(status_code=400, detail={"message": "Password is too weak (min 8 characters, not a common password).", "code": "weak_password"})

    now = datetime.now(timezone.utc).isoformat()
    with connect() as conn:
        conn.execute(
            "UPDATE v1_accounts SET password_hash=?, must_change_password=0, password_changed_at=? WHERE id=?",
            (hash_password(body.newPassword), now, account["id"]),
        )
    revoke_other_user_families(account["id"], getattr(request.state, "token_fid", None))
    from .auth import get_account_by_id
    return {"ok": True, "user": user_to_wire(get_account_by_id(account["id"]))}


class UpdateMeBody(BaseModel):
    email: Optional[str] = None          # "" / null clears it
    language: Optional[str] = None       # "es" | "en" (language of e-mails)
    currentPassword: Optional[str] = None  # required when changing the e-mail


@router.patch("/me")
async def update_me(body: UpdateMeBody, request: Request, account: dict = Depends(require_user)):
    """Edit own e-mail (needs the current password) and e-mail language."""
    from .auth import normalize_email, email_in_use, get_account_by_id
    from .db import connect
    from .passwords import verify_password
    from .ratelimit import check_password_change

    updates, params = [], []
    fields = body.model_fields_set
    if "email" in fields:
        try:
            new_email = normalize_email(body.email)
        except ValueError:
            raise HTTPException(status_code=400, detail={"message": "Invalid e-mail address.", "code": "invalid_email"})
        if new_email != ((account.get("email") or "").lower() or None):
            check_password_change(request, account["id"])
            pw = body.currentPassword or ""
            ok = False
            if pw and len(pw) <= 1024:
                ok, _ = verify_password(pw, account.get("password_hash") or "")
            if not ok:
                raise HTTPException(status_code=401, detail={"message": "Current password is incorrect.", "code": "invalid_current_password"})
            if new_email and email_in_use(new_email, account["id"]):
                raise HTTPException(status_code=409, detail={"message": "E-mail already in use.", "code": "email_taken"})
            updates.append("email=?"); params.append(new_email)
    if body.language is not None:
        if body.language not in ("es", "en"):
            raise HTTPException(status_code=400, detail={"message": "language must be es or en.", "code": "bad_request"})
        updates.append("language=?"); params.append(body.language)
    if updates:
        params.append(account["id"])
        try:
            with connect() as conn:
                conn.execute(f"UPDATE v1_accounts SET {', '.join(updates)} WHERE id=?", params)
        except Exception as e:  # unique index race
            if "UNIQUE" in str(e).upper():
                raise HTTPException(status_code=409, detail={"message": "E-mail already in use.", "code": "email_taken"})
            raise
    return {"ok": True, "user": user_to_wire(get_account_by_id(account["id"]))}
