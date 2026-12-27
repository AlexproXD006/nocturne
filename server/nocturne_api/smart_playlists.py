"""
Smart playlists: lists that fill themselves from rules.

Only the rules are stored (nocturne.db, v1_smart_playlists): the songs are worked out on every read.
They are private to their owner and left out of playlists.visible_rows, so mixes and recommendations
don't learn from them. Nothing the client sends ever reaches an SQL statement: rules are matched in Python.
"""
from __future__ import annotations

import hashlib
import json
import secrets
from datetime import datetime, timedelta, timezone
from operator import itemgetter
from typing import Any, Callable, Optional

from . import catalog, lyrics_status, ownership, playlists as pl
from .db import connect
from .ids import _normalise
from .mapping import tracks_to_wire
from .names import fold
from .stats import TZ, parse_ts

import database as nova_db  # NOVA's database module (sys.path set by playlists.py)

PREFIX = "sp_"
MAX_PER_ACCOUNT = 50
MAX_RULES = 20
MAX_NAMES = 20
MAX_NAME = 300
MAX_TEXT = 100
MAX_DAYS = 3650
MAX_LIMIT = 1000
PREVIEW_ITEMS = 20
SORTS = ("random", "added", "title", "artist", "year", "plays", "lastPlayed")


def _now() -> datetime:
    return datetime.now(timezone.utc)


def is_smart(playlist_id: str) -> bool:
    return playlist_id.startswith(PREFIX)


# ---------------------------------------------------------------------------
# Rules
# ---------------------------------------------------------------------------

class RulesError(ValueError):
    """The rules are badly made; the message says which one."""


def _require(ok: bool, message: str) -> None:
    if not ok:
        raise RulesError(message)


def _one_of(value: Any, options: tuple) -> bool:
    return isinstance(value, str) and value in options


def _is_text(value: Any) -> bool:
    return isinstance(value, str) and bool(value.strip())


def _are_names(value: Any) -> bool:
    return (isinstance(value, list) and 1 <= len(value) <= MAX_NAMES
            and all(_is_text(v) and len(v) <= MAX_NAME for v in value))


def _is_short_text(value: Any) -> bool:
    return _is_text(value) and len(value) <= MAX_TEXT


def _is_range(value: Any) -> bool:
    # `type`, not isinstance: true is not a number here.
    return (isinstance(value, list) and len(value) == 2 and all(v is None or type(v) is int for v in value)
            and any(v is not None for v in value))


def _is_days(value: Any) -> bool:
    return type(value) is int and 1 <= value <= MAX_DAYS


def _is_flag(value: Any) -> bool:
    return type(value) is bool


def _is_lyrics(value: Any) -> bool:
    return _one_of(value, ("synced", "any", "none"))


# field -> (operations, value check)
_FIELDS: dict[str, tuple[tuple[str, ...], Callable[[Any], bool]]] = {
    "genre": (("is", "isNot"), _are_names),
    "artist": (("is", "isNot"), _are_names),
    "title": (("contains", "notContains"), _is_short_text),
    "album": (("contains", "notContains"), _is_short_text),
    "year": (("between",), _is_range),
    "duration": (("between",), _is_range),
    "plays": (("between",), _is_range),
    "added": (("inLast", "notInLast"), _is_days),
    "lastPlayed": (("inLast", "notInLast"), _is_days),
    "liked": (("is",), _is_flag),
    "explicit": (("is",), _is_flag),
    "lyrics": (("is",), _is_lyrics),
}


