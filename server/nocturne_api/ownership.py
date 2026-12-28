"""
Whose library each song is in, and the log of who added what.

A song without a row in v1_song_scope is in everybody's library: all there were before each account had its own, and
what a scan finds in the folder. What an account adds from then on is only in its library until it shares it; somebody
else who adds the same song gets it at once, and the file is there once. Nothing here deletes a song: one that is in
nobody's library stays on disk, where an administrator sees it.

This keeps libraries tidy, it is not a lock: playing by id works for every account, because a song also arrives in a
playlist, from a friend or listening together. Lists, search, mixes, radio and suggestions are what stay apart.
The lock is for what each account uploads (uploads.py): until it is public it is in no other library, whatever it has here.
"""
from __future__ import annotations

import hashlib
import json
import threading
from contextlib import contextmanager
from contextvars import ContextVar
from datetime import datetime, timezone
from typing import Iterable, Iterator, NamedTuple, Optional

from . import catalog, playlists as pl, uploads
from .db import connect

import database as nova_db  # NOVA's database module (sys.path set by playlists.py)

ACTIONS = ("added", "joined", "shared", "unshared", "removed")


class Adder(NamedTuple):
    user_id: str
    source: str


class ScopeError(Exception):
    def __init__(self, status: int, code: str, message: str):
        super().__init__(message)
        self.status, self.code = status, code


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


# ── Who is adding ────────────────────────────────────────────────────────────

_adder: ContextVar[Optional[Adder]] = ContextVar("nocturne_adder", default=None)


@contextmanager
def adding_as(user_id: str, source: str) -> Iterator[None]:
    """The downloads started inside, and the tasks created there, are this account's."""
    token = _adder.set(Adder(user_id, source))
    try:
        yield
    finally:
        _adder.reset(token)


def adder() -> Optional[Adder]:
    return _adder.get()


def _log(conn, action: str, user_id: Optional[str], source: Optional[str], songs: Iterable[tuple[str, str, str]],
         at: Optional[str] = None) -> None:
    conn.executemany(
        "INSERT INTO v1_song_log(at, user_id, action, source, track_id, title, artist) VALUES (?,?,?,?,?,?,?)",
        [(at or _now(), user_id, action, source, t, title or "", artist or "") for t, title, artist in songs])


def _facts(track_ids: Iterable[str]) -> list[tuple[str, str, str]]:
    rows = nova_db.get_tracks_by_ids(track_ids)
    return [(t, r["title"] or "", r["artist"] or "") for t, r in rows.items()]


def announce(who: Optional[Adder], track: dict) -> None:
    """Right before a new song is stored, so that nobody else sees it for a moment."""
    if who is None:
        return
    lib = nova_db.connect()
    try:
        # One that was hidden comes back as it was, to whoever had it.
        known = lib.execute("SELECT 1 FROM main.tracks WHERE id=? UNION ALL SELECT 1 FROM main.hidden_tracks WHERE id=?",
                            (track["id"], track["id"])).fetchone()
    finally:
        lib.close()
    if known:
        hold(who.user_id, [track["id"]], who.source)
        return
    now = _now()
    with connect() as conn:
        new = conn.execute("INSERT OR IGNORE INTO v1_song_scope(track_id, shared, added_by, added_at, source) VALUES (?,?,?,?,?)",
                           (track["id"], int(_share_new(conn, who.user_id)), who.user_id, now, who.source)).rowcount
        if new:
            conn.execute("INSERT OR IGNORE INTO v1_song_holders(user_id, track_id, added_at) VALUES (?,?,?)",
                         (who.user_id, track["id"], now))
            _log(conn, "added", who.user_id, who.source, [(track["id"], track.get("title"), track.get("artist"))], now)
    if new:
        _changed()


def announce_upload(user_id: str, track_id: str) -> None:
    """`announce` for what an account uploads: only its owner's, whatever they do with what they add, and out of the
    log, which administrators read."""
    now = _now()
    with connect() as conn:
        conn.execute("INSERT OR REPLACE INTO v1_song_scope(track_id, shared, added_by, added_at, source) VALUES (?,0,?,?,'upload')",
                     (track_id, user_id, now))
        conn.execute("INSERT OR IGNORE INTO v1_song_holders(user_id, track_id, added_at) VALUES (?,?,?)", (user_id, track_id, now))
    _changed()


def opened(row: dict, owner: str) -> None:
    """An upload is public now: everybody has it."""
    with connect() as conn:
        conn.execute("INSERT INTO v1_song_scope(track_id, shared, added_by, added_at, source) VALUES (?,1,?,?,'upload')"
                     " ON CONFLICT(track_id) DO UPDATE SET shared=1", (row["id"], owner, _now()))
        _log(conn, "shared", owner, "upload", [(row["id"], row["title"], row["artist"])])
    _changed()


