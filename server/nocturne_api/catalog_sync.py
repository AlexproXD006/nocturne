"""
Asks Deezer's public API (no key) what the library doesn't say: where each song sits in its
album, the year, the type and the genres. Looked up once per song, by the ISRC kept from
Spotify, and written to nocturne.db; catalog.py reads it. Runs in its own thread.

A network failure is never stored as "not found": the round is left and tried again later.
"""
from __future__ import annotations

import hashlib
import json
import logging
import threading
import time
from datetime import datetime, timedelta, timezone
from typing import NamedTuple, Optional

import httpx

import database as nova_db

from . import catalog, config, lifecycle
from .catalog import VARIOUS_ARTISTS, name_key, spotify_metas, title_key
from .db import connect

log = logging.getLogger("nocturne.catalog_sync")

API_URL = "https://api.deezer.com"
TIMEOUT_S = 8.0
MIN_INTERVAL_S = 0.3
QUOTA_WAIT_S = 5.0
QUOTA_RETRIES = 5
START_DELAY_S = 20.0
CHECK_EVERY_S = 60.0
BACKOFF_S = 600.0
BACKOFF_MAX_S = 6 * 3600.0
PUBLISH_EVERY_S = 300.0
RETRY_MISSES_AFTER = timedelta(days=30)
_DURATION_SLACK_S = 3
_ALBUMS_TO_TRY = 3

# Tests inject an httpx.MockTransport here.
_TRANSPORT: Optional[httpx.BaseTransport] = None

_wake = threading.Event()
_running = threading.Event()
_thread: Optional[threading.Thread] = None
_last_call = 0.0


class Unavailable(Exception):
    """Deezer can't be asked now (network, server error or quota)."""


class Stopped(Exception):
    """The server is stopping."""


class Pending(NamedTuple):
    track_id: str
    title: str
    album: str
    artists: tuple[str, ...]
    duration: Optional[int]
    isrc: Optional[str]
    basis: str


# ---------------------------------------------------------------------------
# What is left to look up
# ---------------------------------------------------------------------------

def pending(now: Optional[datetime] = None) -> list[Pending]:
    """Songs never looked up, changed since, or missed long ago."""
    now = now or datetime.now(timezone.utc)
    stale = (now - RETRY_MISSES_AFTER).isoformat()
    with nova_db.connect() as conn:
        rows = conn.execute("SELECT id, title, artist, album, duration FROM tracks ORDER BY album, id").fetchall()
    with connect() as conn:
        facts = {r["track_id"]: r for r in conn.execute(
            "SELECT track_id, basis, status, checked_at FROM v1_track_facts")}
        metas = spotify_metas(conn)
    cat = catalog.current()
    out = []
    for row in rows:
        isrc = (metas.get(row["id"]) or {}).get("isrc")
        asked = json.dumps([row["title"], row["artist"], row["album"], isrc])
        basis = hashlib.sha1(asked.encode()).hexdigest()
        known = facts.get(row["id"])
        if known and known["basis"] == basis and (known["status"] == "found" or known["checked_at"] > stale):
            continue
        out.append(Pending(row["id"], row["title"] or "", row["album"] or "", cat.song(row).artists,
                           row["duration"], isrc, basis))
    return out


# ---------------------------------------------------------------------------
# Deezer
# ---------------------------------------------------------------------------

def _pause(seconds: float) -> None:
    if lifecycle.stop_event.wait(max(seconds, 0)):
        raise Stopped


def _get(client: httpx.Client, path: str, params: Optional[dict] = None) -> Optional[dict]:
    """The answer, or None when Deezer has no such thing."""
    global _last_call
    for attempt in range(QUOTA_RETRIES + 1):
        _pause(MIN_INTERVAL_S - (time.monotonic() - _last_call))
        _last_call = time.monotonic()
        try:
            response = client.get(f"{API_URL}{path}", params=params)
            response.raise_for_status()
            data = response.json()
        except (httpx.HTTPError, ValueError) as e:
            raise Unavailable(type(e).__name__) from e
        error = data.get("error")
        if not error:
            return data
        code = error.get("code")
        if code == 4:  # too many requests
            if attempt < QUOTA_RETRIES:
                _pause(QUOTA_WAIT_S)
        elif code in (500, 501, 600, 800):  # no data, or a question it can't answer
            return None
        else:
            raise Unavailable(f"error {code}")
    raise Unavailable("quota")


