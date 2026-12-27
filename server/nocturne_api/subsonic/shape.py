"""
The library as OpenSubsonic describes it, for one account and one request.

Everything comes from catalog.current(); rows, listens and likes are read once, not song by song.
Songs without an album get one here (and only here) per main artist: many apps only walk
artist › album and would never show them.
"""
from __future__ import annotations

import os
import unicodedata
from collections import Counter
from functools import cached_property
from pathlib import Path
from typing import Iterable, Optional

import database as nova_db

from .. import catalog, mapping, ownership, sound
from ..db import connect
from ..ids import artist_id
from ..media import _AUDIO_TYPES
from ..names import fold
from .auth import language_of

IGNORED_ARTICLES = "The El La Los Las"
ROOT_ID = "1"  # the only music folder
ROOT_NAME = "Nocturne"
_LOOSE_PREFIX = "al_loose_"
_LOOSE_TITLES = {"es": "Canciones sueltas", "en": "Loose songs"}
_RELEASE_TYPES = {"album": "Album", "ep": "EP", "single": "Single", "compilation": "Compilation"}
_UNKNOWN_DATE = "1970-01-01T00:00:00+00:00"


def index_letter(name: str) -> str:
    """The letter a name is filed under, "#" when it doesn't start with one."""
    first = unicodedata.normalize("NFD", _without_article(name)[:1])[:1]
    return first.upper()[:1] if first.isalpha() else "#"


def _without_article(name: str) -> str:
    words = name.strip().split(maxsplit=1)
    if len(words) == 2 and words[0].casefold() in IGNORED_ARTICLES.casefold().split():
        return words[1]
    return name.strip()


def _path_part(text: str) -> str:
    return text.replace("/", "-").replace("\\", "-").strip() or "-"


def _refs(names: Iterable[str]) -> list[dict]:
    return [{"id": artist_id(n), "name": n} for n in names]


