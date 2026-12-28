"""
Library cleanup: proposes fixes for messy song data, duplicates and missing covers; an
administrator applies them and can undo every one, also after a restart.

Music files are never touched and Spotify is never called: everything happens in library.db
and nocturne.db. A change is journalled as `applying` before any data moves.
"""
from __future__ import annotations

import hashlib
import json
import logging
import os
import re
import secrets
import sqlite3
import threading
import time
import unicodedata
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable, Optional

import cover_art
import database as nova_db

from . import backups, catalog, lifecycle, ownership, uploads
from . import spotify_catalog as sc
from .db import connect
from .ids import artist_id
from .mapping import _parse_artists
from .names import fold

logger = logging.getLogger("nocturne.cleanup")

_LYRICS_CONFIDENCE = 0.9
_LOCAL_CONFIDENCE = 0.4
_TITLE_DUPLICATE_CONFIDENCE = 0.8
_SAME_LENGTH_S = 3
_BATCH_OPEN_S = 3600
_TEXT = ("title", "artist", "album")
# The row fields a proposal is made from: if one changes, the proposal is stale.
_BASIS = ("id", "title", "artist", "album", "cover_path")
_DUPLICATE_BASIS = ("id", "title", "artist", "album", "duration", "file_path")
_BRACKETS_RE = re.compile(r"\(([^()]*)\)|\[([^\[\]]*)\]")

_scan_lock = threading.Lock()
_write_lock = threading.Lock()  # one batch of changes or undos at a time
_progress = {"done": 0, "total": 0}
_batches: dict[str, tuple[str, float]] = {}  # batch id -> (account, start); its backup is made


class CleanupError(Exception):
    """Why one proposal or change could not be applied or undone."""


class Stale(Exception):
    """The songs changed since the proposal was made."""


class UnknownBatch(Exception):
    """Not a batch this account can still add to."""


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _new_id(prefix: str) -> str:
    return prefix + secrets.token_hex(10)


def _marks(items: list) -> str:
    return ",".join("?" * len(items))


def _basis(kind: str, rows: list[dict]) -> str:
    fields = _DUPLICATE_BASIS if kind == "duplicate" else _BASIS
    data = [[r.get(f) for f in fields] for r in sorted(rows, key=lambda r: r["id"])]
    return hashlib.sha1(json.dumps([kind, data]).encode()).hexdigest()


# ---------------------------------------------------------------------------
# What to propose
# ---------------------------------------------------------------------------

def keep_versions(new_title: str, old_title: str) -> str:
    """`new_title` plus the version marks (Remix, En vivo...) of `old_title` that it lacks."""
    have = set(cover_art.canonical_versions(new_title))
    old = unicodedata.normalize("NFKC", old_title or "")
    extra: list[str] = []
    for group in _BRACKETS_RE.finditer(old):
        inner = (group.group(1) or group.group(2) or "").strip()
        if set(cover_art.canonical_versions(inner)) <= have:
            continue
        if cover_art.NOISE_RE.search(inner):  # "Official Live Video": only "Live" is worth keeping
            extra += [m.group(0) for m in cover_art.VERSION_RE.finditer(inner)
                      if not set(cover_art.canonical_versions(m.group(0))) <= have]
        else:
            extra.append(inner)
        have.update(cover_art.canonical_versions(inner))
    for match in cover_art.VERSION_RE.finditer(_BRACKETS_RE.sub(" ", old)):
        found = set(cover_art.canonical_versions(match.group(0)))
        if not found <= have:
            extra.append(match.group(0))
            have.update(found)
    return new_title + "".join(f" ({e})" for e in extra)


def _suspicious(row: dict) -> bool:
    title, artist = row.get("title") or "", (row.get("artist") or "").strip()
    if not artist or not (row.get("album") or "").strip() or cover_art.NOISE_RE.search(title):
        return True
    return any(re.match(rf"\s*{re.escape(name)}\s*[-–—]", title, re.I)
               for name in {artist, *_parse_artists(artist)})


def _after(row: dict, title: str, artist: Optional[str], album: Optional[str]) -> Optional[dict]:
    """The data of a proposal, or None when it would change nothing."""
    if not album or sc.in_other_album(row, title, album):
        album = row.get("album")
    after = {"title": keep_versions(title, row.get("title") or ""), "artist": artist or row.get("artist"), "album": album}
    return after if any(after[k] != row.get(k) for k in _TEXT) else None


