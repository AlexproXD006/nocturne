"""
/rest/<name>[.view]: one dispatcher for the whole OpenSubsonic API.

A handler takes a `Call` and returns the body of the answer (a dict) or, for audio and images, a Response.
"""
from __future__ import annotations

import hashlib
import inspect
import json
import logging
import random
import time
from datetime import datetime, timezone
from typing import Callable, Optional
from urllib.parse import parse_qsl, quote

from fastapi import HTTPException, Request, Response
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import FileResponse

import database as nova_db

from .. import (autoplay, avatars, media, playlist_access, playlists as pl, routes_youtube, search_index,
                smart_playlists as smart, uploads, youtube as yt)
from ..artist_images import get_artist_image
from ..db import connect
from ..diagnostics import note_failure
from ..lyrics_translate import lines_from_payload
from ..names import fold
from ..routes_library import record_play, set_liked, _play_time
from ..routes_playlists import _clean_description, _clean_ids, _clean_name, _load
from ..social import public_name
from . import online
from .answer import SubsonicError, render
from .auth import authenticate
from .shape import IGNORED_ARTICLES, ROOT_ID, ROOT_NAME, Library

logger = logging.getLogger("nocturne.subsonic")

MAX_FORM_BYTES = 1024 * 1024
MAX_PAGE = 500
EXTENSIONS = ("apiKeyAuthentication", "formPost", "songLyrics")


class Call:
    def __init__(self, request: Request, params: dict[str, list[str]], account: Optional[dict]):
        self.request = request
        self.params = params
        self.account = account

    def get(self, name: str) -> Optional[str]:
        values = self.params.get(name)
        return values[0] if values else None

    def all(self, name: str) -> list[str]:
        return self.params.get(name, [])

    def required(self, name: str) -> str:
        value = self.get(name)
        if value is None:
            raise SubsonicError(10, f"Required parameter is missing: {name}.")
        return value

    def number(self, name: str, default: Optional[int] = None, maximum: Optional[int] = None) -> int:
        """A count, offset or year: never negative. Without a default it is required."""
        raw = self.get(name)
        if raw is None and default is not None:
            return default
        try:
            value = max(0, int(self.required(name)))
        except ValueError:
            raise SubsonicError(0, f"Invalid value for {name}.") from None
        return value if maximum is None else min(value, maximum)

    def library(self) -> Library:
        return Library(self.account)


def _not_found(what: str) -> SubsonicError:
    return SubsonicError(70, f"{what} not found.")


def _track(lib: Library, track_id: str) -> dict:
    row = lib.rows.get(track_id)
    if not row:
        raise _not_found("Song")
    return row


def _album(lib: Library, album_id: str):
    album = lib.album(album_id)
    if not album:
        raise _not_found("Album")
    return album


def _artist(lib: Library, artist_id: str):
    artist = lib.artist(artist_id)
    if not artist:
        raise _not_found("Artist")
    return artist


# ── system ──────────────────────────────────────────────────────────────────

def ping(call: Call) -> dict:
    return {}


def get_license(call: Call) -> dict:
    return {"license": {"valid": True}}


def get_extensions(call: Call) -> dict:
    return {"openSubsonicExtensions": [{"name": name, "versions": [1]} for name in EXTENSIONS]}


def token_info(call: Call) -> dict:
    return {"tokenInfo": {"username": call.account["username"]}}


def _own_username(call: Call) -> str:
    own = call.account["username"]
    asked = call.get("username")
    if asked is not None and asked.casefold() != own.casefold():
        raise SubsonicError(50, "You can only ask about your own account.")
    return own


def get_user(call: Call) -> dict:
    roles = {name: False for name in (
        "adminRole", "settingsRole", "uploadRole", "coverArtRole", "commentRole", "podcastRole",
        "jukeboxRole", "shareRole", "videoConversionRole")}
    roles.update(dict.fromkeys(("downloadRole", "playlistRole", "streamRole"), True))
    return {"user": {"username": _own_username(call), "scrobblingEnabled": True, **roles,
                     "folder": [int(ROOT_ID)]}}


def scan_status(call: Call) -> dict:
    return {"scanStatus": {"scanning": False, "count": len(call.library().mine)}}


def get_avatar(call: Call) -> Response:
    _own_username(call)
    name = call.account.get("avatar")
    path = avatars._dir() / name if name else None
    if not path or not path.is_file():
        raise _not_found("Avatar")
    return FileResponse(path, media_type="image/jpeg", headers={"Cache-Control": "private, max-age=3600"})


# ── browsing ────────────────────────────────────────────────────────────────

