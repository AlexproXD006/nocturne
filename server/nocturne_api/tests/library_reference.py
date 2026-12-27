"""
The library answers as they were computed before the speed rework: a literal copy of the
old id, signing, mapping and route code, used to check that nothing changed on the wire.
Which songs make up each album comes from the catalogue, which changed on purpose.
Read only (apart from the old ensure_*, which register entities as they always did).
"""
from __future__ import annotations

import hashlib
import os
from collections import Counter

import database as nova_db

from nocturne_api import catalog, config, playlists as pl, signing
from nocturne_api.db import connect
from nocturne_api.ids import _normalise, artist_id
from nocturne_api.mapping import _parse_artists
from nocturne_api.names import fold


def ensure_artist(name):
    aid = artist_id(name)
    key = _normalise(name)
    with connect() as conn:
        conn.execute(
            "INSERT OR IGNORE INTO v1_entities(id, kind, name, artist_key) VALUES (?,?,?,?)",
            (aid, "artist", name.strip(), key),
        )
    return aid


def ensure_album(album_key, title, artist):
    with connect() as conn:
        conn.execute(
            "INSERT OR IGNORE INTO v1_entities(id, kind, name, artist_key) VALUES (?,?,?,?)",
            (album_key, "album", title.strip(), _normalise(artist)),
        )
    return album_key


def lookup_entity(entity_id):
    with connect() as conn:
        row = conn.execute(
            "SELECT id, kind, name, artist_key FROM v1_entities WHERE id=?", (entity_id,)
        ).fetchone()
    return dict(row) if row else None


def sign_art_url(track_id, size=None, version=None):
    exp = signing._stable_art_exp()
    path = f"/v1/media/art/{track_id}"
    query = []
    if size:
        query.append(f"s={size}")
    if version:
        query.append(f"v={version}")
    sig = signing._sign(config.MEDIA_SECRET, path, exp)
    query += [f"sig={sig}", f"exp={exp}"]
    return f"{config.PUBLIC_URL}{path}?{'&'.join(query)}"


def art_version(cover_path):
    if not cover_path:
        return None
    try:
        st = os.stat(cover_path)
    except OSError:
        return None
    raw = f"{cover_path}|{st.st_mtime_ns}|{st.st_size}".encode()
    return hashlib.sha1(raw).hexdigest()[:10]


def _art_images(track_id, cover_path):
    if not cover_path or not os.path.exists(cover_path):
        return []
    v = art_version(cover_path)
    return [
        {"url": sign_art_url(track_id, 300, v), "width": 300, "height": 300},
        {"url": sign_art_url(track_id, 640, v), "width": 640, "height": 640},
    ]


def track_to_wire(row, liked=False):
    track_id = row["id"]
    artist_str = row["artist"] if "artist" in row.keys() else None
    album_str = row["album"] if "album" in row.keys() else None
    album_ref = None
    if album_str:
        # Which songs make up an album is the catalogue's call (test_catalog.py).
        album = catalog.current().albums[catalog.current().song(row).album_id]
        al_id = ensure_album(album.id, album.title, album.artists[0] if album.artists else "")
        album_ref = {"id": al_id, "title": album_str}
    return {
        "id": track_id,
        "title": row["title"] or "",
        "artists": [{"id": ensure_artist(n), "name": n} for n in _parse_artists(artist_str)],
        "album": album_ref,
        "duration": row["duration"] or 0,
        "artwork": _art_images(track_id, row["cover_path"] if "cover_path" in row.keys() else None),
        "liked": liked,
    }


def album_to_wire(album):
    for name in album.artists:
        ensure_artist(name)
    ensure_album(album.id, album.title, album.artists[0] if album.artists else "")
    artwork = []
    if album.cover_path and os.path.exists(album.cover_path):
        v = art_version(album.cover_path)
        artwork = [
            {"url": sign_art_url(album.art_id, 300, v), "width": 300, "height": 300},
            {"url": sign_art_url(album.art_id, 640, v), "width": 640, "height": 640},
        ]
    obj = {
        "id": album.id,
        "title": album.title,
        "artists": [{"id": ensure_artist(n), "name": n} for n in album.artists],
        "artwork": artwork,
        "trackCount": len(album.songs),
    }
    if album.type:
        obj["type"] = album.type
    return obj


def artist_to_wire(name):
    return {"id": ensure_artist(name), "name": name, "artwork": [], "image": None}


def _liked_set(user_id):
    with connect() as conn:
        rows = conn.execute("SELECT track_id FROM v1_likes WHERE user_id=?", (user_id,)).fetchall()
    return {r["track_id"] for r in rows}


def _paginate(items, offset, limit):
    total = len(items)
    page = items[offset : offset + limit]
    return {"items": page, "offset": offset, "limit": limit, "total": total}


def list_library_tracks(account, offset, limit):
    with connect() as conn:
        rows = conn.execute(
            "SELECT track_id FROM v1_likes WHERE user_id=? ORDER BY liked_at DESC",
            (account["id"],),
        ).fetchall()
    track_ids = [r["track_id"] for r in rows]
    total = len(track_ids)
    tracks = []
    for tid in track_ids[offset : offset + limit]:
        t = nova_db.get_track(tid)
        if t:
            tracks.append(track_to_wire(t, liked=True))
    return {"items": tracks, "offset": offset, "limit": limit, "total": total}