def _readings(row: dict) -> list[cover_art.Guess]:
    """The ways to read the title. A single artist that the title does not name doesn't count: it may
    be the channel that uploaded the video."""
    title, artist = row.get("title") or "", row.get("artist") or ""
    guesses = cover_art.clean_query(title, artist, row.get("album"))
    if "," not in artist:
        written = fold(title).replace(" ", "")
        for guess in guesses:
            guess.artists = [a for a in guess.artists if fold(a).replace(" ", "") in written]
    return guesses


def _known(name: str) -> Optional[str]:
    """The name as the library writes it, if it already has that artist."""
    artist = catalog.current().artist(artist_id(name))
    return artist.name if artist else None


def _credits(row: dict, found: cover_art.Candidate) -> str:
    """The artists of a match and those that the song itself names: Deezer's search only gives the main one."""
    own = next((g.artists for g in _readings(row) if g.artists and cover_art.same_title(g.title, found.title)), [])

    def spelled(name: str) -> str:
        """As the match writes it, unless that is only a similar name and the library knows this one."""
        near = [f for f in found.artists if cover_art.artist_overlap([f], [name])]
        return next((f for f in near if catalog.name_key(f) == catalog.name_key(name)), None) \
            or _known(name) or (near[0] if near else name)

    others = [f for f in found.artists if not own or not cover_art.artist_overlap([f], own)]
    return ", ".join(dict.fromkeys([spelled(name) for name in own] + others))


def _data_proposal(row: dict, meta: Optional[dict], lyrics: Optional[dict],
                   find: Callable[[], Optional[cover_art.Match]]) -> Optional[tuple[str, float, dict]]:
    """(source, confidence, after) for a song whose title, artist or album look wrong."""
    cover = not sc.is_official(row.get("cover_path"))
    if meta:
        # A Spotify song is only wrong when it differs from what Spotify says.
        change = sc.metadata_change(row, meta, known=True)
        after = change and _after(row, change["new_title"], change["new_artist"], change["new_album"])
        if not after:
            return None
        if cover and meta.get("image"):
            after["coverUrl"] = meta["image"]
        return "spotify", 1.0, after
    if not _suspicious(row):
        return None
    if lyrics and (lyrics.get("clean_title") or "").strip():
        after = _after(row, lyrics["clean_title"].strip(), lyrics["clean_artist"], lyrics["clean_album"])
        if after:
            return "spotify", lyrics["confidence"], after
    match = find()
    if match and not match.breakdown.get("version_mismatch"):  # what a remix is called says nothing of the song
        found = match.candidate
        after = found.title and _after(row, found.title, _credits(row, found), found.album)
        if after:
            if cover:
                after["coverUrl"] = found.art_url_max
            return found.source, round(match.confidence, 3), after
    readings = _readings(row)
    if readings:
        # "Song - Artist" or "Artist - Song": the side that the library has as an artist tells.
        best = next((g for g in readings if g.artists and _known(g.artists[0])), readings[0])
        after = _after(row, best.title, ", ".join(_known(a) or a for a in best.artists), row.get("album"))
        if after:
            return "local", _LOCAL_CONFIDENCE, after
    return None


def _cover_proposal(row: dict, meta: Optional[dict],
                    find: Callable[[], Optional[cover_art.Match]]) -> Optional[tuple[str, float, dict]]:
    if sc.is_official(row.get("cover_path")):
        return None
    if meta and meta.get("image"):
        return "spotify", 1.0, {"coverUrl": meta["image"]}
    match = find()
    if match:
        return match.candidate.source, round(match.confidence, 3), {"coverUrl": match.candidate.art_url_max}
    return None


def _finder(row: dict) -> Callable[[], Optional[cover_art.Match]]:
    """The cover_art lookup of a song, asked at most once; rejected candidates are None."""
    cache: list = []

    def find() -> Optional[cover_art.Match]:
        if not cache:
            match = cover_art.find_best_cover(row.get("title"), row.get("artist"), row.get("duration"),
                                              row.get("album"))
            ok = match.candidate and cover_art.decide(match.confidence) != cover_art.DECISION_NO_MATCH
            cache.append(match if ok else None)
        return cache[0]

    return find


def _lossless(path: str) -> bool:
    ext = Path(path).suffix.lower()
    if ext in (".flac", ".wav", ".alac"):
        return True
    if ext != ".m4a":
        return False
    try:
        from mutagen.mp4 import MP4
        return MP4(path).info.codec == "alac"
    except Exception:
        return False