def get_music_folders(call: Call) -> dict:
    return {"musicFolders": {"musicFolder": [{"id": int(ROOT_ID), "name": ROOT_NAME}]}}


def get_indexes(call: Call) -> dict:
    lib = call.library()
    return {"indexes": {
        "ignoredArticles": IGNORED_ARTICLES,
        "lastModified": int(time.time() * 1000),  # apps then always take the list again
        "index": lib.index(lib.artist_id3),
    }}


def get_artists(call: Call) -> dict:
    lib = call.library()
    return {"artists": {"ignoredArticles": IGNORED_ARTICLES, "index": lib.index(lib.artist_id3)}}


def _artist_folder(lib: Library, artist) -> dict:
    return {"id": artist.id, "parent": ROOT_ID, "isDir": True, "title": artist.name,
            "artist": artist.name, "coverArt": lib.artist_art(artist)}


def get_music_directory(call: Call) -> dict:
    lib = call.library()
    wanted = call.required("id")
    if wanted == ROOT_ID:
        children = [_artist_folder(lib, a) for group in lib.index(lambda a: a) for a in group["artist"]]
        return {"directory": {"id": ROOT_ID, "name": ROOT_NAME, "child": children}}
    artist = lib.artist(wanted)
    if artist:
        own, guest = lib.albums_of(artist)
        return {"directory": {"id": artist.id, "parent": ROOT_ID, "name": artist.name,
                              "child": [lib.album_dir(a) for a in own + guest]}}
    album = lib.album(wanted)
    if not album:
        raise _not_found("Directory")
    return {"directory": {"id": album.id, "parent": lib.album_dir(album)["parent"], "name": album.title,
                          "child": lib.songs(album.songs)}}


def get_artist(call: Call) -> dict:
    lib = call.library()
    artist = _artist(lib, call.required("id"))
    own, guest = lib.albums_of(artist)
    return {"artist": {**lib.artist_id3(artist), "album": [lib.album_id3(a) for a in own + guest]}}


def get_album(call: Call) -> dict:
    lib = call.library()
    album = _album(lib, call.required("id"))
    return {"album": {**lib.album_id3(album), "song": lib.songs(album.songs)}}


async def get_song(call: Call) -> dict:
    track_id = call.required("id")
    if video := online.video_of(track_id):
        saved = await online.owned(video)
        if not saved:
            return {"song": await online.song(call.account, video)}
        track_id = saved
    lib = await run_in_threadpool(call.library)
    _track(lib, track_id)
    return {"song": lib.song(track_id)}


def get_genres(call: Call) -> dict:
    lib = call.library()
    albums = lib.genre_album_counts
    return {"genres": {"genre": [
        {"value": name, "songCount": count, "albumCount": albums[name]}
        for name, count in sorted(lib.cat.genres.items(), key=lambda x: (-x[1], fold(x[0]), x[0]))]}}


async def _artist_info(call: Call, key: str) -> dict:
    wanted = call.required("id")

    def name_of() -> str:
        lib = call.library()
        artist = lib.artist(wanted)
        if artist:
            return artist.name
        # The older call also takes an album or a song.
        album = lib.album(wanted) or (lib.album_of(wanted) if wanted in lib.rows else None)
        if not album or not album.artists:
            raise _not_found("Artist")
        return album.artists[0]

    image = await get_artist_image(await run_in_threadpool(name_of))
    urls = dict.fromkeys(("smallImageUrl", "mediumImageUrl", "largeImageUrl"), image)
    return {key: urls}


async def get_artist_info(call: Call) -> dict:
    return await _artist_info(call, "artistInfo")


async def get_artist_info2(call: Call) -> dict:
    return await _artist_info(call, "artistInfo2")


def get_album_info(call: Call) -> dict:
    lib = call.library()
    wanted = call.required("id")
    if wanted not in lib.rows:
        _album(lib, wanted)
    return {"albumInfo": {}}


# ── lists ───────────────────────────────────────────────────────────────────

