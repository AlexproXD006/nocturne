"""
/v1/library/* — tracks, albums, artists, playlists
/v1/tracks/{id}/liked, /v1/tracks/{id}/played
"""
from __future__ import annotations

import sys
import os
sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "backend"))

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.concurrency import run_in_threadpool
from pydantic import BaseModel, Field
from typing import Literal, Optional
from datetime import datetime, timezone

from .auth import require_user
from .mapping import track_to_wire, tracks_to_wire, album_to_wire, albums_to_wire, artist_to_wire, _art_images
from .ids import artist_entity, ensure_many
from .db import connect
from .names import fold
from . import catalog, ownership, sent_songs, sound, uploads

from .artist_images import get_artist_image

import database as nova_db  # NOVA's database module

router = APIRouter(tags=["library"])

# The app asks for the whole list of songs at once (capability `libraryBulk`).
BULK_LIMIT = 5000


# ---------------------------------------------------------------------------
# Helpers
# ---------------------------------------------------------------------------

def _liked_set(user_id: str) -> set:
    with connect() as conn:
        rows = conn.execute(
            "SELECT track_id FROM v1_likes WHERE user_id=?", (user_id,)
        ).fetchall()
    return {r["track_id"] for r in rows}


def _paginate(items: list, offset: int, limit: int) -> dict:
    total = len(items)
    page = items[offset : offset + limit]
    return {"items": page, "offset": offset, "limit": limit, "total": total}


def _not_found(what: str) -> HTTPException:
    return HTTPException(status_code=404, detail={"message": f"{what} not found.", "code": "not_found"})


def _rows_of(track_ids) -> list[dict]:
    """The rows of these songs, in this order; those since removed are left out."""
    found = nova_db.get_tracks_by_ids(track_ids)
    return [found[t] for t in track_ids if t in found]


def set_liked(user_id: str, track_id: str, liked: bool) -> None:
    with connect() as conn:
        if liked:
            conn.execute(
                "INSERT OR IGNORE INTO v1_likes(user_id, track_id, liked_at) VALUES (?,?,?)",
                (user_id, track_id, datetime.now(timezone.utc).isoformat()),
            )
        else:
            conn.execute("DELETE FROM v1_likes WHERE user_id=? AND track_id=?", (user_id, track_id))
    if liked:
        ownership.hold(user_id, [track_id])  # the apps look for what is liked in their copy of the library


def record_play(user_id: str, track_id: str, played_at: str, seconds: float, play_id: Optional[str], before: float = 0) -> None:
    """One listen of a library song: history, ListenBrainz, play count and, when a friend sent it, that it was heard.
    `before`: it may have begun up to so many seconds sooner than `played_at`."""
    # Store in our plays table (duplicate playId -> ignored, no double count)
    with connect() as conn:
        cur = conn.execute(
            "INSERT OR IGNORE INTO v1_plays(user_id, track_id, played_at, seconds, play_id) VALUES (?,?,?,?,?)",
            (user_id, track_id, played_at, seconds, play_id),
        )
        inserted = (cur.rowcount or 0) > 0

    # Update NOVA's play count and last_played
    if inserted:
        try:
            from .listenbrainz import enqueue_listen
            if not uploads.is_closed(track_id):     # what is listened to is public there
                enqueue_listen(user_id, nova_db.get_track(track_id) or {}, played_at, play_id)
        except Exception:
            pass
        try:
            nova_db.update_track_play_count(track_id)
        except Exception:
            pass
        sent_songs.heard(user_id, track_id, played_at, before)


# ---------------------------------------------------------------------------
# Local copy
# ---------------------------------------------------------------------------

@router.get("/library/sync")
def sync_library(have: str = Query(""), account: dict = Depends(require_user)):
    """Everything the apps keep a copy of; only what changed since `have`."""
    from . import library_sync  # it uses this module's orderings
    return library_sync.answer(account["id"], have)


# ---------------------------------------------------------------------------
# Tracks
# ---------------------------------------------------------------------------

@router.get("/library/tracks")
def list_liked_tracks(
    offset: int = Query(0, ge=0),
    limit: int = Query(50, ge=1, le=BULK_LIMIT),
    account: dict = Depends(require_user),
):
    """Liked songs — most recently liked first (spec: GET /library/tracks)."""
    with connect() as conn:
        rows = conn.execute(
            "SELECT track_id FROM v1_likes WHERE user_id=? ORDER BY liked_at DESC",
            (account["id"],),
        ).fetchall()
    unseen = uploads.unseen()
    track_ids = [r["track_id"] for r in rows if r["track_id"] not in unseen]
    total = len(track_ids)
    page_ids = track_ids[offset : offset + limit]
    found = nova_db.get_tracks_by_ids(page_ids)
    tracks = tracks_to_wire([found[t] for t in page_ids if t in found], set(page_ids))
    return {"items": tracks, "offset": offset, "limit": limit, "total": total}