def _keep_order(row: dict, spotify_ids: set[str]) -> tuple:
    """Sort key of a group of duplicates: the first one is kept."""
    path = row.get("file_path") or ""
    try:
        size = os.path.getsize(path)
    except OSError:
        size = 0
    duration = row.get("duration") or 0
    return (row["id"] not in spotify_ids, not _lossless(path), -(size / duration if duration else 0),
            -(row.get("play_count") or 0), row.get("added_at") or "~", row["id"])


def _duplicates(rows: list[dict], isrcs: dict[str, set[str]]) -> list[list[dict]]:
    """Groups of songs that are the same recording: same ISRC, or same title, artist and version
    with about the same length."""
    parent = {r["id"]: r["id"] for r in rows}

    def root(i: str) -> str:
        while parent[i] != i:
            parent[i] = parent[parent[i]]
            i = parent[i]
        return i

    by_isrc: dict[str, str] = {}
    by_title: dict[tuple, list[dict]] = {}
    for row in rows:
        for isrc in isrcs.get(row["id"], ()):
            parent[root(row["id"])] = root(by_isrc.setdefault(isrc, row["id"]))
        guesses = cover_art.clean_query(row.get("title"), row.get("artist"), row.get("album"))
        if guesses and guesses[0].artists and row.get("duration"):
            title, artists = guesses[0].key()
            by_title.setdefault((title, artists[0], frozenset(guesses[0].versions)), []).append(row)
    for same in by_title.values():
        first = None
        for row in sorted(same, key=lambda r: r["duration"]):
            if first is None or row["duration"] - first["duration"] > _SAME_LENGTH_S:
                first = row
            parent[root(row["id"])] = root(first["id"])
    groups: dict[str, list[dict]] = {}
    for row in rows:
        groups.setdefault(root(row["id"]), []).append(row)
    return [g for g in groups.values() if len(g) > 1]


# ---------------------------------------------------------------------------
# Scan
# ---------------------------------------------------------------------------

def begin_scan() -> bool:
    if not _scan_lock.acquire(blocking=False):
        return False
    _progress.update(done=0, total=0)
    return True


def end_scan() -> None:
    _scan_lock.release()


def scan_state() -> dict:
    with connect() as conn:
        last = conn.execute("SELECT MAX(finished_at) FROM v1_jobs WHERE kind='cleanup' AND status='done'").fetchone()
    return {"running": _scan_lock.locked(), **_progress, "finishedAt": last[0]}


def scan(progress: Callable[[int, int], None]) -> None:
    """Replace the open proposals with what the library needs now."""
    # What accounts upload is left to its owners: one that stops being public takes with it whatever was merged into it.
    rows = [r for r in nova_db.get_all_tracks() if uploads.owner_of(r["file_path"]) is None]
    with connect() as conn:
        maps = sc.track_map(conn)
        metas = sc.load_meta(conn, [m["spotify_track_id"] for m in maps])
        lyrics = {r["track_id"]: dict(r) for r in conn.execute(
            "SELECT * FROM v1_lyrics_lookup_meta WHERE confidence >= ?", (_LYRICS_CONFIDENCE,))}
        ignored = _ignored(conn)
    primary = sc.primary_spotify_ids(maps, metas)
    proposals: list[tuple] = []

    def propose(kind: str, track_id: str, confidence: float, basis: str, payload: dict) -> None:
        proposals.append((_new_id("cl_"), kind, track_id, confidence, basis, json.dumps(payload)))

    _progress.update(done=0, total=len(rows))
    for done, row in enumerate(rows, 1):
        if lifecycle.stop_event.is_set():
            raise RuntimeError("interrupted: the server is stopping")
        meta = metas.get(primary.get(row["id"]))
        find = _finder(row)
        try:
            for kind in ("data", "cover"):
                basis = _basis(kind, [row])
                if (kind, basis) in ignored:
                    continue
                found = (_data_proposal(row, meta, lyrics.get(row["id"]), find) if kind == "data"
                         else _cover_proposal(row, meta, find))
                if found:
                    source, confidence, after = found
                    propose(kind, row["id"], confidence, basis, {"source": source, "after": after})
                    break  # a data proposal already brings the cover
        except Exception as exc:  # one odd song never stops the scan
            logger.warning("cleanup: %s skipped: %s", row["id"], exc)
        _progress["done"] = done
        progress(done, len(rows))

    isrcs: dict[str, set[str]] = {}
    for m in maps:
        isrc = (metas.get(m["spotify_track_id"]) or {}).get("isrc")
        if isrc:
            isrcs.setdefault(m["track_id"], set()).add(isrc.upper())
    spotify_ids = {m["track_id"] for m in maps}
    for group in _duplicates(rows, isrcs):
        group.sort(key=lambda r: _keep_order(r, spotify_ids))
        same_isrc = bool(set.intersection(*(isrcs.get(r["id"], set()) for r in group)))
        propose("duplicate", group[0]["id"], 1.0 if same_isrc else _TITLE_DUPLICATE_CONFIDENCE,
                _basis("duplicate", group),
                {"source": "isrc" if same_isrc else "title", "tracks": [r["id"] for r in group],
                 "keep": group[0]["id"]})
    _store(proposals)


