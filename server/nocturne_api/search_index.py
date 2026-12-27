"""
Library search: words in any order, without accents and with typos, best first.
The same scoring lives in the app for offline search (lib/searchRank.ts); both
are held together by tests/data/search_cases.json.
"""
from __future__ import annotations

import math
import threading
from typing import Iterable, NamedTuple, Optional

from rapidfuzz import process
from rapidfuzz.distance import OSA

import database as nova_db

from . import catalog, ownership
from .db import connect
from .ids import artist_id
from .names import fold

TITLE, ARTIST, ALBUM = 0, 1, 2
_WEIGHTS = (1.0, 0.9, 0.5)
_EQUAL, _PREFIX, _TYPO, _CONTAINS = 1.0, 0.85, 0.65, 0.55
# A pasted paragraph must not turn into hundreds of vocabulary passes.
_MAX_WORDS = 16
_VARIANT_MARKERS = ("remix", "live", "en vivo", "cover", "karaoke", "sped up", "slowed")


def _max_typos(word: str) -> int:
    return 2 if len(word) >= 8 else 1 if len(word) >= 4 else 0


def _joined(words: tuple[str, ...]) -> list[str]:
    """Names with loose letters as people type them: "C.R.O" is also "cro", "3 Am" "3am", "J. Cole" "jcole"."""
    out: list[str] = []
    i = 0
    while i < len(words):
        end = i
        while end < len(words) and len(words[end]) == 1:
            end += 1
        if end - i > 1:
            out.append("".join(words[i:end]))
        elif end > i:
            if i:
                out.append(words[i - 1] + words[i])
            if end < len(words):
                out.append(words[i] + words[end])
        i = max(end, i + 1)
    return out


class Doc(NamedTuple):
    kind: str
    id: str
    title: str  # the name, for artists and playlists
    artists: tuple[str, ...] = ()
    album: str = ""
    data: object = None


class Hit(NamedTuple):
    doc: Doc
    score: float
    plays: int
    title: str  # folded
    full_name: bool  # the query spells out the whole title, typos allowed