def _album_list(call: Call, lib: Library) -> list:
    kind = call.required("type")
    albums = sorted(lib.albums.values(), key=lambda a: a.id)  # ties always in the same order

    def by_artist(a) -> tuple[str, str]:
        return fold(a.artists[0] if a.artists else ""), fold(a.title)

    if kind == "random":
        random.shuffle(albums)
    elif kind == "newest":
        albums.sort(key=lambda a: a.added_at, reverse=True)
    elif kind == "alphabeticalByName":
        albums.sort(key=lambda a: fold(a.title))
    elif kind == "alphabeticalByArtist":
        albums.sort(key=by_artist)
    elif kind in ("frequent", "recent"):
        which = 0 if kind == "frequent" else 1
        heard = {a.id: lib.album_plays(a) for a in albums}
        albums = sorted((a for a in albums if heard[a.id][0]), key=lambda a: heard[a.id][which], reverse=True)
    elif kind == "byYear":
        first, last = call.number("fromYear"), call.number("toYear")
        low, high = sorted((first, last))
        albums = [a for a in albums if a.year and low <= a.year <= high]
        albums.sort(key=lambda a: (a.year, fold(a.title)), reverse=first > last)
    elif kind == "byGenre":
        genre = call.required("genre").casefold()
        albums = [a for a in albums if any(g.casefold() == genre for g in lib.album_genres(a))]
        albums.sort(key=by_artist)
    elif kind in ("starred", "highest"):  # only songs are liked, nothing is rated
        albums = []
    else:
        raise SubsonicError(0, "Unknown list type.")
    offset = call.number("offset", 0)
    return albums[offset : offset + call.number("size", 10, MAX_PAGE)]


def get_album_list(call: Call) -> dict:
    lib = call.library()
    return {"albumList": {"album": [lib.album_dir(a) for a in _album_list(call, lib)]}}


def get_album_list2(call: Call) -> dict:
    lib = call.library()
    return {"albumList2": {"album": [lib.album_id3(a) for a in _album_list(call, lib)]}}


def _has_genre(lib: Library, track_id: str, genre: str) -> bool:
    wanted = genre.casefold()
    return any(g.casefold() == wanted for g in lib.cat.song(lib.rows[track_id]).genres)


def get_random_songs(call: Call) -> dict:
    lib = call.library()
    ids = list(lib.mine)
    genre = call.get("genre")
    if genre:
        ids = [t for t in ids if _has_genre(lib, t, genre)]
    if call.get("fromYear") is not None or call.get("toYear") is not None:
        low, high = call.number("fromYear", 0), call.number("toYear", 9999)
        ids = [t for t in ids if low <= (lib.cat.song(lib.rows[t]).year or -1) <= high]
    picked = random.sample(ids, min(len(ids), call.number("size", 10, MAX_PAGE)))
    return {"randomSongs": {"song": lib.songs(picked)}}


def get_songs_by_genre(call: Call) -> dict:
    lib = call.library()
    genre = call.required("genre")
    ids = sorted((t for t in lib.mine if _has_genre(lib, t, genre)), key=lib.title_order)
    offset = call.number("offset", 0)
    return {"songsByGenre": {"song": lib.songs(ids[offset : offset + call.number("count", 10, MAX_PAGE)])}}


def _starred(call: Call, key: str) -> dict:
    lib = call.library()
    return {key: {"artist": [], "album": [], "song": lib.songs(lib.likes)}}


def get_starred(call: Call) -> dict:
    return _starred(call, "starred")


def get_starred2(call: Call) -> dict:
    return _starred(call, "starred2")


def _most_played_first(lib: Library, track_ids) -> list[str]:
    return sorted((t for t in track_ids if t in lib.rows), key=lambda t: -(lib.rows[t]["play_count"] or 0))


def get_top_songs(call: Call) -> dict:
    lib = call.library()
    name = call.required("artist").casefold()
    artist = next((a for a in lib.cat.artists.values() if a.name.casefold() == name), None)
    ids = _most_played_first(lib, artist.songs) if artist else []
    return {"topSongs": {"song": lib.songs(ids[: call.number("count", 50, MAX_PAGE)])}}


def _similar(call: Call, key: str) -> dict:
    lib = call.library()
    wanted = call.required("id")
    if wanted not in lib.rows:
        artist = lib.artist(wanted)
        songs = _most_played_first(lib, artist.songs) if artist else list(_album(lib, wanted).songs)
        wanted = songs[0] if songs else wanted
    found = autoplay.similar_tracks(call.account, wanted, call.number("count", 50, MAX_PAGE), set())
    if found is None:
        raise _not_found("Song")
    return {key: {"song": lib.songs(r["id"] for r in found[1])}}


def get_similar_songs(call: Call) -> dict:
    return _similar(call, "similarSongs")


def get_similar_songs2(call: Call) -> dict:
    return _similar(call, "similarSongs2")


def get_now_playing(call: Call) -> dict:
    return {"nowPlaying": {"entry": []}}


# ── search ──────────────────────────────────────────────────────────────────