def _quoted(text: str) -> str:
    return '"' + text.replace('"', " ") + '"'


def _artist_of(item: dict) -> str:
    return (item.get("artist") or {}).get("name") or ""


def _find_recording(client: httpx.Client, song: Pending) -> Optional[dict]:
    if song.isrc:
        found = _get(client, f"/track/isrc:{song.isrc}")
        if found is not None:
            return found
    if not song.artists or not song.duration:
        return None
    data = _get(client, "/search/track", {
        "q": f"artist:{_quoted(song.artists[0])} track:{_quoted(song.title)}", "limit": 5})
    singers = {name_key(a) for a in song.artists}
    return next((item for item in (data or {}).get("data") or []
                 if title_key(item.get("title") or "") == title_key(song.title)
                 and name_key(_artist_of(item)) in singers
                 and abs((item.get("duration") or 0) - song.duration) <= _DURATION_SLACK_S), None)


def _album_details(client: httpx.Client, album_id: int) -> Optional[dict]:
    """A v1_album_facts row without its tracks."""
    data = _get(client, f"/album/{album_id}")
    if data is None:
        return None
    kind = data.get("record_type")
    released = data.get("release_date")
    return {
        "id": album_id,
        "title": data.get("title") or "",
        "artist": _artist_of(data),
        "type": "compilation" if kind == "compile" else kind,
        "released": released if catalog.year_of(released) else None,
        "total_tracks": data.get("nb_tracks"),
        "genres": json.dumps([g["name"] for g in (data.get("genres") or {}).get("data") or [] if g.get("name")]),
    }


def _album_tracks(client: httpx.Client, album_id: int) -> list[list]:
    data = _get(client, f"/album/{album_id}/tracks", {"limit": 500})
    return [[t.get("isrc"), t.get("disk_number"), t.get("track_position"), t.get("title") or "",
             t.get("explicit_lyrics")]
            for t in (data or {}).get("data") or []]


def _place(tracks: list[list], song: Pending) -> Optional[list]:
    """This song in an album's list: by ISRC, by exact title or by title whatever the edition."""
    for matches in (lambda t: bool(song.isrc) and t[0] == song.isrc,
                    lambda t: name_key(t[3]) == name_key(song.title),
                    lambda t: title_key(t[3]) == title_key(song.title)):
        found = next((t for t in tracks if matches(t)), None)
        if found:
            return found
    return None


# ---------------------------------------------------------------------------
# One song
# ---------------------------------------------------------------------------

class Albums:
    """The albums already stored, by title: most songs of one need no request at all."""

    def __init__(self) -> None:
        self.by_id: dict[int, dict] = {}
        self._by_title: dict[str, list[dict]] = {}
        with connect() as conn:
            for row in conn.execute("SELECT * FROM v1_album_facts ORDER BY id"):
                self._note(dict(row, tracks=json.loads(row["tracks"])))

    def _note(self, album: dict) -> None:
        self.by_id[album["id"]] = album
        self._by_title.setdefault(title_key(album["title"]), []).append(album)

    def holding(self, song: Pending) -> Optional[dict]:
        if not song.album:
            return None
        candidates = self._by_title.get(title_key(song.album), [])
        singers = {name_key(a) for a in song.artists}
        by_isrc = next((a for a in candidates if song.isrc and any(t[0] == song.isrc for t in a["tracks"])), None)
        return by_isrc or next((a for a in candidates if name_key(a["artist"]) in singers
                                and any(title_key(t[3]) == title_key(song.title) for t in a["tracks"])), None)

    def add(self, album: dict) -> None:
        with connect() as conn:
            conn.execute(
                "INSERT OR REPLACE INTO v1_album_facts(id, title, artist, type, released, total_tracks, genres,"
                " tracks, checked_at) VALUES (?,?,?,?,?,?,?,?,?)",
                (album["id"], album["title"], album["artist"], album["type"], album["released"],
                 album["total_tracks"], album["genres"], json.dumps(album["tracks"]),
                 datetime.now(timezone.utc).isoformat()))
        self._note(album)