class Index:
    def __init__(self, docs: list[Doc]):
        self.docs = docs
        self._words: dict[str, list[tuple[int, int]]] = {}  # word -> (doc, field)
        self._titles: list[str] = []
        self._squashed: list[str] = []
        self._fields: list[tuple[tuple[int, tuple[str, ...]], ...]] = []
        for i, doc in enumerate(docs):
            title = fold(doc.title)
            fields = [(TITLE, tuple(title.split()))]
            fields += [(ARTIST, tuple(fold(a).split())) for a in doc.artists]
            fields.append((ALBUM, tuple(fold(doc.album).split())))
            for field, words in fields:
                for word in (*words, *_joined(words)):
                    self._words.setdefault(word, []).append((i, field))
            self._titles.append(title)
            self._squashed.append(title.replace(" ", ""))
            self._fields.append(tuple(fields))
        self._vocabulary = list(self._words)
        self._cut: dict[int, tuple[list[str], list[str]]] = {}

    def _beginnings(self, length: int) -> tuple[list[str], list[str]]:
        """(words longer than `length`, their first `length` letters)."""
        found = self._cut.get(length)
        if found is None:
            longer = [w for w in self._vocabulary if len(w) > length]
            found = self._cut[length] = (longer, [w[:length] for w in longer])
        return found

    def _matching_words(self, q: str, alone: bool) -> dict[str, float]:
        """Vocabulary words that `q` matches, with the quality of the match."""
        out: dict[str, float] = {}
        for word in self._vocabulary:
            if word == q:
                out[word] = _EQUAL
            elif (len(q) >= 2 or alone) and word.startswith(q):
                out[word] = _PREFIX
            elif len(q) >= 3 and q in word:
                out[word] = _CONTAINS
        typos = _max_typos(q)
        if typos:
            def near(choices: list[str], words: list[str]) -> None:
                for _, _, n in process.extract(q, choices, scorer=OSA.distance, score_cutoff=typos, limit=None):
                    if out.get(words[n], 0) < _TYPO:
                        out[words[n]] = _TYPO

            near(self._vocabulary, self._vocabulary)
            for length in range(len(q) - typos, len(q) + typos + 1):
                words, starts = self._beginnings(length)
                near(starts, words)
        return out

    def _squashed_matches(self, q: str) -> dict[int, float]:
        """"titimepregunto": the query against titles without their spaces."""
        out: dict[int, float] = {}
        typos = _max_typos(q)
        for i, title in enumerate(self._squashed):
            if title == q:
                out[i] = _EQUAL
            elif title.startswith(q):
                out[i] = _PREFIX
            elif typos and any(OSA.distance(q, title[:n], score_cutoff=typos) <= typos
                               for n in range(len(q) - typos, len(q) + typos + 1)):
                out[i] = _TYPO
            elif q in title:
                out[i] = _CONTAINS
        return out

    def search(self, query: str, plays: Optional[dict[str, int]] = None, allow_miss: bool = False) -> list[Hit]:
        """Matching documents, best first. `allow_miss` lets one word of three or more fail."""
        folded = fold(query)
        words = folded.split()[:_MAX_WORDS]
        if not words or (allow_miss and len(words) < 3):
            return []
        plays = plays or {}
        matches = [self._matching_words(w, len(words) == 1) for w in words]
        # doc -> query word -> best quality * field weight
        scores: dict[int, dict[int, float]] = {}

        def note(doc: int, n: int, value: float) -> None:
            best = scores.setdefault(doc, {})
            if value > best.get(n, 0):
                best[n] = value

        for n, found in enumerate(matches):
            for word, quality in found.items():
                for doc, field in self._words[word]:
                    note(doc, n, quality * _WEIGHTS[field])
        squashed = len(words) == 1 and len(words[0]) >= 5
        if squashed:
            for doc, quality in self._squashed_matches(words[0]).items():
                note(doc, 0, quality * _WEIGHTS[TITLE])

        need = len(words) - 1 if allow_miss else len(words)
        hits: list[Hit] = []
        for i, per_word in scores.items():
            if len(per_word) < need:
                continue
            doc, title = self.docs[i], self._titles[i]
            score = sum(per_word.values()) / len(words)
            if allow_miss:
                score *= 0.6
            if folded in (title, self._squashed[i]):
                score += 0.6
            elif (self._squashed[i] if squashed else title).startswith(folded):
                score += 0.3
            if len(words) > 1 and self._in_order(i, matches):
                score += 0.15
            count = plays.get(doc.id, 0) if doc.kind == "track" else 0
            score += min(0.2, 0.2 * math.log2(1 + count) / 10)
            padded, asked = f" {title} ", f" {folded} "
            if any(f" {m} " in padded and f" {m} " not in asked for m in _VARIANT_MARKERS):
                score -= 0.1
            full_name = doc.kind in ("artist", "album") and (
                folded == self._squashed[i] or self._spells(title, words, squashed))
            hits.append(Hit(doc, score, count, title, full_name))
        hits.sort(key=lambda h: (-h.score, -h.plays, h.title, h.doc.id))
        return hits

    def _in_order(self, i: int, matches: list[dict[str, float]]) -> bool:
        for _, tokens in self._fields[i]:
            for start in range(len(tokens) - len(matches) + 1):
                if all(tokens[start + n] in found for n, found in enumerate(matches)):
                    return True
        return False

    @staticmethod
    def _spells(title: str, words: list[str], squashed: bool) -> bool:
        def same(a: str, b: str) -> bool:
            typos = _max_typos(a)
            return OSA.distance(a, b, score_cutoff=typos) <= typos

        if squashed:
            return same(words[0], title.replace(" ", ""))
        names = title.split()
        if len(names) != len(words):
            return False
        for word in words:
            found = next((n for n in names if same(word, n)), None)
            if found is None:
                return False
            names.remove(found)
        return True