def _ignored(conn: sqlite3.Connection) -> set[tuple[str, str]]:
    return {(r["kind"], r["basis"]) for r in conn.execute(
        "SELECT kind, basis FROM v1_cleanup_proposals WHERE status='ignored'")}


def _store(proposals: list[tuple]) -> None:
    with connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        ignored = _ignored(conn)  # some may have been ignored while the scan ran
        conn.execute("DELETE FROM v1_cleanup_proposals WHERE status='open'")
        conn.executemany(
            "INSERT INTO v1_cleanup_proposals(id, kind, track_id, confidence, basis, payload, status, created_at)"
            " VALUES (?,?,?,?,?,?,'open',?)",
            [(*p, _now()) for p in proposals if (p[1], p[4]) not in ignored])


# ---------------------------------------------------------------------------
# Proposals
# ---------------------------------------------------------------------------

def _payload_ids(kind: str, track_id: str, payload: dict) -> list[str]:
    return payload["tracks"] if kind == "duplicate" else [track_id]


def open_proposals() -> list[dict]:
    """The open proposals, surest first, with the rows of their songs (gone or changed songs left out)."""
    with connect() as conn:
        found = conn.execute("SELECT * FROM v1_cleanup_proposals WHERE status='open'"
                             " ORDER BY confidence DESC, rowid").fetchall()
    items = [(p, json.loads(p["payload"])) for p in found]
    rows = nova_db.get_tracks_by_ids(
        i for p, payload in items for i in _payload_ids(p["kind"], p["track_id"], payload))
    out = []
    for p, payload in items:
        ids = _payload_ids(p["kind"], p["track_id"], payload)
        if all(i in rows for i in ids) and _basis(p["kind"], [rows[i] for i in ids]) == p["basis"]:
            out.append({"id": p["id"], "kind": p["kind"], "confidence": p["confidence"],
                        "payload": payload, "rows": [rows[i] for i in ids]})
    return out


def usage_counts(track_ids: list[str]) -> dict[str, dict]:
    """How many accounts like each song and how many playlists hold it."""
    out = {i: {"likes": 0, "playlists": 0} for i in track_ids}
    with connect() as conn:
        for r in conn.execute(f"SELECT track_id, COUNT(*) FROM v1_likes WHERE track_id IN ({_marks(track_ids)})"
                              " GROUP BY track_id", track_ids):
            out[r[0]]["likes"] = r[1]
    with nova_db.connect() as lib:
        for r in lib.execute("SELECT track_id, COUNT(DISTINCT playlist_id) FROM playlist_tracks"
                             f" WHERE track_id IN ({_marks(track_ids)}) GROUP BY track_id", track_ids):
            out[r[0]]["playlists"] = r[1]
    return out


def ignore(ids: list[str]) -> None:
    with connect() as conn:
        conn.executemany("UPDATE v1_cleanup_proposals SET status='ignored' WHERE id=?", [(i,) for i in ids])


# ---------------------------------------------------------------------------
# Apply
# ---------------------------------------------------------------------------

def _start_batch(by: str) -> str:
    """One backup for everything applied under the returned id."""
    backups.auto(force=True)
    now = time.monotonic()
    for old in [b for b, (_, start) in _batches.items() if now - start >= _BATCH_OPEN_S]:
        del _batches[old]
    batch = _new_id("cb_")
    _batches[batch] = (by, now)
    return batch


def _continue_batch(batch: str, by: str) -> str:
    owner, start = _batches.get(batch, (None, 0.0))
    if owner != by or time.monotonic() - start >= _BATCH_OPEN_S:
        raise UnknownBatch()
    return batch