def check_rules(rules: Any) -> dict:
    """`rules` as sent by a client, or RulesError."""
    _require(isinstance(rules, dict) and set(rules) == {"match", "rules", "sort", "order", "limit"},
             "rules must have exactly match, rules, sort, order and limit.")
    _require(_one_of(rules["match"], ("all", "any")), "match must be all or any.")
    _require(_one_of(rules["sort"], SORTS), f"sort must be one of {', '.join(SORTS)}.")
    _require(_one_of(rules["order"], ("asc", "desc")), "order must be asc or desc.")
    limit = rules["limit"]
    _require(limit is None or (type(limit) is int and 1 <= limit <= MAX_LIMIT),
             f"limit must be 1–{MAX_LIMIT} or null.")
    items = rules["rules"]
    _require(isinstance(items, list) and len(items) <= MAX_RULES, f"rules must be a list of at most {MAX_RULES}.")
    for n, rule in enumerate(items, 1):
        _require(isinstance(rule, dict) and set(rule) == {"field", "op", "value"},
                 f"Rule {n} must have exactly field, op and value.")
        _require(_one_of(rule["field"], tuple(_FIELDS)), f"Rule {n}: unknown field.")
        ops, valid = _FIELDS[rule["field"]]
        _require(_one_of(rule["op"], ops), f"Rule {n}: {rule['field']} only allows {', '.join(ops)}.")
        _require(valid(rule["value"]), f"Rule {n}: invalid value for {rule['field']}.")
    return rules


# ---------------------------------------------------------------------------
# Songs
# ---------------------------------------------------------------------------

class _Song:
    __slots__ = ("row", "facts", "added", "plays", "last", "liked", "lyrics")

    def __init__(self, row: dict, facts: catalog.Song, plays: int, last: Optional[datetime], liked: bool):
        self.row = row
        self.facts = facts
        self.added = parse_ts(row["added_at"]) if row["added_at"] else None
        self.plays = plays
        self.last = last
        self.liked = liked
        self.lyrics = lyrics_status.NONE


class _Library:
    """Everything the rules look at, loaded once for all the lists of one request."""

    def __init__(self, account_id: str, rule_sets: list[dict]):
        with nova_db.connect() as conn:
            rows = ownership.only_mine(account_id, [dict(r) for r in conn.execute("SELECT * FROM tracks")])
        with connect() as conn:
            plays = {r["track_id"]: (r["plays"], parse_ts(r["last"])) for r in conn.execute(
                "SELECT track_id, COUNT(*) AS plays, MAX(played_at) AS last FROM v1_plays"
                " WHERE user_id=? GROUP BY track_id", (account_id,))}
            self.liked = {r["track_id"] for r in conn.execute(
                "SELECT track_id FROM v1_likes WHERE user_id=?", (account_id,))}
        cat = catalog.current()
        self.songs = [_Song(r, cat.song(r), *plays.get(r["id"], (0, None)), r["id"] in self.liked) for r in rows]
        # One stat per song: only when a rule asks for it.
        if any(rule["field"] == "lyrics" for rules in rule_sets for rule in rules["rules"]):
            statuses = lyrics_status.compute(rows)
            for song in self.songs:
                song.lyrics = statuses[song.row["id"]][0]


def _contains(column: str, needle: str) -> Callable[[_Song], bool]:
    folded = fold(needle)
    if folded:
        return lambda s: folded in fold(s.row[column])
    exact = _normalise(needle)  # symbols only ("÷")
    return lambda s: exact in _normalise(s.row[column] or "")


def _between(get: Callable[[_Song], Optional[float]], low: Optional[int],
             high: Optional[int]) -> Callable[[_Song], bool]:
    def test(song: _Song) -> bool:
        value = get(song)
        return value is not None and (low is None or value >= low) and (high is None or value <= high)

    return test


def _predicate(rule: dict, now: datetime) -> Callable[[_Song], bool]:
    field, op, value = rule["field"], rule["op"], rule["value"]
    if field in ("genre", "artist"):
        if field == "genre":
            wanted = {g.casefold() for g in value}
            found = lambda s: any(g.casefold() in wanted for g in s.facts.genres)  # noqa: E731
        else:
            wanted = {catalog.name_key(a) for a in value}
            found = lambda s: any(catalog.name_key(a) in wanted for a in s.facts.artists)  # noqa: E731
        return found if op == "is" else lambda s: not found(s)
    if field in ("title", "album"):
        has = _contains(field, value)
        return has if op == "contains" else lambda s: not has(s)
    if field == "year":
        return _between(lambda s: s.facts.year, *value)
    if field == "duration":
        return _between(lambda s: s.row["duration"] or None, *value)
    if field == "plays":
        return _between(lambda s: s.plays, *value)
    if field in ("added", "lastPlayed"):
        cutoff = now - timedelta(days=value)
        get = (lambda s: s.added) if field == "added" else (lambda s: s.last)
        if op == "inLast":
            return lambda s: get(s) is not None and get(s) >= cutoff
        if field == "lastPlayed":  # never played counts as not played lately
            return lambda s: s.last is None or s.last < cutoff
        return lambda s: s.added is not None and s.added < cutoff
    if field == "liked":
        return lambda s: s.liked is value
    if field == "explicit":  # unknown passes for "not explicit" only
        return lambda s: bool(s.facts.explicit) is value
    if value == "synced":
        return lambda s: s.lyrics == lyrics_status.SYNCED
    with_lyrics = (lyrics_status.SYNCED, lyrics_status.PLAIN)
    return lambda s: (s.lyrics in with_lyrics) is (value == "any")