SongSort = Literal["title", "added", "plays", "energy"]


def _ordered_songs(conn, sort: str, user_id: str) -> list[str]:
    """This account's songs: by title, the newest first, what it plays most, or the liveliest. Ties by title."""
    order = "added_at DESC, title COLLATE NOCASE, rowid" if sort == "added" else "title COLLATE NOCASE, rowid"
    hidden = ownership.hidden_from(user_id)
    ids = [r["id"] for r in conn.execute(f"SELECT id FROM tracks ORDER BY {order}") if r["id"] not in hidden]
    if sort in ("added", "title"):
        return ids
    if sort == "plays":
        with connect() as own:
            plays = dict(own.execute("SELECT track_id, COUNT(*) FROM v1_plays WHERE user_id=? GROUP BY track_id", (user_id,)).fetchall())
        return sorted(ids, key=lambda t: -plays.get(t, 0))
    known = sound.current().wire
    return sorted(ids, key=lambda t: -known.get(t, {}).get("energy", -1))


@router.get("/library/songs")
def list_all_songs(
    offset: int = Query(0, ge=0),
    limit: int = Query(50, ge=1, le=BULK_LIMIT),
    genre: Optional[str] = Query(None, max_length=100),
    sort: SongSort = Query("title"),
    account: dict = Depends(require_user),
):
    """All songs in the library (not just liked) — alphabetical by title unless `sort` says otherwise."""
    liked_set = _liked_set(account["id"])
    conn = nova_db.connect()
    try:
        if sort != "title" or genre or ownership.hidden_from(account["id"]):
            ids = _ordered_songs(conn, sort, account["id"])
            if genre:
                songs, wanted = catalog.current().songs, genre.casefold()
                ids = [t for t in ids if t in songs and any(g.casefold() == wanted for g in songs[t].genres)]
            total, rows = len(ids), _rows_of(ids[offset : offset + limit])
        else:
            total = conn.execute("SELECT COUNT(*) FROM tracks").fetchone()[0]
            rows = conn.execute(
                "SELECT * FROM tracks ORDER BY title COLLATE NOCASE, rowid LIMIT ? OFFSET ?",
                (limit, offset),
            ).fetchall()
    finally:
        conn.close()
    page = tracks_to_wire([dict(row) for row in rows], liked_set)
    return {"items": page, "offset": offset, "limit": limit, "total": total}


def _genre_artwork(cat: catalog.Catalog, genres: list[str]) -> dict[str, list[dict]]:
    """The cover of each genre's most played song that no earlier genre of the list took."""
    with nova_db.connect() as conn:
        rows = conn.execute("SELECT id, cover_path FROM tracks WHERE cover_path IS NOT NULL"
                            " ORDER BY COALESCE(play_count, 0) DESC, added_at, id").fetchall()
    candidates: dict[str, list] = {}
    for row in rows:
        song = cat.songs.get(row["id"])
        for genre in song.genres if song else ():
            candidates.setdefault(genre, []).append(row)
    used: set[str] = set()
    out: dict[str, list[dict]] = {}
    for genre in genres:
        out[genre] = []
        for row in candidates.get(genre, []):
            if row["id"] in used:
                continue
            images = _art_images(row["id"], row["cover_path"])  # empty if the file is gone
            if images:
                used.add(row["id"])
                out[genre] = images
                break
    return out


@router.get("/library/genres")
def list_genres(account: dict = Depends(require_user)):
    cat = ownership.library(account["id"])
    ordered = sorted(cat.genres.items(), key=lambda x: (-x[1], fold(x[0]), x[0]))
    artwork = _genre_artwork(cat, [name for name, _ in ordered])
    return {"items": [{"name": name, "trackCount": n, "artwork": artwork[name]} for name, n in ordered]}


class TrackIdsBody(BaseModel):
    trackIds: list[str] = Field(max_length=500)