def apply(items: list[dict], by: str, batch_id: Optional[str] = None) -> dict:
    """Apply each {id, after, keep} on its own: one that fails does not stop the others.
    With `batch_id` they are added to that batch, under the backup it already made."""
    applied: list[str] = []
    stale: list[str] = []
    failed: list[dict] = []
    with _write_lock, lifecycle.hold():
        batch = _start_batch(by) if batch_id is None else _continue_batch(batch_id, by)
        for item in items:
            try:
                _apply_one(item, batch, by)
                applied.append(item["id"])
            except Stale:
                with connect() as conn:
                    conn.execute("DELETE FROM v1_cleanup_proposals WHERE id=?", (item["id"],))
                stale.append(item["id"])
            except CleanupError as exc:
                failed.append({"id": item["id"], "message": str(exc)})
            except Exception as exc:
                logger.exception("cleanup: could not apply %s", item["id"])
                failed.append({"id": item["id"], "message": str(exc)})
    return {"batchId": batch, "applied": applied, "stale": stale, "failed": failed}


def _apply_one(item: dict, batch: str, by: str) -> None:
    with connect() as conn:
        p = conn.execute("SELECT * FROM v1_cleanup_proposals WHERE id=? AND status='open'",
                         (item["id"],)).fetchone()
    if p is None:
        raise CleanupError("This suggestion is no longer there.")
    payload = json.loads(p["payload"])
    ids = _payload_ids(p["kind"], p["track_id"], payload)
    found = nova_db.get_tracks_by_ids(ids)
    rows = [found[i] for i in ids if i in found]
    if len(rows) != len(ids) or _basis(p["kind"], rows) != p["basis"]:
        raise Stale()
    if p["kind"] == "duplicate":
        keep = item.get("keep") or payload["keep"]
        if keep not in ids:
            raise CleanupError("The song to keep is not one of these.")
        _merge(rows, keep, batch, by)
    else:
        after = dict(payload["after"])
        if p["kind"] == "data":
            after.update(item.get("after") or {})
        _change_fields(p["kind"], rows[0], after, batch, by)
    with connect() as conn:
        conn.execute("DELETE FROM v1_cleanup_proposals WHERE id=?", (item["id"],))


def _run(kind: str, summary: dict, journal: dict, forward: Callable[[], None], batch: str, by: str) -> None:
    """Journal first, then change the data; whatever fails half way is undone at once."""
    change_id = journal["id"]
    with connect() as conn:
        conn.execute(
            "INSERT INTO v1_cleanup_changes(id, batch_id, kind, summary, journal, state, created_by, created_at)"
            " VALUES (?,?,?,?,?,'applying',?,?)",
            (change_id, batch, kind, json.dumps(summary), json.dumps(journal), by, _now()))
    try:
        forward()
        with connect() as conn:
            conn.execute("UPDATE v1_cleanup_changes SET state='applied' WHERE id=?", (change_id,))
    except BaseException:
        try:
            try:
                _revert(kind, journal)
            except CleanupError as exc:  # someone else's edit: it stays as they left it
                logger.warning("cleanup: %s not fully reverted: %s", change_id, exc)
            with connect() as conn:
                conn.execute("DELETE FROM v1_cleanup_changes WHERE id=?", (change_id,))
        except Exception:  # still `applying`: the next start tries again
            logger.exception("cleanup: could not revert %s", change_id)
        raise


def _change_fields(kind: str, row: dict, after: dict, batch: str, by: str) -> Optional[str]:
    """New title / artist / album (empty means none) and, with `coverUrl`, a new cover.
    Returns the id of the change in the history, or None when there was nothing to change."""
    url = after.get("coverUrl")
    new = {k: (after[k] or None) if k in after else row.get(k) for k in _TEXT}
    if not url and all(new[k] == row.get(k) for k in _TEXT):
        return None
    journal = {"id": _new_id("cc_"), "track_id": row["id"],
               "old_cover": row.get("cover_path"),
               "new_cover": cover_art.official_cover_path(row["id"]) if url else row.get("cover_path")}
    for k in _TEXT:
        journal[f"old_{k}"] = row.get(k)
        journal[f"new_{k}"] = new[k]
    before = {k: row.get(k) for k in _TEXT}
    summary = {"before": before, "after": {**new, **({"coverUrl": url} if url else {})}}

    def forward() -> None:
        with nova_db.connect() as lib:
            if new != before and not sc.apply_metadata_change(lib, journal):
                raise Stale()
            if url:
                sc.set_cover_from_url(lib, row["id"], url)

    _run(kind, summary, journal, forward, batch, by)
    return journal["id"]


