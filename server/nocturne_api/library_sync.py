"""
The whole library in one answer, for the apps' local copy (GET /v1/library/sync).

The version has two halves, "<library>~<likes>", so that asking "has anything changed?" costs
next to nothing and only the half that moved is downloaded again.
"""
from __future__ import annotations

import hashlib
import time

import database as nova_db

from . import catalog, ownership, uploads
from .db import connect
from .ids import artist_entity, ensure_many
from .mapping import albums_to_wire, artist_to_wire, tracks_to_wire
from .routes_library import _ALBUM_TYPES, _listed_artists, _sorted_albums

FORMAT = 1  # raise it to make every app download the library again
MAX_TRACKS = 20_000
# Cover signatures last 7 days: the copy is renewed before the ones it holds expire.
_ART_PERIOD = 5 * 86400


def _digest(*parts: object) -> str:
    return hashlib.sha1("|".join(map(str, parts)).encode()).hexdigest()[:16]


def _likes(account_id: str) -> tuple[str, list[str]]:
    """The likes half of the version, and the liked ids, most recent first."""
    with connect() as conn:
        rows = conn.execute(
            "SELECT track_id, liked_at FROM v1_likes WHERE user_id=? ORDER BY liked_at DESC, track_id",
            (account_id,),
        ).fetchall()
    closed = uploads.closed_to(account_id)
    ids = [r["track_id"] for r in rows if r["track_id"] not in closed]
    latest = rows[0]["liked_at"] if rows else ""
    return _digest(account_id, len(ids), latest, *sorted(ids)), ids


def _tracks(account_id: str) -> list[dict]:
    with connect() as conn:
        plays = dict(conn.execute(
            "SELECT track_id, COUNT(*) FROM v1_plays WHERE user_id=? GROUP BY track_id", (account_id,)))
    conn = nova_db.connect()
    try:
        rows = [dict(r) for r in conn.execute("SELECT * FROM tracks ORDER BY title COLLATE NOCASE, rowid")]
    finally:
        conn.close()
    rows = ownership.only_mine(account_id, rows)
    tracks = tracks_to_wire(rows)  # `liked` stays false: the truth is the `liked` list
    for row, track in zip(rows, tracks):
        track["addedAt"] = row["added_at"] or ""
        track["plays"] = plays.get(row["id"], 0)
    return tracks


def _albums(cat: catalog.Catalog) -> list[dict]:
    albums = _sorted_albums([a for a in cat.albums.values() if (a.type or "album") in _ALBUM_TYPES], "added")
    wire = albums_to_wire(albums)
    for album, obj in zip(albums, wire):
        obj["addedAt"] = album.added_at
    return wire


def _artists(cat: catalog.Catalog) -> list[dict]:
    artists = _listed_artists(cat)
    ensure_many([artist_entity(a.name) for a in artists])
    return [
        {**artist_to_wire(a.name, len(a.songs)), "trackCount": len(a.songs),
         "albums": list(a.albums), "appearsOn": list(a.appears_on)}
        for a in artists
    ]


def answer(account_id: str, have: str) -> dict:
    """What this account is missing, given the version it already has."""
    # The version is read before the data: a change that lands meanwhile is downloaded next time.
    library = _digest(FORMAT, nova_db.library_version(), int(time.time()) // _ART_PERIOD,
                      *filter(None, [ownership.digest(account_id)]))
    likes, liked = _likes(account_id)
    body: dict = {"version": f"{library}~{likes}"}

    conn = nova_db.connect()
    try:
        total = conn.execute("SELECT COUNT(*) FROM tracks").fetchone()[0]
    finally:
        conn.close()
    if total - len(ownership.hidden_from(account_id) - uploads.unseen()) > MAX_TRACKS:      # those were not counted
        body["tooBig"] = True
        return body

    parts = have.split("~")
    had_library, had_likes = parts if len(parts) == 2 else ("", "")
    if had_library != library:
        cat = ownership.library(account_id)
        body.update(tracks=_tracks(account_id), albums=_albums(cat), artists=_artists(cat))
    if had_likes != likes:
        body["liked"] = liked
    return body
