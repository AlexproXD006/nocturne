"""
The catalogue: which songs make up each album and artist, with their order, year and genres.

Worked out in memory from the library, the Spotify data of imported songs and what catalog_sync
learnt from Deezer. It can be thrown away and rebuilt; `tracks` is never modified.
"""
from __future__ import annotations

import json
import threading
from collections import Counter
from typing import Iterable, NamedTuple, Optional

import database as nova_db

from . import mapping, spotify_catalog
from .db import connect
from .ids import _normalise, album_id, artist_id
from .names import base_title, fold

VARIOUS_ARTISTS = "Various Artists"
_YEARS_APART = 2  # same title, same artist, this far apart: two different records


class Song(NamedTuple):
    artists: tuple[str, ...]
    album_id: Optional[str]
    disc: Optional[int]
    number: Optional[int]
    year: Optional[int]
    explicit: Optional[bool]
    genres: tuple[str, ...]


class Album(NamedTuple):
    id: str
    title: str
    artists: tuple[str, ...]
    type: Optional[str]
    year: Optional[int]
    total: Optional[int]
    genres: tuple[str, ...]
    songs: tuple[str, ...]  # in the album's order
    art_id: str
    cover_path: Optional[str]
    added_at: str
    duration: int


class Artist(NamedTuple):
    id: str
    name: str
    songs: tuple[str, ...]
    albums: tuple[str, ...]
    appears_on: tuple[str, ...]


class Catalog:
    def __init__(self, songs: dict[str, Song], albums: dict[str, Album], artists: dict[str, Artist],
                 genres: dict[str, int], aliases: dict[str, str], rows: dict[str, dict]):
        self.songs = songs
        self.albums = albums
        self.artists = artists
        self.genres = genres
        self.aliases = aliases  # ids used before the catalogue -> the ones it uses now
        self.rows = rows  # what it was built from

    def song(self, row) -> Song:
        found = self.songs.get(row["id"])
        if found is not None:
            return found
        keys = row.keys()
        names = tuple(mapping._parse_artists(row["artist"] if "artist" in keys else None))
        album = row["album"] if "album" in keys else None
        return Song(names, album_id(album, names[0] if names else "") if album else None,
                    None, None, None, None, ())

    def album(self, entity_id: str) -> Optional[Album]:
        return self.albums.get(entity_id) or self.albums.get(self.aliases.get(entity_id, ""))

    def artist(self, entity_id: str) -> Optional[Artist]:
        return self.artists.get(entity_id) or self.artists.get(self.aliases.get(entity_id, ""))


def name_key(name: str) -> str:
    """`fold`, or the exact name for those made of symbols only ("÷")."""
    return fold(name) or _normalise(name)


def title_key(title: str) -> str:
    """`base_title`, or the exact title for those made of symbols only."""
    return base_title(title) or _normalise(title)


def year_of(released: Optional[str]) -> Optional[int]:
    text = (released or "")[:4]
    return int(text) if text.isdigit() and int(text) > 0 else None


# ---------------------------------------------------------------------------
# Building (pure: rows and facts in, Catalog out)
# ---------------------------------------------------------------------------

class _Entry(NamedTuple):
    row: dict
    artists: tuple[str, ...]
    record: Optional[dict]  # its Deezer album
    main: Optional[str]     # that album's artist, when the library can name it
    disc: Optional[int]
    number: Optional[int]
    year: Optional[int]
    explicit: Optional[bool]
    genres: tuple[str, ...]


class _Group(NamedTuple):
    songs: list[int]  # indexes of the entries, in title order
    main: str


def _entry(row: dict, facts: Optional[dict], albums: dict[int, dict], meta: Optional[dict]) -> _Entry:
    names = [str(n) for n in (meta or {}).get("artists") or []]
    if not names or ", ".join(names) != row["artist"]:
        names = mapping._parse_artists(row["artist"])
    artists = tuple(dict.fromkeys(names))
    facts = facts or {}
    record = albums.get(facts.get("album_id")) if facts.get("status") == "found" else None
    main = None
    if record:
        wanted = name_key(record["artist"])
        main = next((a for a in artists if name_key(a) == wanted), None)
        if main is None and wanted == name_key(VARIOUS_ARTISTS):
            main = VARIOUS_ARTISTS
    explicit = facts.get("explicit")
    return _Entry(row, artists, record, main,
                  facts.get("disc") if record else None, facts.get("position") if record else None,
                  year_of(facts.get("released")), None if explicit is None else bool(explicit),
                  tuple(json.loads(facts.get("genres") or "[]")))


def _most_common(values: Iterable[str]) -> str:
    """The most repeated value; ties go to the one seen first."""
    return Counter(values).most_common(1)[0][0]