def _search(call: Call, lib: Library) -> tuple[list, list, list]:
    """(artists, albums, songs), each its own page. No words at all means the whole library."""
    query = call.required("query").strip()
    if query in ("", '""'):
        artists = sorted(lib.cat.artists.values(), key=lambda a: (fold(a.name), a.id))
        albums = sorted(lib.albums.values(), key=lambda a: (fold(a.title), a.id))
        songs = sorted(lib.mine, key=lib.title_order)
    else:
        index = search_index.library_index()
        plays = {t: n for t, (n, _) in lib.plays.items()}
        hits = (search_index.within(index.search(query, plays), lib.cat)
                or search_index.within(index.search(query, plays, allow_miss=True), lib.cat))
        artists = [a for h in hits if h.doc.kind == "artist" and (a := lib.artist(h.doc.id))]
        albums = [a for h in hits if h.doc.kind == "album" and (a := lib.album(h.doc.data))]
        songs = [h.doc.id for h in hits if h.doc.kind == "track" and h.doc.id in lib.rows]

    def page(items: list, kind: str) -> list:
        offset = call.number(f"{kind}Offset", 0)
        return items[offset : offset + call.number(f"{kind}Count", 20)]

    return page(artists, "artist"), page(albums, "album"), page(songs, "song")


async def _songs_found(call: Call, lib: Library, ids: list[str]) -> list[dict]:
    """The songs of the library and, behind them on the first page, those of YouTube."""
    songs = await run_in_threadpool(lib.songs, ids)
    if call.number("songOffset", 0):
        return songs
    room = call.number("songCount", 20) - len(songs)
    return songs + await online.find(call.account, lib, call.required("query"), songs, room)


async def search2(call: Call) -> dict:
    lib = await run_in_threadpool(call.library)
    artists, albums, songs = await run_in_threadpool(_search, call, lib)
    return {"searchResult2": {"artist": [{"id": a.id, "name": a.name} for a in artists],
                              "album": [lib.album_dir(a) for a in albums],
                              "song": await _songs_found(call, lib, songs)}}


async def search3(call: Call) -> dict:
    lib = await run_in_threadpool(call.library)
    artists, albums, songs = await run_in_threadpool(_search, call, lib)
    return {"searchResult3": {"artist": [lib.artist_id3(a) for a in artists],
                              "album": [lib.album_id3(a) for a in albums],
                              "song": await _songs_found(call, lib, songs)}}


# ── playlists ───────────────────────────────────────────────────────────────

def _smart_rows(call: Call) -> list[tuple[dict, dict]]:
    """The smart playlists of the account as playlists.visible_rows gives the others. They fill
    themselves, so they always say they have just changed: apps then take the songs again."""
    now = datetime.now(timezone.utc).isoformat()
    return [(row, {**row, "updated_at": now}) for row in smart.rows(call.account["id"])]


def _playlist_songs(call: Call, playlist_id: str) -> list[str]:
    """Song ids of a playlist this account may see, or the error."""
    if smart.is_smart(playlist_id):
        row = smart.get(playlist_id, call.account["id"])
        if not row:
            raise _not_found("Playlist")
        return smart.track_ids(call.account["id"], [row])[playlist_id]
    _load(playlist_id, call.account)
    return pl.playlist_track_ids(playlist_id)


def _playlists_wire(call: Call, lib: Library, rows: list[tuple[dict, Optional[dict]]],
                    with_songs: bool = False) -> list[dict]:
    with connect() as conn:
        names = {r["id"]: public_name(r) for r in conn.execute("SELECT id, username, display_name FROM v1_accounts")}
    names[call.account["id"]] = call.account["username"]   # the login name is only for its owner
    shares = pl.share_tokens(r["id"] for r, _ in rows)
    editing = playlist_access.editing_ids(call.account["id"])
    filled = smart.track_ids(call.account["id"], [r for r, _ in rows if smart.is_smart(r["id"])])
    out = []
    for row, meta in rows:
        ids = filled[row["id"]] if row["id"] in filled else pl.playlist_track_ids(row["id"])
        songs = [t for t in ids if t in lib.rows]
        owner = pl.owner_of(meta)
        editable = row["id"] not in filled and pl.can_edit(call.account, meta, editing)
        created = (meta or {}).get("created_at") or row.get("created_at") or ""
        cover = next((t for t in songs if lib.rows[t]["cover_path"]), None)
        wire = {
            "id": row["id"],
            "name": row.get("name") or "",
            "comment": (meta or {}).get("description"),
            "owner": names.get(owner) or None,
            "public": row["id"] in shares and pl.can_manage(call.account, meta),
            "songCount": len(songs),
            "duration": sum(lib.rows[t]["duration"] or 0 for t in songs),
            "created": created,
            "changed": (meta or {}).get("updated_at") or created,
            "coverArt": lib.cover_art(cover, lib.rows[cover]["cover_path"]) if cover else None,
            "readonly": not editable,
        }
        if with_songs:
            wire["entry"] = lib.songs(songs)
        out.append(wire)
    return out