def closed(conn, track_id: str, owner: str) -> None:
    """An upload is only its owner's again."""
    conn.execute("INSERT INTO v1_song_scope(track_id, shared, added_by, added_at, source) VALUES (?,0,?,?,'upload')"
                 " ON CONFLICT(track_id) DO UPDATE SET shared=0", (track_id, owner, _now()))
    conn.execute("DELETE FROM v1_song_holders WHERE track_id=? AND user_id!=?", (track_id, owner))
    conn.execute("INSERT OR IGNORE INTO v1_song_holders(user_id, track_id, added_at) VALUES (?,?,?)", (owner, track_id, _now()))
    conn.execute("DELETE FROM v1_song_log WHERE track_id=?", (track_id,))
    _changed()


def hold(user_id: str, track_ids: Iterable[str], source: Optional[str] = None) -> None:
    """Puts songs that are already here in this account's library. Those of everybody are left as they are."""
    closed_to = uploads.closed_to(user_id)
    ids = [t for t in dict.fromkeys(track_ids) if t not in closed_to]
    now, joined = _now(), []
    with connect() as conn:
        for i in range(0, len(ids), 500):
            chunk = ids[i:i + 500]
            private = [r[0] for r in conn.execute(
                f"SELECT track_id FROM v1_song_scope WHERE shared=0 AND track_id IN ({','.join('?' * len(chunk))})", chunk)]
            joined += [t for t in private if conn.execute(
                "INSERT OR IGNORE INTO v1_song_holders(user_id, track_id, added_at) VALUES (?,?,?)", (user_id, t, now)).rowcount]
    if joined:
        with connect() as conn:
            _log(conn, "joined", user_id, source, _facts(joined), now)
        _changed()


def found_by_scan(user_id: str, tracks: list[dict]) -> None:
    """Files somebody put in the folder: everybody's, only written down."""
    with connect() as conn:
        _log(conn, "added", user_id, "scan", [(t["id"], t.get("title"), t.get("artist")) for t in tracks])


def forget_song(track_id: str) -> None:
    """A download that turned out to be the wrong one was thrown away: as if it had never been."""
    with connect() as conn:
        for table in ("v1_song_scope", "v1_song_holders", "v1_song_log"):
            conn.execute(f"DELETE FROM {table} WHERE track_id=?", (track_id,))
    _changed()


# ── What each account sees ───────────────────────────────────────────────────

_lock = threading.Lock()
_revision = 0
_hidden: dict[str, tuple[tuple[int, int], frozenset[str]]] = {}
_views: dict[tuple[str, bool], tuple[catalog.Catalog, frozenset[str], catalog.Catalog]] = {}
_MAX_VIEWS = 64


def _changed() -> None:
    global _revision
    with _lock:
        _revision += 1


def hidden_from(user_id: str) -> frozenset[str]:
    """The songs of others that are not in this account's library."""
    with _lock:
        revision, kept = (_revision, uploads.revision()), _hidden.get(user_id)
    if kept and kept[0] == revision:
        return kept[1]
    with connect() as conn:
        found = frozenset(r[0] for r in conn.execute(
            "SELECT track_id FROM v1_song_scope s WHERE shared=0 AND NOT EXISTS"
            " (SELECT 1 FROM v1_song_holders h WHERE h.track_id=s.track_id AND h.user_id=?)", (user_id,)))
    found |= uploads.closed_to(user_id)
    with _lock:
        _hidden[user_id] = (revision, found)
    return found


def restored() -> None:
    """The database changed under us (a backup was put back)."""
    _changed()


def _view(user_id: str, hidden: frozenset[str], wide: bool) -> catalog.Catalog:
    full = catalog.current()
    if not any(t in full.songs for t in hidden):
        return full
    with _lock:
        kept = _views.get((user_id, wide))
    if kept and kept[0] is full and kept[1] == hidden:
        return kept[2]
    view = catalog.without(full, hidden)
    with _lock:
        if len(_views) >= _MAX_VIEWS:
            _views.clear()
        _views[(user_id, wide)] = (full, hidden, view)
    return view


def library(user_id: str) -> catalog.Catalog:
    """The catalogue with only the songs of this account's library. Same ids as the whole one."""
    return _view(user_id, hidden_from(user_id), False)