def _main_artist(entries: list[_Entry], songs: list[int]) -> str:
    deezer = [entries[i].main for i in songs if entries[i].main]
    if deezer:
        best = _most_common(name_key(n) for n in deezer)
        return _most_common(n for n in deezer if name_key(n) == best)
    if len(songs) > 1:
        shared = set.intersection(*({name_key(a) for a in entries[i].artists} for i in songs))
        found = next((a for a in entries[songs[0]].artists if name_key(a) in shared), None)
        if found:
            return found
    firsts = [entries[i].artists[0] for i in songs if entries[i].artists]
    return _most_common(firsts) if firsts else ""


def _groups(entries: list[_Entry], covers: list[Optional[str]], songs: list[int]) -> list[_Group]:
    """The albums among these songs, which all have the same album title."""
    parent = {i: i for i in songs}

    def root(i: int) -> int:
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    seen: dict[tuple[str, str], int] = {}
    for i in songs:
        entry = entries[i]
        links = [("cover", covers[i])] if covers[i] else []
        if entry.main:
            links.append(("deezer", name_key(entry.main)))
        else:
            links.append(("first", name_key(entry.artists[0]) if entry.artists else ""))
        for link in links:
            parent[root(i)] = root(seen.setdefault(link, i))
    members: dict[int, list[int]] = {}
    for i in songs:
        members.setdefault(root(i), []).append(i)
    groups = [_Group(found, _main_artist(entries, found)) for found in members.values()]

    # A group Deezer knows nothing about joins one whose artist sings in it.
    orphans = sorted((g for g in groups if not any(entries[i].main for i in g.songs)),
                     key=lambda g: (len(g.songs), g.songs[0]))
    for orphan in orphans:
        singers = {name_key(a) for i in orphan.songs for a in entries[i].artists}
        targets = [g for g in groups if g is not orphan and g.main and name_key(g.main) in singers]
        if not targets:
            continue
        target = max(targets, key=lambda g: (len(g.songs), -g.songs[0]))
        target.songs.extend(orphan.songs)
        target.songs.sort()
        groups = [g for g in groups if g is not orphan]
    return groups


def _split(entries: list[_Entry], group: _Group, title: str) -> list[tuple[str, list[int]]]:
    """(album id, songs): records of the same name years apart are told apart."""
    plain = album_id(title, group.main)
    records = {entries[i].record["id"]: entries[i].record for i in group.songs if entries[i].record}
    years = [year_of(r["released"]) for r in records.values() if r["type"] == "album" and year_of(r["released"])]
    if not years or max(years) - min(years) < _YEARS_APART:
        return [(plain, group.songs)]
    parts: dict[int, list[int]] = {}
    for i in group.songs:
        if entries[i].record:
            parts.setdefault(entries[i].record["id"], []).append(i)
    # The record with most songs takes those close to it (or undated); the rest, likewise.
    left = sorted(parts, key=lambda r: (-len(parts[r]), parts[r][0]))
    out: list[tuple[str, list[int]]] = []
    while left:
        first = year_of(records[left[0]]["released"])
        near = [r for r in left if r == left[0] or year_of(records[r]["released"]) is None
                or (first and abs(year_of(records[r]["released"]) - first) < _YEARS_APART)]
        left = [r for r in left if r not in near]
        songs = [i for r in near for i in parts[r]]
        if not out:
            songs += [i for i in group.songs if not entries[i].record]
        out.append((album_id(f"{title} ({first})", group.main) if out else plain, sorted(songs)))
    return out


def _album(entries: list[_Entry], key: str, title: str, main: str, songs: list[int]) -> Album:
    ordered = sorted((entries[i] for i in songs), key=lambda e: (
        e.number is None, e.disc or 1, e.number or 0, fold(e.row["title"]), e.row["id"]))
    records = Counter(e.record["id"] for e in ordered if e.record)
    by_id = {e.record["id"]: e.record for e in ordered if e.record}
    kind = year = total = None
    genres: tuple[str, ...] = ()
    if records:
        record = by_id[max(records, key=lambda r: (records[r], by_id[r]["total_tracks"] or 0, -r))]
        kind, year = record["type"], year_of(record["released"])
        genres = tuple(json.loads(record["genres"] or "[]"))
        if (record["total_tracks"] or 0) >= len(ordered):
            total = record["total_tracks"]
    elif len(ordered) == 1 and title_key(ordered[0].row["title"] or "") == title_key(title):
        kind = "single"
    art = next((e for e in ordered if e.row["cover_path"]), ordered[0])
    return Album(key, title, (main,) if main else (), kind, year, total, genres,
                 tuple(e.row["id"] for e in ordered), art.row["id"], art.row["cover_path"],
                 max(e.row["added_at"] or "" for e in ordered), sum(e.row["duration"] or 0 for e in ordered))