# ---------------------------------------------------------------------------
# The library index, rebuilt when the catalogue changes
# ---------------------------------------------------------------------------

_lock = threading.Lock()
_cached: Optional[tuple[str, Index]] = None


def _build() -> Index:
    cat = catalog.current()
    with nova_db.connect() as conn:
        rows = conn.execute("SELECT id, title, artist, album FROM tracks ORDER BY title").fetchall()
    tracks: list[Doc] = []
    for row in rows:
        names = cat.song(row).artists
        tracks.append(Doc("track", row["id"], row["title"] or "", names, row["album"] or "",
                          tuple(artist_id(n) for n in names)))
    artists = [Doc("artist", a.id, a.name, data=a.name) for a in cat.artists.values() if a.songs]
    albums = [Doc("album", a.id, a.title, a.artists, data=a.id) for a in cat.albums.values()]
    return Index(tracks + artists + albums)


def library_index() -> Index:
    global _cached
    with _lock:
        # Read before the rows: a change that lands while building rebuilds next time.
        version = nova_db.library_version()
        if _cached is None or _cached[0] != version:
            _cached = (version, _build())
        return _cached[1]


def play_counts(user_id: str) -> dict[str, int]:
    with connect() as conn:
        rows = conn.execute(
            "SELECT track_id, COUNT(*) AS n FROM v1_plays WHERE user_id=? GROUP BY track_id", (user_id,)
        ).fetchall()
    return {r["track_id"]: r["n"] for r in rows}


# ---------------------------------------------------------------------------
# One search, grouped as GET /search answers it
# ---------------------------------------------------------------------------

class Results(NamedTuple):
    tracks: list[str]  # track ids
    albums: list[str]  # album ids
    artists: list[str]  # names
    playlists: list[str]  # playlist ids
    top: Optional[dict]


def _top(hits: Iterable[Hit]) -> Optional[dict]:
    hits = list(hits)
    # An artist or album only outranks songs when the query names it completely.
    named = [h for h in hits if h.doc.kind in ("track", "playlist") or h.full_name]
    best = max(named or hits, key=lambda h: (h.score, h.plays, h.doc.kind != "track"), default=None)
    return {"kind": best.doc.kind, "id": best.doc.id} if best else None


def within(hits: list[Hit], cat: catalog.Catalog) -> list[Hit]:
    """Only what is in this catalogue: an account's library."""
    if cat is catalog.current():
        return hits
    known = {"track": cat.songs, "artist": cat.artists, "album": cat.albums}
    return [h for h in hits if h.doc.id in known[h.doc.kind]]


def search(query: str, user_id: str, playlists: list[tuple[str, str]], limit: int) -> Results:
    """`playlists` are the (id, name) pairs this account may see."""
    index, cat = library_index(), ownership.library(user_id)
    lists = Index([Doc("playlist", pid, name) for pid, name in playlists])
    plays = play_counts(user_id)
    hits = within(index.search(query, plays), cat)
    list_hits = lists.search(query)
    if not hits and not list_hits:
        hits = within(index.search(query, plays, allow_miss=True), cat)
        list_hits = lists.search(query, allow_miss=True)

    by_kind: dict[str, list[Hit]] = {"track": [], "album": [], "artist": []}
    for hit in hits:
        by_kind[hit.doc.kind].append(hit)
    tracks = by_kind["track"][:limit]
    artists = {h.doc.id: h.doc.title for h in by_kind["artist"][:10]}
    for hit in tracks:
        for aid, name in zip(hit.doc.data, hit.doc.artists):
            if len(artists) >= 10:
                break
            artists.setdefault(aid, name)
    shown = tracks + by_kind["album"][:10] + by_kind["artist"][:10] + list_hits[:10]
    return Results(
        tracks=[h.doc.id for h in tracks],
        albums=[h.doc.data for h in by_kind["album"][:10]],
        artists=list(artists.values()),
        playlists=[h.doc.id for h in list_hits[:10]],
        top=_top(shown),
    )