def is_settled(track_id: str) -> bool:
    """Whether an administrator set the data of the song, by hand or by accepting a proposal."""
    with connect() as conn:
        return conn.execute("SELECT 1 FROM v1_cleanup_changes WHERE kind='data' AND state='applied'"
                            " AND json_extract(journal, '$.track_id')=?", (track_id,)).fetchone() is not None


def edit(track_id: str, changes: dict, by: str) -> Optional[tuple[dict, Optional[str]]]:
    """A manual edit, in the same history as the proposals: (row, change id). None if there is
    no such song."""
    with _write_lock, lifecycle.hold():
        row = nova_db.get_track(track_id)
        if row is None:
            return None
        change_id = None
        if any((changes[k] or None) != row.get(k) for k in changes):
            backups.auto()
            change_id = _change_fields("data", row, changes, _new_id("cb_"), by)
        return nova_db.get_track(track_id), change_id


# ---------------------------------------------------------------------------
# Duplicates
# ---------------------------------------------------------------------------

def _marker(journal: dict) -> str:
    """Row of library_state that exists while the library side of a merge is applied, written in
    the same transaction: undoing never takes the play counts back twice."""
    return "cleanup:" + journal["id"]


def _plan_merge(lib: sqlite3.Connection, rows: list[dict], keep: str) -> dict:
    """Every row each removed song hands over to the kept one, by its identifier."""
    by_id = {r["id"]: r for r in rows}
    drop = [r["id"] for r in rows if r["id"] != keep]
    lists = {e[0] for e in lib.execute("SELECT playlist_id FROM playlist_tracks WHERE track_id=?", (keep,))}
    removed = []
    with connect() as conn:
        likers = {r[0] for r in conn.execute("SELECT user_id FROM v1_likes WHERE track_id=?", (keep,))}
        for d in drop:
            entries = [dict(e) for e in lib.execute(
                "SELECT entry_id, playlist_id, position FROM playlist_tracks WHERE track_id=?", (d,))]
            moved = [e for e in entries if e["playlist_id"] not in lists]
            lists.update(e["playlist_id"] for e in moved)
            likes = [list(r) for r in conn.execute("SELECT user_id, liked_at FROM v1_likes WHERE track_id=?", (d,))]
            removed.append({
                "id": d,
                "play_count": by_id[d].get("play_count") or 0,
                "moved": [e["entry_id"] for e in moved],
                "dropped": [e for e in entries if e not in moved],
                "likes_moved": [x for x in likes if x[0] not in likers],
                "likes_dropped": [x for x in likes if x[0] in likers],
                "plays": [r[0] for r in conn.execute("SELECT id FROM v1_plays WHERE track_id=?", (d,))],
                "spotify": [r[0] for r in conn.execute(
                    "SELECT spotify_track_id FROM v1_spotify_track_map WHERE track_id=?", (d,))],
                "youtube": [r[0] for r in conn.execute("SELECT video_id FROM v1_yt_map WHERE track_id=?", (d,))],
            })
            likers.update(x[0] for x in likes)
        scope = ownership.plan_merge(conn, keep, drop)
    old = by_id[keep].get("last_played")
    new = max((r["last_played"] for r in rows if r.get("last_played")), default=None)
    return {"id": _new_id("cc_"), "keep": keep, "removed": removed, "old_last_played": old, "new_last_played": new,
            "scope": scope}


def _merge(rows: list[dict], keep: str, batch: str, by: str) -> None:
    lib = nova_db.connect()
    try:
        lib.execute("BEGIN IMMEDIATE")  # the plan stays true until the library side is committed
        journal = _plan_merge(lib, rows, keep)
        ordered = sorted(rows, key=lambda r: r["id"] != keep)
        summary = {"before": None, "after": {k: ordered[0].get(k) for k in _TEXT}, "tracks": ordered}

        def forward() -> None:
            with lib:
                _merge_library(lib, journal, by)
            _merge_accounts(journal)

        _run("duplicate", summary, journal, forward, batch, by)
    finally:
        lib.close()


def _merge_library(lib: sqlite3.Connection, journal: dict, by: str) -> None:
    keep = journal["keep"]
    for d in journal["removed"]:
        lib.executemany("UPDATE playlist_tracks SET track_id=? WHERE entry_id=?", [(keep, e) for e in d["moved"]])
        nova_db._hide(lib, d["id"], by)
    lib.execute("UPDATE main.tracks SET play_count = COALESCE(play_count, 0) + ?, last_played=? WHERE id=?",
                (sum(d["play_count"] for d in journal["removed"]), journal["new_last_played"], keep))
    lib.execute("INSERT INTO library_state(key, value) VALUES (?, '1')", (_marker(journal),))