def _artist_key(song: _Song) -> Optional[str]:
    return catalog.name_key(song.facts.artists[0]) if song.facts.artists else None


# Most significant first; None = no data, which goes last in both directions.
_SORT_KEYS: dict[str, tuple[Callable[[_Song], Any], ...]] = {
    "added": (lambda s: s.added,),
    "title": (lambda s: catalog.name_key(s.row["title"] or "") or None,),
    "artist": (_artist_key, lambda s: catalog.name_key(s.row["album"] or "") or None,
               lambda s: s.facts.disc, lambda s: s.facts.number),
    "year": (lambda s: s.facts.year,),
    "plays": (lambda s: s.plays,),
    "lastPlayed": (lambda s: s.last,),
}


def _ordered(songs: list[_Song], rules: dict, seed: str, now: datetime) -> list[_Song]:
    songs = sorted(songs, key=lambda s: s.row["id"])
    if rules["sort"] == "random":
        # A fixed place per song and day: one that stops matching doesn't move the rest.
        day = now.astimezone(TZ).date().isoformat()
        songs.sort(key=lambda s: hashlib.sha1(f"{seed}|{day}|{s.row['id']}".encode()).digest())
        return songs
    # Stable passes from the least significant key; ties stay by id. Only the first key is
    # turned round: from Z to A, an artist's albums still go from first to last track.
    keys = _SORT_KEYS[rules["sort"]]
    for key in reversed(keys):
        known, unknown = [], []
        for song in songs:
            value = key(song)
            if value is None:
                unknown.append(song)
            else:
                known.append((value, song))
        known.sort(key=itemgetter(0), reverse=key is keys[0] and rules["order"] == "desc")
        songs = [song for _, song in known] + unknown
    return songs


def _evaluate(library: _Library, rules: dict, seed: str, now: datetime) -> tuple[int, list[_Song]]:
    """(how many match, those left after sorting and the limit)."""
    tests = [_predicate(rule, now) for rule in rules["rules"]]
    combine = all if rules["match"] == "all" else any
    found = [s for s in library.songs if not tests or combine(test(s) for test in tests)]
    return len(found), _ordered(found, rules, seed, now)[:rules["limit"]]


# ---------------------------------------------------------------------------
# Storage
# ---------------------------------------------------------------------------

def _row(row) -> dict:
    return dict(row, rules=json.loads(row["rules"]))


def rows(owner_id: str) -> list[dict]:
    with connect() as conn:
        return [_row(r) for r in conn.execute(
            "SELECT * FROM v1_smart_playlists WHERE owner_id=? ORDER BY created_at DESC, id", (owner_id,))]


def get(playlist_id: str, owner_id: str) -> Optional[dict]:
    with connect() as conn:
        row = conn.execute("SELECT * FROM v1_smart_playlists WHERE id=? AND owner_id=?",
                           (playlist_id, owner_id)).fetchone()
    return _row(row) if row else None