@router.post("/library/tracks/lookup")
async def lookup_tracks(body: TrackIdsBody, account: dict = Depends(require_user)):
    """Up-to-date data (fresh cover links included) of songs the app already knows, e.g. a queue saved days ago."""
    ids = list(dict.fromkeys(body.trackIds))
    rows = nova_db.get_tracks_by_ids(ids)
    return {"items": tracks_to_wire([rows[i] for i in ids if i in rows], _liked_set(account["id"]))}


@router.get("/library/tracks/{track_id}")
async def get_track(track_id: str, request: Request, account: dict = Depends(require_user)):
    if track_id.startswith("yt:"):
        from .routes_youtube import item_wire
        return await item_wire(track_id[3:], request, None, account)
    row = nova_db.get_track(track_id)
    if not row:
        raise HTTPException(status_code=404, detail={"message": "Track not found.", "code": "not_found"})
    liked = _liked_set(account["id"])
    wire = track_to_wire(row, liked=track_id in liked)
    try:
        from .stems import get_dj
        dj = get_dj(track_id)
    except Exception:
        dj = None
    if dj:
        wire["dj"] = dj          # {bpm, key, camelot} found by stem separation
    return wire


# ---------------------------------------------------------------------------
# Albums
# ---------------------------------------------------------------------------

_ALBUM_TYPES = ("album", "ep", "single", "compilation")


def _sorted_albums(albums: list[catalog.Album], sort: str) -> list[catalog.Album]:
    albums = sorted(albums, key=lambda a: a.id)  # ties always in the same order
    if sort == "added":
        albums.sort(key=lambda a: a.added_at, reverse=True)
    elif sort == "title":
        albums.sort(key=lambda a: fold(a.title))
    elif sort == "artist":
        albums.sort(key=lambda a: (fold(a.artists[0] if a.artists else ""), fold(a.title)))
    else:
        albums.sort(key=lambda a: (a.year is None, -(a.year or 0), fold(a.title)))
    return albums


@router.get("/library/albums")
def list_albums(
    offset: int = Query(0, ge=0),
    limit: int = Query(50, ge=1, le=200),
    sort: str = Query("added"),
    type: Optional[str] = Query(None),
    account: dict = Depends(require_user),
):
    kinds = set(type.split(",")) if type else set(_ALBUM_TYPES)
    if sort not in ("added", "title", "artist", "year") or not kinds <= set(_ALBUM_TYPES):
        raise HTTPException(status_code=400, detail={"message": "Unknown sort or type.", "code": "bad_request"})
    albums = [a for a in ownership.library(account["id"]).albums.values() if (a.type or "album") in kinds]
    page = _paginate(_sorted_albums(albums, sort), offset, limit)
    page["items"] = albums_to_wire(page["items"])
    return page


@router.get("/albums/{album_id}")
@router.get("/library/albums/{album_id}")
def get_album(album_id: str, account: dict = Depends(require_user)):
    album = ownership.album(account, album_id)
    if not album:
        raise _not_found("Album")
    rows = _rows_of(album.songs)
    album_wire = album_to_wire(album)
    album_wire["tracks"] = tracks_to_wire(rows, _liked_set(account["id"]))
    album_wire["totalDuration"] = sum(t.get("duration") or 0 for t in rows)
    return album_wire


# ---------------------------------------------------------------------------
# Artists
# ---------------------------------------------------------------------------

def _listed_artists(cat: catalog.Catalog) -> list[catalog.Artist]:
    """Those who sing something; who only signs albums has a page and is not listed."""
    return sorted((a for a in cat.artists.values() if a.songs), key=lambda a: (-len(a.songs), fold(a.name), a.id))


@router.get("/library/artists")
def list_artists(
    offset: int = Query(0, ge=0),
    limit: int = Query(50, ge=1, le=200),
    account: dict = Depends(require_user),
):
    page = _paginate(_listed_artists(ownership.library(account["id"])), offset, limit)
    ensure_many([artist_entity(a.name) for a in page["items"]])
    page["items"] = [artist_to_wire(a.name, len(a.songs)) for a in page["items"]]
    return page


def _artist_tracks(artist: catalog.Artist) -> list[dict]:
    """Their songs, most played first. Plays don't rebuild the catalogue, so they are sorted again."""
    return sorted(_rows_of(artist.songs), key=lambda t: -(t.get("play_count") or 0))