def _merge_accounts(journal: dict) -> None:
    keep = journal["keep"]
    with connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        for d in journal["removed"]:
            old = d["id"]
            conn.executemany("UPDATE v1_plays SET track_id=? WHERE id=? AND track_id=?",
                             [(keep, i, old) for i in d["plays"]])
            conn.executemany("UPDATE v1_spotify_track_map SET track_id=? WHERE spotify_track_id=? AND track_id=?",
                             [(keep, i, old) for i in d["spotify"]])
            conn.executemany("UPDATE v1_yt_map SET track_id=? WHERE video_id=? AND track_id=?",
                             [(keep, i, old) for i in d["youtube"]])
            conn.executemany("UPDATE OR IGNORE v1_likes SET track_id=? WHERE user_id=? AND track_id=? AND liked_at=?",
                             [(keep, user, old, at) for user, at in d["likes_moved"]])
            conn.executemany("DELETE FROM v1_likes WHERE user_id=? AND track_id=? AND liked_at=?",
                             [(user, old, at) for user, at in d["likes_dropped"]])
        ownership.merge(conn, keep, journal["scope"])


# ---------------------------------------------------------------------------
# Undo
# ---------------------------------------------------------------------------

def _revert(kind: str, journal: dict) -> None:
    """Put back what is still as the change left it. Safe on a change applied only in part."""
    if kind == "duplicate":
        _unmerge_library(journal)
        _unmerge_accounts(journal)
    else:
        _revert_fields(journal)


def _revert_fields(journal: dict) -> None:
    edited = []
    with nova_db.connect() as lib:
        lib.execute("BEGIN IMMEDIATE")
        row = lib.execute("SELECT * FROM tracks WHERE id=?", (journal["track_id"],)).fetchone()
        if row is None:
            raise CleanupError("The song is no longer in the library.")
        now = tuple(row[k] for k in _TEXT)
        old = tuple(journal[f"old_{k}"] for k in _TEXT)
        new = tuple(journal[f"new_{k}"] for k in _TEXT)
        if now != old:
            if now == new:
                sc.undo_metadata_change(lib, journal)
            else:
                edited.append("data")
        if row["cover_path"] != journal["old_cover"]:
            if row["cover_path"] == journal["new_cover"]:
                lib.execute("UPDATE main.tracks SET cover_path=? WHERE id=?", (journal["old_cover"], journal["track_id"]))
            else:
                edited.append("cover")
    if edited:
        raise CleanupError(f"Changed again since, left as it is: {', '.join(edited)}.")


def _unmerge_library(journal: dict) -> None:
    keep = journal["keep"]
    with nova_db.connect() as lib:
        lib.execute("BEGIN IMMEDIATE")
        if not lib.execute("SELECT 1 FROM library_state WHERE key=?", (_marker(journal),)).fetchone():
            return
        kept = lib.execute("SELECT last_played FROM tracks WHERE id=?", (keep,)).fetchone()
        if kept is None:
            raise CleanupError("The song that was kept is no longer in the library.")
        for d in journal["removed"]:
            if not nova_db._unhide(lib, d["id"]) and \
                    not lib.execute("SELECT 1 FROM tracks WHERE id=?", (d["id"],)).fetchone():
                raise CleanupError("A removed song can no longer be brought back.")
            _restore_positions(lib, d["dropped"])
            lib.executemany("UPDATE playlist_tracks SET track_id=? WHERE entry_id=? AND track_id=?",
                            [(d["id"], e, keep) for e in d["moved"]])
        last = kept["last_played"]
        if last == journal["new_last_played"]:  # otherwise it was played since
            last = journal["old_last_played"]
        lib.execute("UPDATE main.tracks SET play_count = MAX(COALESCE(play_count, 0) - ?, 0), last_played=? WHERE id=?",
                    (sum(d["play_count"] for d in journal["removed"]), last, keep))
        lib.execute("DELETE FROM library_state WHERE key=?", (_marker(journal),))