def _spotify_cover(meta: Optional[dict], album: str) -> Optional[str]:
    """The end of the Spotify cover address, shared by the songs of one record."""
    if not meta or not meta.get("image") or name_key(meta.get("album") or "") != name_key(album):
        return None
    return meta["image"].rsplit("/", 1)[-1][-24:]


def _common_genres(entries: list[_Entry]) -> dict[str, tuple[str, ...]]:
    """artist id -> the genres carried by at least half of the songs they lead that have any (two or more)."""
    led: dict[str, list[tuple[str, ...]]] = {}
    for entry in entries:
        if entry.artists and entry.genres:
            led.setdefault(artist_id(entry.artists[0]), []).append(entry.genres)
    out: dict[str, tuple[str, ...]] = {}
    for aid, lists in led.items():
        counts = Counter(g for genres in lists for g in dict.fromkeys(genres))
        out[aid] = tuple(g for g, n in counts.most_common() if n >= 2 and n * 2 >= len(lists))
    return out


def build(rows: list[dict], track_facts: dict[str, dict], album_facts: dict[int, dict],
          metas: dict[str, dict]) -> Catalog:
    """`rows` of tracks, the v1_track_facts and v1_album_facts rows and each song's Spotify metadata."""
    rows = sorted(rows, key=lambda r: (fold(r["title"]), r["id"]))
    entries = [_entry(r, track_facts.get(r["id"]), album_facts, metas.get(r["id"])) for r in rows]
    covers = [_spotify_cover(metas.get(r["id"]), r["album"] or "") for r in rows]

    titled: dict[str, list[int]] = {}
    for i, entry in enumerate(entries):
        if entry.row["album"]:
            titled.setdefault(name_key(entry.row["album"]), []).append(i)

    # id -> (title, main artist, songs); two groups that end up with one id are one album.
    found: dict[str, tuple[str, str, list[int]]] = {}
    for songs in titled.values():
        for group in _groups(entries, covers, songs):
            title = _most_common(entries[i].row["album"] for i in group.songs)
            for key, part in _split(entries, group, title):
                found.setdefault(key, (title, group.main, []))[2].extend(part)

    names: dict[str, list[str]] = {}
    sung: dict[str, list[int]] = {}
    for i, entry in enumerate(entries):
        for name in entry.artists:
            aid = artist_id(name)
            names.setdefault(aid, []).append(name)
            if not sung.get(aid) or sung[aid][-1] != i:
                sung.setdefault(aid, []).append(i)
    display = {aid: _most_common(spellings) for aid, spellings in names.items()}

    albums: dict[str, Album] = {}
    album_of: dict[str, str] = {}
    for key, (title, main, songs) in found.items():
        album = _album(entries, key, title, display.get(artist_id(main), main) if main else "", songs)
        albums[key] = album
        album_of.update(dict.fromkeys(album.songs, key))

    common = _common_genres(entries)
    songs_out: dict[str, Song] = {}
    for entry in entries:
        genres = entry.genres or (common.get(artist_id(entry.artists[0]), ()) if entry.artists else ())
        songs_out[entry.row["id"]] = Song(entry.artists, album_of.get(entry.row["id"]), entry.disc,
                                          entry.number, entry.year, entry.explicit, genres)

    def newest_first(keys: Iterable[str]) -> tuple[str, ...]:
        return tuple(sorted(keys, key=lambda k: (
            albums[k].year is None, -(albums[k].year or 0), fold(albums[k].title), k)))

    own: dict[str, list[str]] = {}
    for key, album in albums.items():
        if album.artists:
            own.setdefault(artist_id(album.artists[0]), []).append(key)

    artists: dict[str, Artist] = {}
    for aid, indexes in sung.items():
        ordered = sorted((entries[i] for i in indexes), key=lambda e: (
            -(e.row["play_count"] or 0), -(e.year or 0), fold(e.row["title"]), e.row["id"]))
        theirs = set(own.get(aid, []))
        guest = {album_of[e.row["id"]] for e in ordered if e.row["id"] in album_of} - theirs
        artists[aid] = Artist(aid, display[aid], tuple(e.row["id"] for e in ordered),
                              newest_first(theirs), newest_first(guest))
    # Those who only sign albums ("Various Artists") have a page too, with no songs.
    for aid, keys in own.items():
        if aid not in artists:
            artists[aid] = Artist(aid, albums[keys[0]].artists[0], (), newest_first(keys), ())

    return Catalog(songs_out, albums, artists, _genre_counts(songs_out), _aliases(entries, album_of, artists),
                   {r["id"]: r for r in rows})