def reachable(account: dict) -> catalog.Catalog:
    """The library and the songs of others this account finds in a playlist, a message or its own history: for the page
    of an album or artist somebody gets to from there."""
    hidden = hidden_from(account["id"])
    if not hidden:
        return catalog.current()
    from . import playlist_access
    lists = list(playlist_access.reachable_playlist_ids(account))
    seen: set[str] = set()
    with nova_db.connect() as lib:
        for i in range(0, len(lists), 500):
            chunk = lists[i:i + 500]
            seen.update(r[0] for r in lib.execute(
                f"SELECT track_id FROM playlist_tracks WHERE playlist_id IN ({','.join('?' * len(chunk))})", chunk))
    with connect() as conn:
        for sql in ("SELECT track_id FROM v1_song_messages WHERE to_id=?", "SELECT DISTINCT track_id FROM v1_plays WHERE user_id=?"):
            seen.update(r[0] for r in conn.execute(sql, (account["id"],)))
    return _view(account["id"], (hidden - seen) | uploads.closed_to(account["id"]), True)


def album(account: dict, album_id: str) -> Optional[catalog.Album]:
    return library(account["id"]).album(album_id) or reachable(account).album(album_id)


def artist(account: dict, artist_id: str) -> tuple[catalog.Catalog, Optional[catalog.Artist]]:
    cat = library(account["id"])
    found = cat.artist(artist_id)
    if not found:
        cat = reachable(account)
        found = cat.artist(artist_id)
    return cat, found


def only_mine(user_id: str, rows: list[dict]) -> list[dict]:
    """Those of these track rows that are in this account's library."""
    hidden = hidden_from(user_id)
    return [r for r in rows if r["id"] not in hidden] if hidden else rows


def digest(user_id: str) -> str:
    """Changes when what is hidden from this account does (for the version of the apps' copy)."""
    hidden = hidden_from(user_id)
    return hashlib.sha1("|".join(sorted(hidden)).encode()).hexdigest()[:12] if hidden else ""


# ── One song ─────────────────────────────────────────────────────────────────

def _song(track_id: str) -> dict:
    row = nova_db.get_track(track_id)
    if not row:
        raise ScopeError(404, "not_found", "Track not found.")
    return row


def _scope_row(track_id: str) -> Optional[dict]:
    with connect() as conn:
        row = conn.execute("SELECT * FROM v1_song_scope WHERE track_id=?", (track_id,)).fetchone()
    return dict(row) if row else None


def scope(account: dict, track_id: str) -> dict:
    _song(track_id)
    row = _scope_row(track_id)
    private = bool(row) and not row["shared"]
    mine = bool(row) and row["added_by"] == account["id"]
    in_library = track_id not in hidden_from(account["id"])
    who, at = (row["added_by"], row["added_at"]) if row else (None, None)
    if not row:
        with connect() as conn:
            first = conn.execute("SELECT user_id, at FROM v1_song_log WHERE track_id=? AND action='added' ORDER BY id LIMIT 1",
                                 (track_id,)).fetchone()
        who, at = (first["user_id"], first["at"]) if first else (None, None)
    upload = uploads.item(track_id)
    return {
        **({"upload": upload["status"]} if upload else {}),
        "inLibrary": in_library,
        "scope": "private" if private else "everyone",
        "mine": mine,
        "addedBy": _named(account, who),
        "addedAt": at,
        "canShare": bool(row) and not upload and (mine or pl.is_admin(account)),
        "canRemove": private and in_library and not upload,
    }


def _named(account: dict, user_id: Optional[str]) -> Optional[dict]:
    """Who it was, for themselves, their friends and administrators: others are not told who has an account."""
    from . import social
    if not user_id or not (user_id == account["id"] or pl.is_admin(account) or social.are_friends(account["id"], user_id)):
        return None
    return social._people([user_id]).get(user_id)


def _not_an_upload(account: dict, song: dict) -> None:
    if uploads.owner_of(song["file_path"]):
        raise ScopeError(409, "is_upload", uploads.message("is_upload", account))


def set_shared(account: dict, track_id: str, shared: bool) -> None:
    song, row = _song(track_id), _scope_row(track_id)
    _not_an_upload(account, song)
    if not row:
        raise ScopeError(409, "not_yours", "This song has always been in everybody's library.")
    if row["added_by"] != account["id"] and not pl.is_admin(account):
        raise ScopeError(403, "forbidden", "Only whoever added it can change that.")
    with connect() as conn:
        if not conn.execute("UPDATE v1_song_scope SET shared=? WHERE track_id=? AND shared!=?",
                            (int(shared), track_id, int(shared))).rowcount:
            return
        if not shared:
            # Whoever made it theirs while it was everybody's keeps it.
            conn.execute("INSERT OR IGNORE INTO v1_song_holders(user_id, track_id, added_at)"
                         " SELECT user_id, track_id, liked_at FROM v1_likes WHERE track_id=?", (track_id,))
        _log(conn, "shared" if shared else "unshared", account["id"], None, [(track_id, song["title"], song["artist"])])
    _changed()