def _restore_positions(lib: sqlite3.Connection, entries: list[dict]) -> None:
    """Unhiding packs an entry at the end of its list: give it back its exact position when that
    does not move it past another one."""
    for e in sorted(entries, key=lambda e: e["position"], reverse=True):
        lib.execute(
            "UPDATE playlist_tracks SET position=? WHERE entry_id=? AND position < ? AND NOT EXISTS ("
            " SELECT 1 FROM playlist_tracks o WHERE o.playlist_id = playlist_tracks.playlist_id"
            "   AND o.entry_id != playlist_tracks.entry_id"
            "   AND o.position BETWEEN playlist_tracks.position AND ?)",
            (e["position"], e["entry_id"], e["position"], e["position"]))


def _unmerge_accounts(journal: dict) -> None:
    keep = journal["keep"]
    with connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        for d in journal["removed"]:
            old = d["id"]
            conn.executemany("UPDATE v1_plays SET track_id=? WHERE id=? AND track_id=?",
                             [(old, i, keep) for i in d["plays"]])
            conn.executemany("UPDATE v1_spotify_track_map SET track_id=? WHERE spotify_track_id=? AND track_id=?",
                             [(old, i, keep) for i in d["spotify"]])
            conn.executemany("UPDATE v1_yt_map SET track_id=? WHERE video_id=? AND track_id=?",
                             [(old, i, keep) for i in d["youtube"]])
            # A like removed since is not there to move back; one given again has another date.
            conn.executemany("UPDATE OR IGNORE v1_likes SET track_id=? WHERE user_id=? AND track_id=? AND liked_at=?",
                             [(old, user, keep, at) for user, at in d["likes_moved"]])
            conn.executemany("INSERT OR IGNORE INTO v1_likes(user_id, track_id, liked_at) VALUES (?,?,?)",
                             [(user, old, at) for user, at in d["likes_dropped"]])
        if "scope" in journal:  # not in the changes made before 2.1
            ownership.unmerge(conn, keep, journal["scope"])


def _set_undone(change_id: str) -> None:
    with connect() as conn:
        conn.execute("UPDATE v1_cleanup_changes SET state='undone', undone_at=? WHERE id=?", (_now(), change_id))


def undo(ids: Optional[list[str]] = None, batch_id: Optional[str] = None) -> dict:
    """Undo changes by id or a whole batch, latest first. One already undone is left alone."""
    undone: list[str] = []
    failed: list[dict] = []
    with _write_lock, lifecycle.hold():
        with connect() as conn:
            if ids:
                found = conn.execute(f"SELECT * FROM v1_cleanup_changes WHERE id IN ({_marks(ids)})"
                                     " ORDER BY rowid DESC", ids).fetchall()
            else:
                found = conn.execute("SELECT * FROM v1_cleanup_changes WHERE batch_id=? ORDER BY rowid DESC",
                                     (batch_id,)).fetchall()
        known = {c["id"] for c in found}
        failed += [{"id": i, "message": "Change not found."} for i in ids or [] if i not in known]
        for change in found:
            if change["state"] == "undone":
                continue
            try:
                _revert(change["kind"], json.loads(change["journal"]))
                _set_undone(change["id"])
                undone.append(change["id"])
            except CleanupError as exc:
                failed.append({"id": change["id"], "message": str(exc)})
            except Exception as exc:
                logger.exception("cleanup: could not undo %s", change["id"])
                failed.append({"id": change["id"], "message": str(exc)})
    return {"undone": undone, "failed": failed}


def recover_interrupted() -> int:
    """Undo the changes a stop or crash cut short. Returns how many."""
    with connect() as conn:
        found = conn.execute("SELECT * FROM v1_cleanup_changes WHERE state='applying' ORDER BY rowid DESC").fetchall()
    count = 0
    for change in found:
        try:
            try:
                _revert(change["kind"], json.loads(change["journal"]))
            except CleanupError as exc:
                logger.warning("cleanup: %s not fully reverted: %s", change["id"], exc)
            _set_undone(change["id"])
            count += 1
        except Exception:
            logger.exception("cleanup: could not revert %s", change["id"])
    return count


def history(offset: int, limit: int) -> tuple[list[dict], int]:
    """One page of changes, latest first, and the total."""
    with connect() as conn:
        total = conn.execute("SELECT COUNT(*) FROM v1_cleanup_changes").fetchone()[0]
        found = conn.execute("SELECT * FROM v1_cleanup_changes ORDER BY created_at DESC, rowid DESC"
                             " LIMIT ? OFFSET ?", (limit, offset)).fetchall()
    return [{"id": c["id"], "batchId": c["batch_id"], "kind": c["kind"], **json.loads(c["summary"]),
             "at": c["created_at"], "by": c["created_by"], "state": c["state"]} for c in found], total