def get_playlists(call: Call) -> dict:
    _own_username(call)
    rows = pl.visible_rows(call.account) + _smart_rows(call)
    return {"playlists": {"playlist": _playlists_wire(call, call.library(), rows)}}


def _playlist_answer(call: Call, playlist_id: str) -> dict:
    rows = [(nova_db.get_playlist(playlist_id), pl.get_meta(playlist_id))]
    return {"playlist": _playlists_wire(call, call.library(), rows, with_songs=True)[0]}


def get_playlist(call: Call) -> dict:
    playlist_id = call.required("id")
    if smart.is_smart(playlist_id):
        rows = [item for item in _smart_rows(call) if item[0]["id"] == playlist_id]
        if not rows:
            raise _not_found("Playlist")
        return {"playlist": _playlists_wire(call, call.library(), rows, with_songs=True)[0]}
    _load(playlist_id, call.account)
    return _playlist_answer(call, playlist_id)


def _load_to_change(call: Call, playlist_id: str) -> None:
    """Apps send the name and the comment along with the songs: whoever may only change the songs is refused when
    they are not the ones it has."""
    row, meta = _load(playlist_id, call.account, edit=True)
    name, comment = call.get("name"), call.get("comment")
    if ((name is not None and name.strip() != row["name"])
            or (comment is not None and comment.strip() != ((meta or {}).get("description") or ""))):
        _load(playlist_id, call.account, manage=True)


def _create_playlist(call: Call) -> dict:
    songs = _clean_ids(call.all("songId"), required=False, field="songId")
    playlist_id = call.get("playlistId")
    name = call.get("name")
    if playlist_id is None:
        playlist_id = pl.create(_clean_name(call.required("name")), call.account["id"])["id"]
    else:
        _load_to_change(call, playlist_id)
        if name is not None:
            pl.rename(playlist_id, _clean_name(name))
    pl.replace_tracks(playlist_id, songs, by=call.account["id"])
    pl.touch(playlist_id)
    return _playlist_answer(call, playlist_id)


async def create_playlist(call: Call) -> dict:
    ids = call.all("songId")
    if not any(map(online.video_of, ids)):
        return await run_in_threadpool(_create_playlist, call)
    playlist_id = call.get("playlistId")
    new = playlist_id is None
    if new:  # it has to exist before the songs, for those that arrive late
        call.params["songId"] = []
        playlist_id = (await run_in_threadpool(_create_playlist, call))["playlist"]["id"]
        call.params["playlistId"] = [playlist_id]
    else:
        await run_in_threadpool(_load_to_change, call, playlist_id)
    try:
        call.params["songId"] = await online.own(call.account, ids, online.add_late(call.account, playlist_id))
    except Exception:
        if new:
            await run_in_threadpool(pl.delete, playlist_id)
        raise
    return await run_in_threadpool(_create_playlist, call)


async def update_playlist(call: Call) -> dict:
    ids = call.all("songIdToAdd")
    if any(map(online.video_of, ids)):
        playlist_id = call.required("playlistId")
        await run_in_threadpool(_load_to_change, call, playlist_id)
        call.params["songIdToAdd"] = await online.own(call.account, ids, online.add_late(call.account, playlist_id))
    return await run_in_threadpool(_update_playlist, call)


def _update_playlist(call: Call) -> dict:
    """`public` is ignored: nothing is published from here."""
    playlist_id = call.required("playlistId")
    _load_to_change(call, playlist_id)
    added = _clean_ids(call.all("songIdToAdd"), required=False, field="songIdToAdd")
    try:
        removed = {int(i) for i in call.all("songIndexToRemove")}
    except ValueError:
        raise SubsonicError(0, "Invalid value for songIndexToRemove.") from None
    name, comment = call.get("name"), call.get("comment")
    name = None if name is None else _clean_name(name)
    comment = _clean_description(comment)
    if name is not None:
        pl.rename(playlist_id, name)
    if comment is not None:
        pl._upsert_meta(playlist_id, description=comment or None, set_description=True)
    # Positions are those of the list as the app knows it, before adding.
    for position, (entry_id, _) in enumerate(pl.playlist_entries(playlist_id)):
        if position in removed:
            pl.remove_entry(playlist_id, entry_id)
    pl.append_tracks(playlist_id, added, allow_duplicates=True, by=call.account["id"])
    pl.touch(playlist_id)
    return {}


