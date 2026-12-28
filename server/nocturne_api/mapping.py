"""
Maps NOVA database rows (sqlite3.Row / dict) to Nocturne wire types.
Only call these after the v1_* tables exist (after db.migrate()).
"""
from __future__ import annotations

import hashlib
import os
import re
from typing import Optional

from . import catalog, config, sound, uploads
from .ids import Entity, _normalise, ensure_artist, ensure_many, artist_entity, album_entity, artist_id
from .signing import sign_art_urls

ART_SIZES = (300, 640)


# ---------------------------------------------------------------------------
# Artist string parsing
# ---------------------------------------------------------------------------

def _parse_artists(artist_str: Optional[str]) -> list[str]:
    """
    NOVA stores artists as a comma-joined string, sometimes with duplicates.
    Returns a deduplicated ordered list.
    """
    if not artist_str:
        return []
    seen: set[str] = set()
    result: list[str] = []
    for part in re.split(r"\s*,\s*", artist_str):
        part = part.strip()
        if part and part not in seen:
            seen.add(part)
            result.append(part)
    return result


def art_version(cover_path: Optional[str]) -> Optional[str]:
    """Short cache-busting token for a cover file: changes when path or mtime/size change."""
    if not cover_path:
        return None
    try:
        st = os.stat(cover_path)
    except (OSError, ValueError):
        return None
    raw = f"{cover_path}|{st.st_mtime_ns}|{st.st_size}".encode()
    return hashlib.sha1(raw).hexdigest()[:10]


def _art_images(track_id: str, cover_path: Optional[str]) -> list[dict]:
    v = art_version(cover_path)
    if v is None:  # no cover, or the file is gone
        return []
    return [
        {"url": url, "width": size, "height": size}
        for size, url in zip(ART_SIZES, sign_art_urls(track_id, ART_SIZES, v))
    ]


# ---------------------------------------------------------------------------
# Track mapping
# ---------------------------------------------------------------------------

def _album_row_entity(album: catalog.Album) -> Entity:
    return (album.id, "album", album.title.strip(), _normalise(album.artists[0] if album.artists else ""))


def _track_entities(row, song: catalog.Song, cat: catalog.Catalog) -> list[Entity]:
    entities = [artist_entity(n) for n in song.artists]
    album = cat.albums.get(song.album_id or "")
    if album:
        entities.append(_album_row_entity(album))
    elif song.album_id:  # not in the catalogue yet
        entities.append(album_entity(row["album"], song.artists[0] if song.artists else ""))
    return entities


def track_to_wire(row, liked: bool = False, cat: Optional[catalog.Catalog] = None) -> dict:
    """
    row: sqlite3.Row or dict with NOVA's tracks table columns.
    """
    cat = cat or catalog.current()
    song = cat.song(row)
    track_id = row["id"]
    album_str = row["album"] if "album" in row.keys() else None
    ensure_many(_track_entities(row, song, cat))

    wire = {
        "id": track_id,
        "title": row["title"] or "",
        "artists": [{"id": artist_id(n), "name": n} for n in song.artists],
        "album": {"id": song.album_id, "title": album_str} if album_str and song.album_id else None,
        "duration": row["duration"] or 0,
        "artwork": _art_images(track_id, row["cover_path"] if "cover_path" in row.keys() else None),
        "liked": liked,
    }
    # Only what is known.
    for name, value in (("trackNumber", song.number), ("discNumber", song.disc), ("year", song.year),
                        ("explicit", song.explicit), ("genres", list(song.genres) or None)):
        if value is not None:
            wire[name] = value
    heard = sound.current().wire.get(track_id)
    if heard:
        wire["sound"] = heard
    if uploads.is_closed(track_id):     # an upload that is not public: the apps don't offer to share it
        wire["upload"] = uploads.status_of(track_id)
    return wire


def tracks_to_wire(rows: list, liked_ids: set = frozenset()) -> list[dict]:
    """track_to_wire for a page of songs, creating the new artists and albums all at once."""
    cat = catalog.current()
    ensure_many([entity for row in rows for entity in _track_entities(row, cat.song(row), cat)])
    return [track_to_wire(row, liked=row["id"] in liked_ids, cat=cat) for row in rows]


# ---------------------------------------------------------------------------
# Album mapping
# ---------------------------------------------------------------------------

def _album_entities(album: catalog.Album) -> list[Entity]:
    return [_album_row_entity(album), *(artist_entity(n) for n in album.artists)]


def album_to_wire(album: catalog.Album) -> dict:
    ensure_many(_album_entities(album))
    obj: dict = {
        "id": album.id,
        "title": album.title,
        "artists": [{"id": artist_id(n), "name": n} for n in album.artists],
        "artwork": _art_images(album.art_id, album.cover_path),
        "trackCount": len(album.songs),
    }
    for name, value in (("type", album.type), ("year", album.year), ("totalTracks", album.total),
                        ("genres", list(album.genres) or None)):
        if value is not None:
            obj[name] = value
    return obj


def albums_to_wire(albums: list[catalog.Album]) -> list[dict]:
    """album_to_wire for a page of albums, creating the new artists and albums all at once."""
    ensure_many([entity for album in albums for entity in _album_entities(album)])
    return [album_to_wire(album) for album in albums]


# ---------------------------------------------------------------------------
# Artist mapping
# ---------------------------------------------------------------------------

def artist_to_wire(name: str, track_count: Optional[int] = None) -> dict:
    obj: dict = {
        "id": ensure_artist(name),
        "name": name,
        "artwork": [],
        "image": None,
    }
    return obj


# ---------------------------------------------------------------------------
# User mapping
# ---------------------------------------------------------------------------

def avatar_images(name: Optional[str]) -> list[dict]:
    from .signing import sign_avatar_url
    return [{"url": sign_avatar_url(name), "width": 512, "height": 512}] if name else []


def user_to_wire(row) -> dict:
    return {
        "id": row["id"],
        "username": row["username"] or "",
        "displayName": row["display_name"] or row["username"] or "",
        "role": row["role"] if "role" in row.keys() else "user",
        "mustChangePassword": bool(row["must_change_password"]) if "must_change_password" in row.keys() else False,
        "email": (row["email"] or None) if "email" in row.keys() else None,
        "avatar": avatar_images(row["avatar"]) if "avatar" in row.keys() else [],
        # Signed up by themselves and not trusted yet: listens and keeps playlists, adds or changes nothing shared.
        "limited": row["role"] != "admin" and not bool(row["trusted"]) if "trusted" in row.keys() else False,
    }


# ---------------------------------------------------------------------------
# Playlist mapping (NOVA playlists table)
# ---------------------------------------------------------------------------

def playlist_to_wire(row) -> dict:
    return {
        "id": row["id"],
        "name": row["name"] or "",
        "artwork": [],
        "trackCount": row["track_count"] if "track_count" in row.keys() else None,
    }