def create(owner_id: str, name: str, description: Optional[str], rules: dict) -> Optional[dict]:
    """The new list, or None when the account already has as many as allowed."""
    playlist_id = PREFIX + secrets.token_hex(12)
    now = pl._now()
    with connect() as conn:
        # Counted in the same statement: two requests at once can't go over the maximum.
        added = conn.execute(
            "INSERT INTO v1_smart_playlists(id, owner_id, name, description, rules, created_at, updated_at)"
            " SELECT ?,?,?,?,?,?,? WHERE (SELECT COUNT(*) FROM v1_smart_playlists WHERE owner_id=?) < ?",
            (playlist_id, owner_id, name, description or None, json.dumps(rules), now, now,
             owner_id, MAX_PER_ACCOUNT)).rowcount
    return get(playlist_id, owner_id) if added else None


def update(playlist_id: str, owner_id: str, *, name: Optional[str] = None, description: Optional[str] = None,
           set_description: bool = False, rules: Optional[dict] = None) -> None:
    fields, args = ["updated_at=?"], [pl._now()]
    if name is not None:
        fields.append("name=?")
        args.append(name)
    if set_description:
        fields.append("description=?")
        args.append(description or None)
    if rules is not None:
        fields.append("rules=?")
        args.append(json.dumps(rules))
    with connect() as conn:
        conn.execute(f"UPDATE v1_smart_playlists SET {', '.join(fields)} WHERE id=? AND owner_id=?",
                     (*args, playlist_id, owner_id))


def delete(playlist_id: str, owner_id: str) -> None:
    with connect() as conn:
        conn.execute("DELETE FROM v1_smart_playlists WHERE id=? AND owner_id=?", (playlist_id, owner_id))


def delete_all(owner_id: str) -> None:
    with connect() as conn:
        conn.execute("DELETE FROM v1_smart_playlists WHERE owner_id=?", (owner_id,))


# ---------------------------------------------------------------------------
# Wire
# ---------------------------------------------------------------------------

def _wire(row: dict, songs: list[_Song], owner_name: str) -> dict:
    covers: list[tuple[str, str]] = []
    seen: set[str] = set()
    for song in songs:
        cover = song.row["cover_path"]
        if cover and cover not in seen:
            seen.add(cover)
            covers.append((song.row["id"], cover))
            if len(covers) >= pl.ARTWORK_COVERS * 3:
                break
    obj = {
        "id": row["id"],
        "name": row["name"],
        "artwork": pl._artwork(covers),
        "trackCount": len(songs),
        "editable": False,  # apps without smart lists show it read only
        "smart": True,
        "rules": row["rules"],
        "owner": {"id": row["owner_id"], "name": owner_name},
    }
    if row["description"]:
        obj["description"] = row["description"]
    return obj


def summaries(account: dict, lists: list[dict]) -> list[dict]:
    """The wire summaries of these lists of the account, in the same order."""
    if not lists:
        return []
    library = _Library(account["id"], [row["rules"] for row in lists])
    name = pl._account_names([account["id"]]).get(account["id"], "")
    now = _now()
    return [_wire(row, _evaluate(library, row["rules"], row["id"], now)[1], name) for row in lists]


def detail(account: dict, row: dict) -> dict:
    library = _Library(account["id"], [row["rules"]])
    songs = _evaluate(library, row["rules"], row["id"], _now())[1]
    obj = _wire(row, songs, pl._account_names([account["id"]]).get(account["id"], ""))
    obj["tracks"] = [dict(wire, entryId=f"{row['id']}:{wire['id']}")
                     for wire in tracks_to_wire([s.row for s in songs], library.liked)]
    return obj


def track_ids(account_id: str, lists: list[dict]) -> dict[str, list[str]]:
    """list id -> the ids of the songs it has now, in order."""
    if not lists:
        return {}
    library = _Library(account_id, [row["rules"] for row in lists])
    now = _now()
    return {row["id"]: [s.row["id"] for s in _evaluate(library, row["rules"], row["id"], now)[1]] for row in lists}


def preview(account: dict, rules: dict, playlist_id: Optional[str] = None) -> dict:
    """`playlist_id`: the list being edited, so that its random order is the same."""
    library = _Library(account["id"], [rules])
    matching, songs = _evaluate(library, rules, playlist_id or "preview", _now())
    return {
        "matching": matching,
        "total": len(songs),
        "items": tracks_to_wire([s.row for s in songs[:PREVIEW_ITEMS]], library.liked),
    }