def delete_playlist(call: Call) -> dict:
    playlist_id = call.required("id")
    _load(playlist_id, call.account, manage=True)
    pl.delete(playlist_id)
    return {}


# ── media (listening here never counts as a play: apps report it with scrobble) ──

def _audio(call: Call) -> tuple[dict, Response]:
    row = nova_db.get_track(call.required("id"))
    if not row:
        raise _not_found("Song")
    return row, media.audio_file_response(row, call.request.headers.get("range"))


async def _online_audio(call: Call) -> Optional[Response]:
    """The audio of a song of YouTube that is not in the library; one that is gets played from there."""
    video = online.video_of(call.required("id"))
    if not video:
        return None
    saved = await online.owned(video)
    if not saved:
        return await online.audio(call.account, video, call.request)
    call.params["id"] = [saved]
    return None


async def stream(call: Call) -> Response:
    return await _online_audio(call) or (await run_in_threadpool(_audio, call))[1]


async def download(call: Call) -> Response:
    return await _online_audio(call) or await run_in_threadpool(_download, call)


def _download(call: Call) -> Response:
    row, response = _audio(call)
    lib = call.library()
    filename = lib.song(row["id"])["path"].rsplit("/", 1)[-1]
    response.headers["Content-Disposition"] = f"attachment; filename*=UTF-8''{quote(filename)}"
    return response


def _cover_of(call: Call, lib: Library, wanted: str) -> Optional[str]:
    """The cover file behind a song, album, artist or playlist id."""
    if wanted in lib.rows:
        return lib.rows[wanted]["cover_path"]
    album = lib.album(wanted)
    if album:
        return album.cover_path
    artist = lib.artist(wanted)
    songs = artist.songs if artist else _playlist_songs(call, wanted)
    return next((lib.rows[t]["cover_path"] for t in songs if t in lib.rows and lib.rows[t]["cover_path"]), None)


async def get_cover_art(call: Call) -> Response:
    wanted, _, version = call.required("id").partition("~")
    size = call.number("size", 0)
    if video := online.video_of(wanted):
        return await online.cover(call.account, video, size, call.request)
    cover = await run_in_threadpool(lambda: _cover_of(call, call.library(), wanted))
    response = await media.art_response(cover, size, call.request)
    if not version:  # this id stays the same when the cover changes
        response.headers["Cache-Control"] = "private, max-age=3600"
    return response


# ── lyrics ──────────────────────────────────────────────────────────────────

async def _lyrics(track_id: str) -> list[dict]:
    """[{text, start in seconds or None}] of what the player would show."""
    return lines_from_payload(await media._lyrics_payload(track_id))


async def get_lyrics(call: Call) -> dict:
    title, artist = fold(call.get("title")), fold(call.get("artist"))

    def find() -> Optional[tuple[str, dict]]:
        lib = call.library()
        for track_id in sorted(lib.mine, key=lib.title_order):
            names = lib.cat.song(lib.rows[track_id]).artists
            if title and fold(lib.rows[track_id]["title"]) == title and (
                    not artist or artist in [fold(n) for n in names] + [fold(", ".join(names))]):
                return track_id, lib.song(track_id)
        return None

    found = await run_in_threadpool(find)
    lines = await _lyrics(found[0]) if found else []
    if not lines:
        return {"lyrics": {}}
    song = found[1]
    return {"lyrics": {"artist": song["artist"], "title": song["title"],
                       "value": "\n".join(line["text"] for line in lines)}}


async def get_lyrics_by_song_id(call: Call) -> dict:
    track_id = call.required("id")
    video = online.video_of(track_id)
    if video and (saved := await online.owned(video)):
        track_id, video = saved, None
    if video:
        song = await online.song(call.account, video)
        lines, offset = lines_from_payload(await routes_youtube.lyrics_for(video, call.account)), 0
    else:
        lib = await run_in_threadpool(call.library)
        await run_in_threadpool(_track, lib, track_id)
        lines, offset, song = await _lyrics(track_id), media._lyrics_offset(track_id), lib.song(track_id)
    if not lines:
        return {"lyricsList": {"structuredLyrics": []}}
    synced = all(line["start"] is not None for line in lines)
    return {"lyricsList": {"structuredLyrics": [{
        "displayArtist": song["displayArtist"],
        "displayTitle": song["title"],
        "lang": "und",
        "synced": synced,
        "offset": -offset,  # ours delays when positive, theirs brings forward
        "line": [{"start": round(line["start"] * 1000) if synced else None, "value": line["text"]}
                 for line in lines],
    }]}}