def list_all_songs(account, offset, limit):
    liked_set = _liked_set(account["id"])
    conn = nova_db.connect()
    try:
        rows = conn.execute("SELECT * FROM tracks ORDER BY title COLLATE NOCASE").fetchall()
    finally:
        conn.close()
    tracks = [
        track_to_wire(t, liked=t["id"] in liked_set)
        for t in (dict(row) for row in rows)
    ]
    return _paginate(tracks, offset, limit)


def list_albums(account, offset, limit):
    albums = sorted(catalog.current().albums.values(), key=lambda a: a.id)
    albums.sort(key=lambda a: a.added_at, reverse=True)
    page = _paginate(albums, offset, limit)
    page["items"] = [album_to_wire(a) for a in page["items"]]
    return page


def get_album(account, wanted_id):
    album = catalog.current().albums[wanted_id]
    liked = _liked_set(account["id"])
    tracks_rows = [nova_db.get_track(t) for t in album.songs]
    album_wire = album_to_wire(album)
    album_wire["tracks"] = [track_to_wire(t, liked=t["id"] in liked) for t in tracks_rows]
    album_wire["totalDuration"] = sum(t.get("duration") or 0 for t in tracks_rows)
    return album_wire


def _songs_by_artist():
    """artist id -> (spellings, rows), counted straight from the library."""
    conn = nova_db.connect()
    try:
        rows = [dict(r) for r in conn.execute("SELECT * FROM tracks")]
    finally:
        conn.close()
    rows.sort(key=lambda r: (fold(r["title"]), r["id"]))
    out = {}
    for row in rows:
        for name in _parse_artists(row["artist"]):
            spellings, songs = out.setdefault(artist_id(name), ([], []))
            spellings.append(name)
            if not songs or songs[-1] is not row:
                songs.append(row)
    return {aid: (Counter(names).most_common(1)[0][0], songs) for aid, (names, songs) in out.items()}


def list_artists(account, offset, limit):
    found = sorted(_songs_by_artist().items(), key=lambda x: (-len(x[1][1]), fold(x[1][0]), x[0]))
    page = _paginate(found, offset, limit)
    page["items"] = [artist_to_wire(name) for _, (name, _) in page["items"]]
    return page


def get_artist(account, wanted_id):
    """Without the artist photo (the test stubs the lookup)."""
    name, rows = _songs_by_artist()[wanted_id]
    ensure_artist(name)
    liked = _liked_set(account["id"])
    cat = catalog.current()
    artist = cat.artists[wanted_id]
    top_tracks = sorted(rows, key=lambda t: (-(t.get("play_count") or 0), fold(t["title"]), t["id"]))[:10]
    return {
        "id": wanted_id,
        "name": name,
        "artwork": [],
        "image": None,
        "topTracks": [track_to_wire(t, liked=t["id"] in liked) for t in top_tracks],
        "trackCount": len(rows),
        "albums": [album_to_wire(cat.albums[a]) for a in artist.albums],
        "appearsOn": [album_to_wire(cat.albums[a]) for a in artist.appears_on],
    }


def _artwork(covers):
    images = []
    used = 0
    for tid, cover in covers:
        imgs = _art_images(tid, cover)
        if not imgs:
            continue
        images.extend(imgs if used == 0 else imgs[:1])
        used += 1
        if used >= pl.ARTWORK_COVERS:
            break
    return images


def playlist_detail(account, playlist_id):
    row = nova_db.get_playlist(playlist_id)
    meta = pl.get_meta(playlist_id)
    summary = pl._summaries([row["id"]])[row["id"]]
    owner = pl.owner_of(meta)
    obj = {
        "id": row["id"],
        "name": row.get("name") or "",
        "artwork": _artwork(summary["covers"]),
        "trackCount": summary["count"],
        "editable": pl.can_edit(account, meta),
        "manageable": pl.can_manage(account, meta),   # new in 2.1, like the role
        "role": "owner" if owner and owner == account["id"] else "viewer",
    }
    desc = (meta or {}).get("description")
    if desc:
        obj["description"] = desc
    if obj["editable"]:
        token = pl.share_tokens([row["id"]]).get(row["id"])
        obj["public"] = token is not None
        if token:
            obj["shareUrl"] = f"{config.PUBLIC_URL}/lista/{token}"
    if owner:
        obj["owner"] = {"id": owner, "name": pl._account_names([owner]).get(owner, "")}
    liked = _liked_set(account["id"])
    if pl.owner_of(meta) == account["id"]:
        obj["onProfile"] = False   # new in 2.0: this playlist is not on the owner's profile
        obj["open"] = False        # new in 2.1: nor open to every account
    tracks = nova_db.get_playlist_tracks(playlist_id)
    added = {e: at for e, _, at in pl.playlist_entries_full(playlist_id)}
    obj["tracks"] = [dict(track_to_wire(t, liked=t["id"] in liked), entryId=t["entry_id"],
                          **({"addedAt": added[t["entry_id"]]} if added.get(t["entry_id"]) else {})) for t in tracks]
    obj["trackCount"] = len(tracks)
    return obj