@router.get("/artists/{artist_id}")
@router.get("/library/artists/{artist_id}")
async def get_artist(artist_id: str, account: dict = Depends(require_user)):
    cat, artist = await run_in_threadpool(ownership.artist, account, artist_id)
    if not artist:
        raise _not_found("Artist")
    ensure_many([artist_entity(artist.name)])
    return {
        "id": artist.id,
        "name": artist.name,
        "artwork": [],
        "image": await get_artist_image(artist.name),
        "topTracks": tracks_to_wire(_artist_tracks(artist)[:10], _liked_set(account["id"])),
        "trackCount": len(artist.songs),
        "albums": albums_to_wire([cat.albums[a] for a in artist.albums]),
        "appearsOn": albums_to_wire([cat.albums[a] for a in artist.appears_on]),
    }


@router.get("/artists/{artist_id}/tracks")
def list_artist_tracks(
    artist_id: str,
    offset: int = Query(0, ge=0),
    limit: int = Query(50, ge=1, le=BULK_LIMIT),
    account: dict = Depends(require_user),
):
    _, artist = ownership.artist(account, artist_id)
    if not artist:
        raise _not_found("Artist")
    page = _paginate(_artist_tracks(artist), offset, limit)
    page["items"] = tracks_to_wire(page["items"], _liked_set(account["id"]))
    return page


# ---------------------------------------------------------------------------
# Playlists
# ---------------------------------------------------------------------------

# GET /library/playlists and /playlists/{id} moved to routes_playlists.py
# (with the write API and ownership rules).


# ---------------------------------------------------------------------------
# Likes
# ---------------------------------------------------------------------------

@router.get("/library/liked")
def list_liked(
    offset: int = Query(0, ge=0),
    limit: int = Query(50, ge=1, le=200),
    account: dict = Depends(require_user),
):
    with connect() as conn:
        rows = conn.execute(
            "SELECT track_id FROM v1_likes WHERE user_id=? ORDER BY liked_at DESC",
            (account["id"],),
        ).fetchall()
    unseen = uploads.unseen()
    track_ids = [r["track_id"] for r in rows if r["track_id"] not in unseen]
    total = len(track_ids)
    page_ids = track_ids[offset : offset + limit]
    tracks = tracks_to_wire(_rows_of(page_ids), set(page_ids))
    return {"items": tracks, "offset": offset, "limit": limit, "total": total}


@router.put("/library/tracks/{track_id}", status_code=204)
@router.put("/tracks/{track_id}/liked", status_code=204)
async def like_track(track_id: str, account: dict = Depends(require_user)):
    if not nova_db.get_track(track_id):
        raise HTTPException(status_code=404, detail={"message": "Track not found.", "code": "not_found"})
    set_liked(account["id"], track_id, True)
    from fastapi import Response
    return Response(status_code=204)


@router.delete("/library/tracks/{track_id}", status_code=204)
@router.delete("/tracks/{track_id}/liked", status_code=204)
async def unlike_track(track_id: str, account: dict = Depends(require_user)):
    set_liked(account["id"], track_id, False)
    from fastapi import Response
    return Response(status_code=204)


# ---------------------------------------------------------------------------
# Played (scrobble)
# ---------------------------------------------------------------------------

class PlayedBody(BaseModel):
    playedSeconds: Optional[float] = 0
    at: Optional[str] = None
    # Optional client-generated id; a repeated (user, playId) is ignored.
    playId: Optional[str] = Field(default=None, min_length=8, max_length=64, pattern=r"^[A-Za-z0-9_-]+$")


def _play_time(at: Optional[str]) -> str:
    """Client-reported time of the listen (queued reports arrive late); never in the future."""
    now = datetime.now(timezone.utc)
    if at:
        try:
            d = datetime.fromisoformat(at.replace("Z", "+00:00"))
            if d.tzinfo is None:
                d = d.replace(tzinfo=timezone.utc)
            if d <= now:
                return d.astimezone(timezone.utc).isoformat()
        except ValueError:
            pass
    return now.isoformat()


@router.post("/tracks/{track_id}/played", status_code=204)
async def mark_played(
    track_id: str,
    body: PlayedBody,
    account: dict = Depends(require_user),
):
    if track_id.startswith("yt:"):
        # Streamed YouTube items are not library tracks: no history / stats / scrobble.
        from fastapi import Response
        return Response(status_code=204)
    if not nova_db.get_track(track_id):
        raise HTTPException(status_code=404, detail={"message": "Track not found.", "code": "not_found"})

    record_play(account["id"], track_id, _play_time(body.at), body.playedSeconds or 0, body.playId)
    from fastapi import Response
    return Response(status_code=204)