# ── annotation ──────────────────────────────────────────────────────────────

def scrobble(call: Call) -> dict:
    ids = call.all("id")
    if not ids:
        raise SubsonicError(10, "Required parameter is missing: id.")
    if (call.get("submission") or "").lower() == "false":
        return {}
    times = call.all("time")
    if any(map(online.video_of, ids)):  # a song of YouTube counts once it is in the library
        saved = [yt.library_track_for(v) if (v := online.video_of(i)) else i for i in ids]
        times = [t for i, t in zip(saved, times) if i]
        ids = [i for i in saved if i]
    rows = nova_db.get_tracks_by_ids(ids)
    if any(t not in rows for t in ids):
        raise _not_found("Song")
    plays = []
    for i, track_id in enumerate(ids):
        played_at, play_id = None, None
        if i < len(times):
            try:
                millis = int(times[i])
                played_at = datetime.fromtimestamp(millis / 1000, timezone.utc).isoformat()
            except (ValueError, OverflowError, OSError):
                raise SubsonicError(0, "Invalid value for time.") from None
            # The same song at the same time is one listen, however often it is sent.
            play_id = "sub-" + hashlib.sha256(f"{track_id}|{millis}".encode()).hexdigest()[:40]
        plays.append((track_id, _play_time(played_at), rows[track_id]["duration"] or 0, play_id))
    for play in plays:      # some apps send when it began, others when it ended
        record_play(call.account["id"], *play, before=play[2])
    return {}


def _star(call: Call, liked: bool) -> dict:
    ids = call.all("id")
    if call.all("albumId") or call.all("artistId") or any(i.startswith(("al_", "ar_")) for i in ids):
        raise SubsonicError(0, "Only songs can be starred.")
    if not ids:
        raise SubsonicError(10, "Required parameter is missing: id.")
    if liked and len(nova_db.get_tracks_by_ids(ids)) != len(set(ids)):
        raise _not_found("Song")
    for track_id in ids:
        set_liked(call.account["id"], track_id, liked)
    return {}


async def star(call: Call) -> dict:
    ids = call.all("id")
    ready = await online.own(call.account, ids, lambda track_id: set_liked(call.account["id"], track_id, True))
    if ids and not ready:  # all of them are still being saved
        return {}
    call.params["id"] = ready
    return await run_in_threadpool(_star, call, True)


def unstar(call: Call) -> dict:
    call.params["id"] = [(yt.library_track_for(v) or i) if (v := online.video_of(i)) else i for i in call.all("id")]
    return _star(call, False)


# ── play queue ──────────────────────────────────────────────────────────────

def get_play_queue(call: Call) -> dict:
    with connect() as conn:
        row = conn.execute("SELECT * FROM v1_subsonic_queue WHERE user_id=?",
                           (call.account["id"],)).fetchone()
    if not row:
        return {}
    lib = call.library()
    return {"playQueue": {
        "entry": lib.songs(json.loads(row["track_ids"])),
        "current": row["current"] if row["current"] in lib.rows or online.video_of(row["current"]) else None,
        "position": row["position_ms"],
        "username": call.account["username"],
        "changed": row["changed_at"],
        "changedBy": row["changed_by"] or "",
    }}


def save_play_queue(call: Call) -> dict:
    """No ids clears the queue."""
    ids = _clean_ids(call.all("id"), required=False, field="id")
    with connect() as conn:
        conn.execute(
            "INSERT OR REPLACE INTO v1_subsonic_queue(user_id, track_ids, current, position_ms, changed_at,"
            " changed_by) VALUES (?,?,?,?,?,?)",
            (call.account["id"], json.dumps(ids), call.get("current"), call.number("position", 0),
             datetime.now(timezone.utc).isoformat(), (call.get("c") or "")[:60]))
    return {}


# ── valid but empty ─────────────────────────────────────────────────────────

def _empty(key: str, item: str) -> Callable[[Call], dict]:
    return lambda call: {key: {item: []}}