def remove(account: dict, track_id: str) -> None:
    """Out of this account's library, like included. The song stays for whoever else has it."""
    song = _song(track_id)
    row = _scope_row(track_id)
    if not row or row["shared"]:
        raise ScopeError(409, "shared", "This song is in everybody's library.")
    _not_an_upload(account, song)
    with connect() as conn:
        held = conn.execute("DELETE FROM v1_song_holders WHERE user_id=? AND track_id=?", (account["id"], track_id)).rowcount
        conn.execute("DELETE FROM v1_likes WHERE user_id=? AND track_id=?", (account["id"], track_id))
        if held:
            _log(conn, "removed", account["id"], None, [(track_id, song["title"], song["artist"])])
    _changed()


def added_by(user_id: str, offset: int, limit: int) -> tuple[list[dict], int]:
    """What an account added and is still here, newest first: ({row, at, shared, source}, total). Not what it uploaded
    for itself: that has a page of its own, and is not shared from here."""
    with connect() as conn:
        rows = conn.execute("SELECT track_id, shared, added_at, source FROM v1_song_scope WHERE added_by=?"
                            " ORDER BY added_at DESC, track_id", (user_id,)).fetchall()
    songs = nova_db.get_tracks_by_ids([r["track_id"] for r in rows])
    found = [{"row": songs[r["track_id"]], "at": r["added_at"], "shared": bool(r["shared"]), "source": r["source"]}
             for r in rows if r["track_id"] in songs and uploads.owner_of(songs[r["track_id"]]["file_path"]) is None]
    return found[offset:offset + limit], len(found)


# ── What I add goes to everybody ─────────────────────────────────────────────

def _share_new(conn, user_id: str) -> bool:
    row = conn.execute("SELECT share_new FROM v1_library_prefs WHERE user_id=?", (user_id,)).fetchone()
    return bool(row and row[0])


def share_new(user_id: str) -> bool:
    with connect() as conn:
        return _share_new(conn, user_id)


def set_share_new(user_id: str, on: bool) -> None:
    with connect() as conn:
        conn.execute("INSERT INTO v1_library_prefs(user_id, share_new) VALUES (?,?)"
                     " ON CONFLICT(user_id) DO UPDATE SET share_new=excluded.share_new", (user_id, int(on)))


# ── Duplicates (cleanup.py) ──────────────────────────────────────────────────

def plan_merge(conn, keep: str, removed: list[str]) -> dict:
    """What the kept song needs so that nobody loses it: {shared: 0|1 it had, or None, opened, holders added}."""
    ids = [keep, *removed]
    marks = ",".join("?" * len(ids))
    scopes = {r[0]: r[1] for r in conn.execute(f"SELECT track_id, shared FROM v1_song_scope WHERE track_id IN ({marks})", ids)}
    holders: dict[str, set[str]] = {}
    for r in conn.execute(f"SELECT track_id, user_id FROM v1_song_holders WHERE track_id IN ({marks})", ids):
        holders.setdefault(r[0], set()).add(r[1])
    others = set().union(*(holders.get(t, set()) for t in removed))
    return {"open": scopes.get(keep) == 0 and any(scopes.get(t, 1) for t in removed),
            "holders": sorted(others - holders.get(keep, set())) if keep in scopes else []}


def merge(conn, keep: str, plan: dict) -> None:
    if plan["open"]:
        conn.execute("UPDATE v1_song_scope SET shared=1 WHERE track_id=?", (keep,))
    now = _now()
    conn.executemany("INSERT OR IGNORE INTO v1_song_holders(user_id, track_id, added_at) VALUES (?,?,?)",
                     [(user, keep, now) for user in plan["holders"]])
    _changed()


def unmerge(conn, keep: str, plan: dict) -> None:
    if plan["open"]:
        conn.execute("UPDATE v1_song_scope SET shared=0 WHERE track_id=?", (keep,))
    conn.executemany("DELETE FROM v1_song_holders WHERE user_id=? AND track_id=?", [(user, keep) for user in plan["holders"]])
    _changed()


# ── Accounts ─────────────────────────────────────────────────────────────────