def _fetch_album(client: httpx.Client, albums: Albums, album_id: int,
                 details: Optional[dict] = None, tracks: Optional[list] = None) -> Optional[dict]:
    if album_id in albums.by_id:
        return albums.by_id[album_id]
    details = details or _album_details(client, album_id)
    if details is None:
        return None
    album = dict(details, tracks=_album_tracks(client, album_id) if tracks is None else tracks)
    albums.add(album)
    return album


def _search_album(client: httpx.Client, albums: Albums, song: Pending) -> Optional[dict]:
    """The album our library names, when the recording came with another one."""
    if not song.artists:
        return None
    data = _get(client, "/search/album", {
        "q": f"artist:{_quoted(song.artists[0])} album:{_quoted(song.album)}", "limit": 5})
    singers = {name_key(a) for a in song.artists} | {name_key(VARIOUS_ARTISTS)}
    candidates = [item for item in (data or {}).get("data") or []
                  if title_key(item.get("title") or "") == title_key(song.album)
                  and name_key(_artist_of(item)) in singers]
    for item in candidates[:_ALBUMS_TO_TRY]:
        known = albums.by_id.get(item["id"])
        tracks = known["tracks"] if known else _album_tracks(client, item["id"])
        if _place(tracks, song):
            return _fetch_album(client, albums, item["id"], tracks=tracks)
    return None


def _store(song: Pending, status: str, *, album: Optional[dict] = None, explicit: Optional[bool] = None) -> None:
    """`album` is the one the song belongs to when found, else the one its recording came with."""
    place = _place(album["tracks"], song) if status == "found" else None
    # Lists stored before the fifth value don't say.
    if explicit is None and place and len(place) > 4:
        explicit = place[4]
    with connect() as conn:
        conn.execute(
            "INSERT OR REPLACE INTO v1_track_facts(track_id, basis, status, album_id, disc, position, explicit,"
            " released, genres, checked_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
            (song.track_id, song.basis, status, album["id"] if status == "found" else None,
             place[1] if place else None, place[2] if place else None,
             None if explicit is None else int(explicit), album["released"] if album else None,
             album["genres"] if album else "[]", datetime.now(timezone.utc).isoformat()))


def _look_up(client: httpx.Client, albums: Albums, song: Pending) -> str:
    """Stores what is learnt about `song` and returns its status."""
    known = albums.holding(song)
    if known:
        _store(song, "found", album=known)
        return "found"
    recording = _find_recording(client, song)
    if recording is None:
        _store(song, "none")
        return "none"
    explicit = recording.get("explicit_lyrics")
    carried = recording.get("album") or {}
    if song.album and carried.get("id") and title_key(carried.get("title") or "") == title_key(song.album):
        album = _fetch_album(client, albums, carried["id"])
    else:
        album = _search_album(client, albums, song) if song.album else None
    if album:
        _store(song, "found", album=album, explicit=explicit)
        return "found"
    # A song without an album in the library stays without one.
    details = _album_details(client, carried["id"]) if carried.get("id") else None
    _store(song, "no_album", album=details, explicit=explicit)
    return "no_album"


# ---------------------------------------------------------------------------
# A round
# ---------------------------------------------------------------------------

def _publish() -> None:
    """Makes what was learnt visible, and pays for the rebuild here rather than in a request."""
    from . import search_index

    with nova_db.connect() as conn:
        nova_db.bump_library_version(conn)
    catalog.current()
    search_index.library_index()