HANDLERS: dict[str, Callable] = {
    "ping": ping,
    "getLicense": get_license,
    "getOpenSubsonicExtensions": get_extensions,
    "tokenInfo": token_info,
    "getUser": get_user,
    "getScanStatus": scan_status,
    "startScan": scan_status,  # the server scans on its own
    "getAvatar": get_avatar,
    "getMusicFolders": get_music_folders,
    "getIndexes": get_indexes,
    "getMusicDirectory": get_music_directory,
    "getArtists": get_artists,
    "getArtist": get_artist,
    "getAlbum": get_album,
    "getSong": get_song,
    "getGenres": get_genres,
    "getArtistInfo": get_artist_info,
    "getArtistInfo2": get_artist_info2,
    "getAlbumInfo": get_album_info,
    "getAlbumInfo2": get_album_info,
    "getAlbumList": get_album_list,
    "getAlbumList2": get_album_list2,
    "getRandomSongs": get_random_songs,
    "getSongsByGenre": get_songs_by_genre,
    "getStarred": get_starred,
    "getStarred2": get_starred2,
    "getTopSongs": get_top_songs,
    "getSimilarSongs": get_similar_songs,
    "getSimilarSongs2": get_similar_songs2,
    "getNowPlaying": get_now_playing,
    "search2": search2,
    "search3": search3,
    "getPlaylists": get_playlists,
    "getPlaylist": get_playlist,
    "createPlaylist": create_playlist,
    "updatePlaylist": update_playlist,
    "deletePlaylist": delete_playlist,
    "stream": stream,
    "download": download,
    "getCoverArt": get_cover_art,
    "getLyrics": get_lyrics,
    "getLyricsBySongId": get_lyrics_by_song_id,
    "scrobble": scrobble,
    "star": star,
    "unstar": unstar,
    "getPlayQueue": get_play_queue,
    "savePlayQueue": save_play_queue,
    "getBookmarks": _empty("bookmarks", "bookmark"),
    "getPodcasts": _empty("podcasts", "channel"),
    "getNewestPodcasts": _empty("newestPodcasts", "episode"),
    "getInternetRadioStations": _empty("internetRadioStations", "internetRadioStation"),
    "getShares": _empty("shares", "share"),
}
_PUBLIC = {"getOpenSubsonicExtensions"}


async def _form(request: Request) -> list[tuple[str, str]]:
    if not request.headers.get("content-type", "").startswith("application/x-www-form-urlencoded"):
        return []
    body = bytearray()
    async for chunk in request.stream():
        body += chunk
        if len(body) > MAX_FORM_BYTES:
            raise SubsonicError(0, "The request is too large.", 413)
    return parse_qsl(body.decode("utf-8", "replace"), keep_blank_values=True)


async def _answer(request: Request, name: str, params: dict[str, list[str]]) -> Response:
    try:
        if request.method not in ("GET", "HEAD", "POST"):
            raise SubsonicError(0, "Method not allowed.", 405)
        if request.method == "POST":
            for key, value in await _form(request):
                params.setdefault(key, []).append(value)
        handler = HANDLERS.get(name)
        if not handler:
            raise SubsonicError(0, "Not implemented.", 404)
        account = None if name in _PUBLIC else await run_in_threadpool(authenticate, params, request)
        uploads.look_as(account)    # here: what `authenticate` sets stays in its thread
        call = Call(request, params, account)
        if inspect.iscoroutinefunction(handler):
            out = await handler(call)
        else:
            out = await run_in_threadpool(handler, call)
        return out if isinstance(out, Response) else render(params, out)
    except SubsonicError as error:
        return render(params, {}, error)
    except HTTPException as exc:  # from the functions shared with /v1
        code = {403: 50, 404: 70}.get(exc.status_code, 0)
        message = exc.detail["message"] if isinstance(exc.detail, dict) else str(exc.detail)
        return render(params, {}, SubsonicError(code, message))
    except Exception as exc:
        logger.exception("Unhandled error in /rest/%s", name if name in HANDLERS else "?")
        await run_in_threadpool(note_failure, f"/rest/{name if name in HANDLERS else '?'}", exc)
        return render(params, {}, SubsonicError(0, "Internal server error."))


async def app(scope, receive, send) -> None:
    """The ASGI application mounted at /rest."""
    if scope["type"] != "http":
        return
    params: dict[str, list[str]] = {}
    for key, value in parse_qsl(scope["query_string"].decode("latin-1"), keep_blank_values=True):
        params.setdefault(key, []).append(value)
    # The server's access log is written from this same scope, and the mount has already taken
    # /rest off its path: without this the password would be logged.
    scope["query_string"] = b""
    path = scope["path"].removeprefix(scope.get("root_path", ""))
    name = path.removeprefix("/").removesuffix(".view")
    with uploads.as_anybody():
        response = await _answer(Request(scope, receive), name, params)
        await response(scope, receive, send)