def forget_account(user_id: str) -> None:
    """The songs stay; who added them is no longer known."""
    with connect() as conn:
        conn.execute("DELETE FROM v1_song_holders WHERE user_id=?", (user_id,))
        conn.execute("DELETE FROM v1_library_prefs WHERE user_id=?", (user_id,))
        conn.execute("UPDATE v1_song_scope SET added_by=NULL WHERE added_by=?", (user_id,))
        conn.execute("UPDATE v1_song_log SET user_id=NULL WHERE user_id=?", (user_id,))
    _changed()


# ── The log ──────────────────────────────────────────────────────────────────

def log(offset: int, limit: int, user_id: Optional[str] = None, action: Optional[str] = None,
        text: Optional[str] = None) -> tuple[list[dict], int]:
    """Newest first, with the row of the songs that are still here in `row` and the scope they have now in `scope`."""
    where, args = [], []
    for column, value in (("user_id", user_id), ("action", action)):
        if value:
            where.append(f"{column}=?")
            args.append(value)
    if text and (text := text.strip()):
        with nova_db.connect() as lib:
            now = [r[0] for r in lib.execute("SELECT id FROM tracks WHERE instr(lower(title || ' ' || artist), lower(?)) LIMIT 900", (text,))]
        where.append(f"(instr(lower(title || ' ' || artist), lower(?)) OR track_id IN ({','.join('?' * len(now))}))")
        args += [text, *now]
    where.append("track_id NOT IN (SELECT value FROM json_each(?))")
    args.append(json.dumps(list(uploads.unseen())))
    clause = f" WHERE {' AND '.join(where)}"
    with connect() as conn:
        total = conn.execute(f"SELECT COUNT(*) FROM v1_song_log{clause}", args).fetchone()[0]
        rows = [dict(r) for r in conn.execute(f"SELECT * FROM v1_song_log{clause} ORDER BY at DESC, id DESC LIMIT ? OFFSET ?",
                                              (*args, limit, offset))]
        ids = list({r["track_id"] for r in rows})
        shared = dict(conn.execute(f"SELECT track_id, shared FROM v1_song_scope WHERE track_id IN ({','.join('?' * len(ids))})", ids).fetchall())
    songs = nova_db.get_tracks_by_ids(ids)
    for r in rows:
        r["row"] = songs.get(r["track_id"])
        r["scope"] = ("everyone" if shared.get(r["track_id"], 1) else "private") if r["row"] else None
    return rows, total


def write_down_the_past() -> int:
    """Once, on the first start: who added the songs that were already here, as far as the finished tasks tell."""
    with connect() as conn:
        if conn.execute("SELECT 1 FROM v1_song_log LIMIT 1").fetchone():
            return 0
        jobs = conn.execute("SELECT kind, track_ids, created_by, created_at, finished_at FROM v1_jobs WHERE status='done'"
                            " AND kind IN ('youtube_save','rescan') AND created_by IS NOT NULL ORDER BY created_at").fetchall()
        imports = conn.execute("SELECT user_id, started_at, finished_at FROM v1_spotify_imports"
                               " WHERE started_at IS NOT NULL AND finished_at IS NOT NULL ORDER BY started_at").fetchall()
        from_spotify = {r[0] for r in conn.execute("SELECT track_id FROM v1_spotify_track_map WHERE source='youtube'")}
        accounts = {r[0] for r in conn.execute("SELECT id FROM v1_accounts")}
    with nova_db.connect() as lib:
        songs = {r["id"]: dict(r) for r in lib.execute("SELECT id, title, artist, added_at FROM tracks")}
    known: dict[str, tuple[str, Optional[str], str]] = {}  # track id -> (when, who, source)

    def note(track_id: str, user: str, source: str) -> None:
        if track_id in songs and songs[track_id]["added_at"]:
            known.setdefault(track_id, (songs[track_id]["added_at"], user if user in accounts else None, source))

    for job in jobs:
        for track_id in json.loads(job["track_ids"] or "[]"):
            added = songs.get(track_id, {}).get("added_at") or ""
            # A save of a song that was here already is not adding it.
            if job["created_at"] <= added <= (job["finished_at"] or added):
                note(track_id, job["created_by"], "youtube" if job["kind"] == "youtube_save" else "scan")
    for track_id in from_spotify - known.keys():
        added = songs.get(track_id, {}).get("added_at") or ""
        during = {i["user_id"] for i in imports if i["started_at"] <= added <= i["finished_at"]}
        if len(during) == 1:
            note(track_id, during.pop(), "spotify")
    with connect() as conn:
        for track_id, (at, user, source) in sorted(known.items(), key=lambda x: x[1][0]):
            _log(conn, "added", user, source, [(track_id, songs[track_id]["title"], songs[track_id]["artist"])], at)
    return len(known)
