"""
GET /v1/info
GET /v1/home
GET /v1/search
GET /v1/users/me
"""
from __future__ import annotations

import json
import logging
import os
import shutil
import sys
from itertools import islice
# NOVA backend modules (database, downloader, ...) live in <server root>/backend.
sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "backend"))

from fastapi import APIRouter, Depends, Query, HTTPException, Request
from pydantic import BaseModel
from typing import Optional

from .auth import require_user, optional_user
from .mapping import albums_to_wire, artist_to_wire, playlist_to_wire, tracks_to_wire, user_to_wire
from .db import connect
from .ids import artist_entity, ensure_many
from . import catalog, clip_render, clips, config, lyrics_publish, ownership, pulse, registration, search_index, settings_store, sound, stems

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
            "trackSnippets": shutil.which("ffmpeg") is not None,
            "clipRender": clip_render.available() and shutil.which("ffmpeg") is not None,
            "trackLookup": True,
            "social": True,
            "youtubeVideo": True,
            "playlistSharing": True,
            "songScope": True,
            "openPlaylists": True,
            "playlistEditors": True,
            "listenTogether": True,
            "openSubsonic": True,
            "trackPulse": pulse.available(),
            "trackClips": clips.available(),
            "sound": config.SOUND_ANALYSIS and sound.available(),
            "stemsMix": stems.available(),
            "stemsKaraoke": stems.available() and stems.karaoke_available(),
            "stemsGpu": stems.available() and stems.gpu_available(),
            "lyricsTranslationTargets": True,
            "lyricsPublish": lyrics_publish.enabled(),
            "likes": True,
            "libraryBulk": True,
            "songSort": True,
            "librarySync": True,
            "catalog": True,
            "scrobble": True,
            "admin": True,
            "cleanup": True,
            "connect": True,
            "playlists": True,
            "smartPlaylists": True,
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
            "feedback": True,
            "chat": True,
            "push": config.PUSH,
            "userUploads": config.USER_UPLOAD_BYTES > 0,
            "instagramStories": bool(instagram_app_id),
            "youtubeStreaming": settings_store.youtube_enabled(),
        },
    }
    if instagram_app_id:
        # Public id (not a secret): the mobile apps pass it as Instagram's `source_application`.
        body["integrations"] = {"instagramStories": {"appId": instagram_app_id}}
    return body


@router.get("/home")
def home(account: dict = Depends(require_user)):
    from .routes_library import _liked_set

    liked = _liked_set(account["id"])

    hidden = ownership.hidden_from(account["id"])
    new_tracks = [t for t in nova_db.get_new_tracks(days=30, limit=20 + len(hidden)) if t["id"] not in hidden][:20]

    # History is per account: what this one played, not the library-wide counters.
    with connect() as conn:
        stats = conn.execute(
            "SELECT track_id, COUNT(*) AS plays, MAX(played_at) AS last FROM v1_plays"
            " WHERE user_id=? AND track_id NOT LIKE 'yt:%' GROUP BY track_id",
            (account["id"],),
        ).fetchall()
    library = nova_db.get_tracks_by_ids(r["track_id"] for r in stats)
    stats = [r for r in stats if r["track_id"] in library]  # songs since removed don't take a slot
    most_played = sorted(stats, key=lambda r: (r["plays"], r["last"]), reverse=True)[:20]
    latest = sorted(stats, key=lambda r: r["last"], reverse=True)[:20]
    top_tracks = [library[r["track_id"]] for r in most_played]
    recent = [library[r["track_id"]] for r in latest]

    # Never let a mix failure break Home.
    from . import mixes as _mx
    mix_rows = []
    try:
        mix_rows = _mx.get_mixes(account)
    except Exception:
        logging.getLogger("nocturne").exception("home: mixes failed")

    # "Never Played": what the unplayed mix suggests and still hasn't played; by title without one.
    mix = next((r for r in mix_rows if r["mix_id"] == _mx.UNPLAYED_ID), None)
    suggested = [tid for tid in json.loads(mix["track_ids"]) if tid not in library] if mix else []
    found = nova_db.get_tracks_by_ids(suggested)
    unplayed = [found[tid] for tid in suggested if tid in found][:20]
    if not unplayed:
        conn = nova_db.connect()
        try:
            songs = conn.execute("SELECT * FROM tracks ORDER BY title")
            unplayed = list(islice((dict(t) for t in songs if t["id"] not in library and t["id"] not in hidden), 20))
        finally:
            conn.close()

    # Only playlists this user may see (own + shared), already in wire format.
    from . import playlists as _pl
    playlists, _ = _pl.list_wire(account, 0, 10)

    sections = []

    # "Hecho para ti": hidden if < 10 tracks.
    try:
        if sum(len(json.loads(r["track_ids"])) for r in mix_rows) >= _mx.MIN_TRACKS:
            sections.append({
                "id": "made-for-you",
                "title": "Made for you",
                "kind": "playlists",
                "items": [_mx.to_wire(r) for r in mix_rows],
            })
    except Exception:
        logging.getLogger("nocturne").exception("home: mixes failed")

    if new_tracks:
        sections.append({
            "id": "new-tracks",
            "title": "Recently Added",
            "kind": "tracks",
            "items": tracks_to_wire(new_tracks, liked),
        })

    if top_tracks:
        sections.append({
            "id": "top-tracks",
            "title": "Most Played",
            "kind": "tracks",
            "items": tracks_to_wire(top_tracks, liked),
        })

    if unplayed:
        sections.append({
            "id": "unplayed",
            "title": "Never Played",
            "kind": "tracks",
            "items": tracks_to_wire(unplayed, liked),
        })

    if recent:
        sections.append({
            "id": "recently-played",
            "title": "Recently Played",
            "kind": "tracks",
            "items": tracks_to_wire(recent, liked),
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
def search(
    q: str = Query(..., min_length=1),
    limit: int = Query(20, ge=1, le=50),
    account: dict = Depends(require_user),
):
    from . import playlists as _pl
    from . import smart_playlists as smart
    from .routes_library import _liked_set

    liked = _liked_set(account["id"])
    visible = {row["id"]: (row, meta) for row, meta in _pl.searchable_rows(account)}
    smart_lists = {row["id"]: row for row in smart.rows(account["id"])}
    titles = [(pid, row.get("name") or "") for pid, (row, _) in visible.items()]
    titles += [(pid, row["name"]) for pid, row in smart_lists.items()]
    found = search_index.search(q, account["id"], titles, limit)

    # A song deleted since the index was built is just left out.
    rows = nova_db.get_tracks_by_ids(found.tracks)
    tracks = tracks_to_wire([rows[tid] for tid in found.tracks if tid in rows], liked)
    ensure_many([artist_entity(name) for name in found.artists])

    page = [visible[pid] for pid in found.playlists if pid in visible]
    wires = {w["id"]: w for w in _pl.wires(account, page)}
    wires.update((w["id"], w) for w in smart.summaries(
        account, [smart_lists[pid] for pid in found.playlists if pid in smart_lists]))

    result = {
        "tracks": tracks,
        "albums": albums_to_wire([a for a in map(ownership.library(account["id"]).album, found.albums) if a]),
        "artists": [artist_to_wire(name) for name in found.artists],
        "playlists": [wires[pid] for pid in found.playlists],
        "top": found.top,
    }
    # Lyric-phrase matches (new key; older clients ignore it).
    if len(q.strip()) >= 3:
        try:
            from .routes_lyrics_plus import search_lyrics_items
            result["lyrics"] = search_lyrics_items(q.strip(), 10, account["id"])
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