def sync_once() -> None:
    """Looks up everything pending. Raises Unavailable or Stopped when it has to leave it."""
    songs = pending()
    if not songs:
        return
    _running.set()
    news = False
    published = time.monotonic()
    try:
        albums = Albums()
        kwargs: dict = {"timeout": TIMEOUT_S, "follow_redirects": True,
                        "headers": {"User-Agent": "Nocturne-Server", "Accept-Language": "en"}}
        if _TRANSPORT is not None:
            kwargs["transport"] = _TRANSPORT
        with httpx.Client(**kwargs) as client:
            for song in songs:
                if lifecycle.is_stopping():
                    raise Stopped
                try:
                    news = _look_up(client, albums, song) != "none" or news
                except (Unavailable, Stopped):
                    raise
                except Exception:  # noqa: BLE001 - an odd answer must not hold up the other songs
                    log.exception("catalogue lookup failed for track %s", song.track_id)
                if news and time.monotonic() - published >= PUBLISH_EVERY_S:
                    _publish()
                    news, published = False, time.monotonic()
    finally:
        _running.clear()
        if news and not lifecycle.is_stopping():
            _publish()


# ---------------------------------------------------------------------------
# Thread
# ---------------------------------------------------------------------------

def _sleep(seconds: float) -> None:
    """Until the time is up or `refresh` wakes the thread."""
    end = time.monotonic() + seconds
    while not _wake.is_set() and time.monotonic() < end:
        _pause(min(1.0, end - time.monotonic()))


def _spotify_stamp() -> tuple[int, Optional[str]]:
    """Changes when Spotify data arrives, which imports store after the song itself."""
    with connect() as conn:
        return (conn.execute("SELECT COUNT(*) FROM v1_spotify_track_map").fetchone()[0],
                conn.execute("SELECT MAX(updated_at) FROM v1_spotify_track_meta").fetchone()[0])


def _run() -> None:
    seen: Optional[tuple] = None  # (library version, Spotify stamp) of the last round
    described: Optional[tuple] = None  # the Spotify stamp the catalogue was built with
    backoff = BACKOFF_S
    try:
        _sleep(START_DELAY_S)
        while not lifecycle.is_stopping():
            try:
                version, stamp = nova_db.library_version(), _spotify_stamp()
                if _wake.is_set() or (version, stamp) != seen:
                    _wake.clear()
                    if described is not None and stamp != described:
                        _publish()  # first, so the lookup reads the new artists
                    described = stamp
                    sync_once()
                    seen, backoff = (version, stamp), BACKOFF_S
            except Stopped:
                return
            except Exception as e:  # noqa: BLE001 - try again later
                log.warning("catalogue sync left for %d min: %s", backoff // 60, e)
                seen = None
                _sleep(backoff)
                backoff = min(backoff * 2, BACKOFF_MAX_S)
                continue
            _sleep(CHECK_EVERY_S)
    except Stopped:
        return


def start() -> None:
    global _thread
    if not config.CATALOG_ONLINE or config._TESTING or (_thread and _thread.is_alive()):
        return
    _thread = threading.Thread(target=_run, name="catalog-sync", daemon=True)
    _thread.start()


def refresh() -> None:
    """Forgets the songs that weren't found and wakes the thread to look again."""
    with connect() as conn:
        conn.execute("DELETE FROM v1_track_facts WHERE status IN ('none','no_album')")
    _wake.set()


def status() -> dict:
    with nova_db.connect() as conn:
        tracks = {r["id"] for r in conn.execute("SELECT id FROM tracks")}
    with connect() as conn:
        facts = conn.execute("SELECT track_id, status, checked_at FROM v1_track_facts").fetchall()
    counts = {s: sum(1 for r in facts if r["status"] == s and r["track_id"] in tracks)
              for s in ("found", "no_album")}
    return {"tracks": len(tracks), "identified": counts["found"], "withoutAlbum": counts["no_album"],
            "pending": len(pending()), "running": _running.is_set(),
            "updatedAt": max((r["checked_at"] for r in facts), default=None)}