def _genre_counts(songs: dict[str, Song]) -> dict[str, int]:
    return dict(Counter(g for song in songs.values() for g in dict.fromkeys(song.genres)))


def without(cat: Catalog, hidden: frozenset[str]) -> Catalog:
    """The same catalogue, ids included, with some songs left out, and the albums and artists left with none."""
    songs = {t: song for t, song in cat.songs.items() if t not in hidden}
    albums: dict[str, Album] = {}
    for key, album in cat.albums.items():
        kept = tuple(t for t in album.songs if t not in hidden)
        if len(kept) == len(album.songs):
            albums[key] = album
        elif kept:
            rows = [cat.rows[t] for t in kept]
            art = next((r for r in rows if r["id"] == album.art_id), None) or next((r for r in rows if r["cover_path"]), rows[0])
            albums[key] = album._replace(
                songs=kept, art_id=art["id"], cover_path=album.cover_path if art["id"] == album.art_id else art["cover_path"],
                added_at=max(r["added_at"] or "" for r in rows), duration=sum(r["duration"] or 0 for r in rows))
    artists: dict[str, Artist] = {}
    for key, artist in cat.artists.items():
        kept = tuple(t for t in artist.songs if t not in hidden)
        sung_on = {songs[t].album_id for t in kept}
        left = artist._replace(songs=kept, albums=tuple(a for a in artist.albums if a in albums),
                               appears_on=tuple(a for a in artist.appears_on if a in sung_on))
        if left.songs or left.albums:
            artists[key] = left
    return Catalog(songs, albums, artists, _genre_counts(songs), cat.aliases, cat.rows)


def _aliases(entries: list[_Entry], album_of: dict[str, str], artists: dict[str, Artist]) -> dict[str, str]:
    """Old ids: albums were split by the first comma-separated chunk, and so were names with a comma."""
    moved: dict[str, Counter] = {}
    for entry in entries:
        key = album_of.get(entry.row["id"])
        if not key:
            continue
        chunks = mapping._parse_artists(entry.row["artist"])
        old = album_id(entry.row["album"], chunks[0] if chunks else "")
        if old != key:
            moved.setdefault(old, Counter())[key] += 1
    out = {old: targets.most_common(1)[0][0] for old, targets in moved.items()}
    # Least sung first: a chunk shared by two names goes to the one with more songs.
    for artist in sorted(artists.values(), key=lambda a: (len(a.songs), a.id)):
        if "," not in artist.name:
            continue
        for chunk in mapping._parse_artists(artist.name):
            if artist_id(chunk) not in artists:
                out[artist_id(chunk)] = artist.id
    return out


# ---------------------------------------------------------------------------
# The library's catalogue, rebuilt when it changes
# ---------------------------------------------------------------------------

_lock = threading.Lock()
_cached: Optional[tuple[str, Catalog]] = None


def spotify_metas(conn) -> dict[str, dict]:
    """track id -> metadata of the Spotify track that describes it."""
    metas = spotify_catalog.load_meta(conn)
    ids = spotify_catalog.primary_spotify_ids(spotify_catalog.track_map(conn), metas)
    return {track_id: metas[sid] for track_id, sid in ids.items()}


def _load() -> Catalog:
    with nova_db.connect() as conn:
        rows = [dict(r) for r in conn.execute(
            "SELECT id, title, artist, album, duration, cover_path, added_at, play_count FROM tracks")]
    with connect() as conn:
        tracks = {r["track_id"]: dict(r) for r in conn.execute("SELECT * FROM v1_track_facts")}
        albums = {r["id"]: dict(r) for r in conn.execute("SELECT * FROM v1_album_facts")}
        metas = spotify_metas(conn)
    return build(rows, tracks, albums, metas)


def current() -> Catalog:
    global _cached
    with _lock:
        # Read before the rows: a change that lands while building rebuilds next time.
        version = nova_db.library_version()
        if _cached is None or _cached[0] != version:
            _cached = (version, _load())
        return _cached[1]


def enrich(rows: list[dict]) -> list[dict]:
    """Adds `artists`, `album_id`, `album_artist`, `year` and `genres` to track rows (for scoring)."""
    cat = current()
    for row in rows:
        song = cat.song(row)
        album = cat.albums.get(song.album_id or "")
        row["artists"] = list(song.artists)
        row["album_id"] = song.album_id
        row["album_artist"] = album.artists[0] if album and album.artists else None
        row["year"] = song.year
        row["genres"] = list(song.genres)
    return rows