class Library:
    def __init__(self, account: dict):
        self.account = account
        self.whole = catalog.current()
        self.cat = ownership.library(account["id"])
        self._versions: dict[str, Optional[str]] = {}

    # ── read once ───────────────────────────────────────────────────────────

    @cached_property
    def rows(self) -> dict[str, dict]:
        with nova_db.connect() as conn:
            return {r["id"]: dict(r) for r in conn.execute(
                "SELECT id, title, artist, album, duration, file_path, cover_path, added_at, play_count FROM tracks")}

    @cached_property
    def mine(self) -> list[str]:
        """The songs of this account's library. `rows` has them all: a playlist may bring one of somebody else."""
        hidden = ownership.hidden_from(self.account["id"])
        return [t for t in self.rows if t not in hidden]

    @cached_property
    def _reach(self) -> catalog.Catalog:
        return ownership.reachable(self.account)

    @cached_property
    def plays(self) -> dict[str, tuple[int, str]]:
        """track id -> (times this account heard it, last time)."""
        with connect() as conn:
            return {r["track_id"]: (r["n"], r["last"]) for r in conn.execute(
                "SELECT track_id, COUNT(*) AS n, MAX(played_at) AS last FROM v1_plays"
                " WHERE user_id=? GROUP BY track_id", (self.account["id"],))}

    @cached_property
    def likes(self) -> dict[str, str]:
        """track id -> when this account liked it, newest first."""
        with connect() as conn:
            return {r["track_id"]: r["liked_at"] for r in conn.execute(
                "SELECT track_id, liked_at FROM v1_likes WHERE user_id=? ORDER BY liked_at DESC",
                (self.account["id"],))}

    @cached_property
    def _loose(self) -> dict[str, catalog.Album]:
        """artist id -> the album of their songs that have none."""
        songs: dict[str, list[str]] = {}
        for track_id in sorted(self.mine, key=self.title_order):
            song = self.cat.song(self.rows[track_id])
            if not song.album_id and song.artists:
                songs.setdefault(artist_id(song.artists[0]), []).append(track_id)
        title = _LOOSE_TITLES[language_of(self.account)]
        out: dict[str, catalog.Album] = {}
        for aid, ids in songs.items():
            artist = self.cat.artists.get(aid)
            name = artist.name if artist else self.cat.song(self.rows[ids[0]]).artists[0]
            genres = Counter(g for t in ids for g in self.cat.song(self.rows[t]).genres)
            art = next((t for t in ids if self.rows[t]["cover_path"]), ids[0])
            out[aid] = catalog.Album(
                _LOOSE_PREFIX + aid.removeprefix("ar_"), title, (name,), None, None, None,
                tuple(g for g, _ in genres.most_common()), tuple(ids), art, self.rows[art]["cover_path"],
                max(self.rows[t]["added_at"] or "" for t in ids), sum(self.rows[t]["duration"] or 0 for t in ids))
        return out

    @cached_property
    def albums(self) -> dict[str, catalog.Album]:
        return {**self.cat.albums, **{a.id: a for a in self._loose.values()}}

    @cached_property
    def genre_album_counts(self) -> Counter:
        return Counter(g for a in self.albums.values() for g in self.album_genres(a))

    # ── lookups ─────────────────────────────────────────────────────────────

    def title_order(self, track_id: str) -> tuple[str, str]:
        return fold(self.rows[track_id]["title"]), track_id

    def album(self, album_id: str) -> Optional[catalog.Album]:
        return self.albums.get(album_id) or self.cat.album(album_id) or self._reach.album(album_id)

    def artist(self, artist_id_: str) -> Optional[catalog.Artist]:
        return self.cat.artist(artist_id_) or self._reach.artist(artist_id_)

    def album_of(self, track_id: str) -> Optional[catalog.Album]:
        song = self.whole.song(self.rows[track_id])
        if song.album_id:
            return self.cat.albums.get(song.album_id) or self.whole.albums.get(song.album_id)
        return self._loose.get(artist_id(song.artists[0])) if song.artists else None

    def albums_of(self, artist: catalog.Artist) -> tuple[list[catalog.Album], list[catalog.Album]]:
        """(their albums, those they only appear on)."""
        cat = self.cat if self.cat.artist(artist.id) else self._reach
        own = [cat.albums[a] for a in artist.albums]
        if artist.id in self._loose:
            own.append(self._loose[artist.id])
        return own, [cat.albums[a] for a in artist.appears_on]

    def album_genres(self, album: catalog.Album) -> tuple[str, ...]:
        if album.genres:
            return album.genres
        found = Counter(g for t in album.songs if t in self.rows for g in self.whole.song(self.rows[t]).genres)
        return tuple(g for g, _ in found.most_common())

    def album_plays(self, album: catalog.Album) -> tuple[int, str]:
        """(times this account heard its songs, last time or "")."""
        heard = [self.plays[t] for t in album.songs if t in self.plays]
        return sum(n for n, _ in heard), max((last for _, last in heard), default="")

    # ── cover art ───────────────────────────────────────────────────────────

    def cover_art(self, track_id: str, cover_path: Optional[str]) -> Optional[str]:
        """The version in the id makes the app ask again when the cover changes."""
        if not cover_path:
            return None
        if cover_path not in self._versions:
            self._versions[cover_path] = mapping.art_version(cover_path)
        version = self._versions[cover_path]
        return f"{track_id}~{version}" if version else None

    def artist_art(self, artist: catalog.Artist) -> Optional[str]:
        covered = any(self.rows[t]["cover_path"] for t in artist.songs if t in self.rows)
        return artist.id if covered else None

    # ── wire shapes ─────────────────────────────────────────────────────────

    def song(self, track_id: str) -> dict:
        """A `Child`."""
        row = self.rows[track_id]
        song = self.whole.song(row)
        album = self.album_of(track_id)
        names = list(song.artists)
        album_artists = list(album.artists) if album else []
        file_path = row["file_path"] or ""
        suffix = Path(file_path).suffix.lower()
        try:
            size = os.path.getsize(file_path)
        except (OSError, ValueError):
            size = None
        duration = row["duration"] or 0
        main = names[0] if names else None
        folder = album_artists[0] if album_artists else main or "Unknown"
        number = f"{song.number:02d} - " if song.number else ""
        parts = [_path_part(folder), *([_path_part(album.title)] if album else []),
                 _path_part(number + (row["title"] or "")) + suffix]
        heard, last = self.plays.get(track_id, (0, None))
        return {
            "id": track_id,
            "parent": album.id if album else artist_id(main) if main else ROOT_ID,
            "isDir": False,
            "title": row["title"] or "",
            "album": album.title if album else None,
            "artist": ", ".join(names),
            "track": song.number,
            "discNumber": song.disc,
            "year": song.year,
            "genre": song.genres[0] if song.genres else None,
            "genres": [{"name": g} for g in song.genres],
            "coverArt": self.cover_art(track_id, row["cover_path"]),
            "size": size,
            "contentType": _AUDIO_TYPES.get(suffix, "audio/mpeg").split(";")[0],
            "suffix": suffix.lstrip("."),
            "duration": duration,
            "bitRate": round(size * 8 / duration / 1000) if size and duration else None,
            "path": "/".join(parts),
            "playCount": heard,
            "played": last,
            "created": row["added_at"] or _UNKNOWN_DATE,
            "starred": self.likes.get(track_id),
            "albumId": album.id if album else None,
            "artistId": artist_id(main) if main else None,
            "type": "music",
            "mediaType": "song",
            "replayGain": sound.replay_gain(track_id),
            "artists": _refs(names),
            "displayArtist": ", ".join(names),
            "albumArtists": _refs(album_artists),
            "displayAlbumArtist": ", ".join(album_artists),
            "explicitStatus": "explicit" if song.explicit else "",
        }

    def songs(self, track_ids: Iterable[str]) -> list[dict]:
        """Those removed since are left out."""
        return [self.song(t) for t in track_ids if t in self.rows]

    def album_id3(self, album: catalog.Album) -> dict:
        genres = self.album_genres(album)
        heard, last = self.album_plays(album)
        kind = _RELEASE_TYPES.get(album.type or "")
        return {
            "id": album.id,
            "name": album.title,
            "artist": ", ".join(album.artists),
            "artistId": artist_id(album.artists[0]) if album.artists else None,
            "coverArt": self.cover_art(album.art_id, album.cover_path),
            "songCount": len(album.songs),
            "duration": album.duration,
            "playCount": heard,
            "played": last or None,
            "created": album.added_at or _UNKNOWN_DATE,
            "year": album.year,
            "genre": genres[0] if genres else None,
            "genres": [{"name": g} for g in genres],
            "artists": _refs(album.artists),
            "displayArtist": ", ".join(album.artists),
            "releaseTypes": [kind] if kind else [],
            "isCompilation": album.type == "compilation" or catalog.VARIOUS_ARTISTS in album.artists,
        }

    def album_dir(self, album: catalog.Album) -> dict:
        """An album as a folder, for the parts of the API that predate ID3 browsing."""
        full = self.album_id3(album)
        return {
            "id": album.id,
            "parent": full["artistId"] or ROOT_ID,
            "isDir": True,
            "title": album.title,
            "album": album.title,
            **{k: full[k] for k in ("artist", "artistId", "coverArt", "year", "genre", "duration",
                                    "playCount", "created")},
        }

    def artist_id3(self, artist: catalog.Artist) -> dict:
        own, guest = self.albums_of(artist)
        return {
            "id": artist.id,
            "name": artist.name,
            "coverArt": self.artist_art(artist),
            "albumCount": len(own) + len(guest),
            "roles": ["albumartist", "artist"] if own else ["artist"],
        }

    def index(self, shape) -> list[dict]:
        """Every artist by initial, each made by `shape(artist)`."""
        letters: dict[str, list[catalog.Artist]] = {}
        for artist in sorted(self.cat.artists.values(),
                             key=lambda a: (fold(_without_article(a.name)), a.id)):
            letters.setdefault(index_letter(artist.name), []).append(artist)
        return [{"name": letter, "artist": [shape(a) for a in letters[letter]]}
                for letter in sorted(letters, key=lambda x: (x == "#", x))]
