"""
Playlist service: ownership/visibility rules on top of NOVA's playlists tables.

Storage
  * NOVA library.db  playlists(id, name, created_at)
                     playlist_tracks(entry_id, playlist_id, track_id, position, added_at)
                     -- one row per occurrence: a track may appear several times
  * Nocturne db      v1_playlist_meta(playlist_id, owner_id, description, ...)

Rules
  * No meta row, or owner_id NULL  -> shared/legacy playlist (e.g. imported by an
    admin through NOVA): visible to everyone, editable only by admins.
  * owner_id set                   -> private playlist: visible to its owner and to
    admins, editable by the same people.
  * Open, or with editors (playlist_access.py) -> also visible to every account, or to
    its editors.
  * Two levels: changing its songs (can_edit: owner, editors, admins) and managing it
    (can_manage: name, description, deleting, link: owner and admins). Opening it, its
    editors and publishing it on a profile are for its owner alone.
  * A row in v1_playlist_shares -> public: anyone with its link can see it (read only).
"""
from __future__ import annotations

import sys
import os
# NOVA backend modules (database, downloader, ...) live in <server root>/backend.
sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "backend"))

from datetime import datetime, timezone
from typing import Container, Iterable, Optional

from . import config, playlist_access
from .db import connect
from .mapping import _art_images

import database as nova_db  # NOVA's database module

NAME_MAX = 100
DESCRIPTION_MAX = 300
ARTWORK_COVERS = 4


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


# ---------------------------------------------------------------------------
# Meta
# ---------------------------------------------------------------------------

def get_meta(playlist_id: str) -> Optional[dict]:
    with connect() as conn:
        row = conn.execute(
            "SELECT * FROM v1_playlist_meta WHERE playlist_id=?", (playlist_id,)
        ).fetchone()
    return dict(row) if row else None


def _all_meta() -> dict[str, dict]:
    with connect() as conn:
        rows = conn.execute("SELECT * FROM v1_playlist_meta").fetchall()
    return {r["playlist_id"]: dict(r) for r in rows}


def _upsert_meta(playlist_id: str, *, owner_id: Optional[str] = None,
                 description: Optional[str] = None, set_owner: bool = False,
                 set_description: bool = False) -> None:
    now = _now()
    with connect() as conn:
        row = conn.execute(
            "SELECT * FROM v1_playlist_meta WHERE playlist_id=?", (playlist_id,)
        ).fetchone()
        if row is None:
            conn.execute(
                "INSERT INTO v1_playlist_meta(playlist_id, owner_id, description, created_at, updated_at)"
                " VALUES (?,?,?,?,?)",
                (playlist_id, owner_id if set_owner else None,
                 description if set_description else None, now, now),
            )
        else:
            fields, args = ["updated_at=?"], [now]
            if set_owner:
                fields.append("owner_id=?")
                args.append(owner_id)
            if set_description:
                fields.append("description=?")
                args.append(description)
            conn.execute(
                f"UPDATE v1_playlist_meta SET {', '.join(fields)} WHERE playlist_id=?",
                (*args, playlist_id),
            )


def touch(playlist_id: str) -> None:
    _upsert_meta(playlist_id)


def _account_names(ids: Iterable[str]) -> dict[str, str]:
    ids = [i for i in set(ids) if i]
    if not ids:
        return {}
    with connect() as conn:
        rows = conn.execute(
            f"SELECT id, username, display_name FROM v1_accounts WHERE id IN ({','.join('?' * len(ids))})",
            ids,
        ).fetchall()
    return {r["id"]: (r["display_name"] or r["username"] or "") for r in rows}


# ---------------------------------------------------------------------------
# Permissions
# ---------------------------------------------------------------------------

def is_admin(account: dict) -> bool:
    return (account or {}).get("role") == "admin"


def owner_of(meta: Optional[dict]) -> Optional[str]:
    return (meta or {}).get("owner_id") or None


def can_view(account: dict, meta: Optional[dict]) -> bool:
    owner = owner_of(meta)
    return (owner is None or owner == account["id"] or is_admin(account)
            or playlist_access.is_open_to(account["id"], meta["playlist_id"])
            or playlist_access.is_editor(account["id"], meta["playlist_id"]))


def share_tokens(playlist_ids: Iterable[str]) -> dict[str, str]:
    """{playlist id: token} of the public ones among `playlist_ids`."""
    ids = list(playlist_ids)
    out: dict[str, str] = {}
    with connect() as conn:
        for i in range(0, len(ids), 500):
            chunk = ids[i:i + 500]
            out.update((r[0], r[1]) for r in conn.execute(
                f"SELECT playlist_id, token FROM v1_playlist_shares WHERE playlist_id IN ({','.join('?' * len(chunk))})", chunk))
    return out


def can_manage(account: dict, meta: Optional[dict]) -> bool:
    """Its name, its description, deleting it and its link."""
    owner = owner_of(meta)
    return is_admin(account) or (owner is not None and owner == account["id"])


def can_edit(account: dict, meta: Optional[dict], editing: Optional[Container[str]] = None) -> bool:
    """Its songs. `editing`: the playlists of others this account fills, when they are already known."""
    if can_manage(account, meta):
        return True
    if owner_of(meta) is None:
        return False
    playlist_id = meta["playlist_id"]
    return playlist_access.is_editor(account["id"], playlist_id) if editing is None else playlist_id in editing


# ---------------------------------------------------------------------------
# NOVA track helpers (bulk, one backup per call)
# ---------------------------------------------------------------------------

def playlist_entries(playlist_id: str) -> list[tuple[str, str]]:
    """[(entry_id, track_id)] in playlist order (a track id may repeat)."""
    return nova_db.get_playlist_entries(playlist_id)


def playlist_track_ids(playlist_id: str) -> list[str]:
    """Track ids in playlist order, one per entry (may contain repeats)."""
    return [t for _, t in playlist_entries(playlist_id)]


def existing_track_ids(ids: Iterable[str]) -> set[str]:
    ids = list(dict.fromkeys(i for i in ids if isinstance(i, str) and i))
    found: set[str] = set()
    if not ids:
        return found
    conn = nova_db.connect()
    try:
        for i in range(0, len(ids), 500):
            chunk = ids[i:i + 500]
            rows = conn.execute(
                f"SELECT id FROM tracks WHERE id IN ({','.join('?' * len(chunk))})", chunk
            ).fetchall()
            found.update(r[0] for r in rows)
    finally:
        conn.close()
    return found


def _insert_entries(playlist_id: str, track_ids: list[str], *, replace: bool = False) -> list[str]:
    """Append one entry per id (no checks), or put them in place of what there was, in one step.
    One NOVA backup per call. Returns entry ids."""
    if not track_ids and not replace:
        return []
    nova_db._backup_before_write()
    now = _now()
    entry_ids = [nova_db.new_entry_id() for _ in track_ids]
    conn = nova_db.connect()
    try:
        with conn:
            # Whoever replaces them all does not know of the ones left out here, and they are not theirs to take out.
            unknown = nova_db.playlist_places(conn, playlist_id) if replace else {}
            if replace:
                conn.execute("DELETE FROM playlist_tracks WHERE playlist_id=? AND track_id IN (SELECT id FROM tracks)", (playlist_id,))
            max_pos = conn.execute(
                "SELECT COALESCE(MAX(position), -1) FROM playlist_tracks WHERE playlist_id=?",
                (playlist_id,),
            ).fetchone()[0]
            conn.executemany(
                "INSERT INTO playlist_tracks(entry_id, playlist_id, track_id, position, added_at)"
                " VALUES (?,?,?,?,?)",
                [(e, playlist_id, tid, max_pos + 1 + i, now)
                 for i, (e, tid) in enumerate(zip(entry_ids, track_ids))],
            )
            if unknown:
                nova_db.set_playlist_order(conn, playlist_id, entry_ids, unknown)
    finally:
        conn.close()
    return entry_ids


def _kept(user_id: str, track_ids: Iterable[str]) -> None:
    from . import sent_songs        # which reads who are friends, and that reads playlists
    sent_songs.kept(user_id, track_ids)


def append_tracks(playlist_id: str, track_ids: list[str],
                  allow_duplicates: bool = False, by: Optional[str] = None) -> tuple[list[str], list[str]]:
    """Append tracks in the given order. Returns (added, skipped).
    Unknown ids are always skipped. Without `allow_duplicates`, ids already in the
    playlist (or repeated in the request) are skipped too; with it they are appended
    again as extra occurrences. `by`: the account that adds them, remembered for each
    entry. One NOVA backup for the whole batch."""
    current = set(playlist_track_ids(playlist_id)) if not allow_duplicates else set()
    known = existing_track_ids(track_ids)
    added: list[str] = []
    skipped: list[str] = []
    seen: set[str] = set()
    for tid in track_ids:
        if tid not in known or (not allow_duplicates and (tid in current or tid in seen)):
            skipped.append(tid)
            continue
        seen.add(tid)
        added.append(tid)
    entry_ids = _insert_entries(playlist_id, added)
    if by:
        playlist_access.note_added(playlist_id, dict.fromkeys(entry_ids, by))
        _kept(by, added)
    return added, skipped


def replace_tracks(playlist_id: str, track_ids: list[str], by: Optional[str] = None) -> None:
    """These songs in place of the ones it has; unknown ids are left out, repeats are kept. The ones that
    were there are still of whoever added them, the rest are of `by`."""
    known = existing_track_ids(track_ids)
    track_ids = [t for t in track_ids if t in known]
    before = playlist_entries(playlist_id)
    who = playlist_access.added_by(e for e, _ in before)
    adders: dict[str, list[Optional[str]]] = {}
    for entry_id, track_id in before:
        adders.setdefault(track_id, []).append(who.get(entry_id))
    entry_ids = _insert_entries(playlist_id, track_ids, replace=True)
    playlist_access.note_added(playlist_id, {e: adders[t].pop(0) if adders.get(t) else by
                                             for e, t in zip(entry_ids, track_ids)})
    with connect() as conn:
        playlist_access.forget_entries(conn, who)
    if by:
        _kept(by, set(track_ids) - {t for _, t in before})


def set_order(playlist_id: str, ordered_ids: list[str]) -> None:
    """Order by track ids (n-th occurrence of an id -> n-th entry of that track)."""
    nova_db.reorder_playlist_tracks(playlist_id, ordered_ids)


def set_entry_order(playlist_id: str, entry_ids: list[str]) -> None:
    nova_db.reorder_playlist_entries(playlist_id, entry_ids)


def remove_entry(playlist_id: str, entry_id: str) -> bool:
    if not nova_db.remove_playlist_entry(playlist_id, entry_id):
        return False
    with connect() as conn:
        playlist_access.forget_entries(conn, [entry_id])
    return True


def remove_track(playlist_id: str, track_id: str) -> bool:
    """Every occurrence of the track. False if there was none."""
    entry_ids = [e for e, t in playlist_entries(playlist_id) if t == track_id]
    if not entry_ids:
        return False
    nova_db.remove_track_from_playlist(playlist_id, track_id)
    with connect() as conn:
        playlist_access.forget_entries(conn, entry_ids)
    return True


def playlist_entries_full(playlist_id: str) -> list[tuple[str, str, Optional[str]]]:
    """[(entry_id, track_id, added_at)] in playlist order."""
    conn = nova_db.connect()
    try:
        rows = conn.execute(
            "SELECT pt.entry_id, pt.track_id, pt.added_at FROM playlist_tracks pt"
            " JOIN tracks t ON t.id = pt.track_id WHERE pt.playlist_id = ?"
            " ORDER BY pt.position, pt.rowid", (playlist_id,)).fetchall()
    finally:
        conn.close()
    return [(r[0], r[1], r[2]) for r in rows]


def merge_order(current: list[tuple[str, str, Optional[str]]], desired: list[str]) -> tuple[list[str], list[str]]:
    """
    New entry order for `current` [(entry, track, added_at)] given the Spotify
    sequence `desired` (track ids, repeats allowed). Returns (ordered, extras).

    The n-th occurrence of a track in `desired` takes the n-th entry of that track
    (current order); those "matched" entries follow Spotify's order. Every other
    entry (added by hand, or no longer on Spotify) is an "extra" and keeps its place
    relative to the matched entry that preceded it WHEN IT WAS ADDED: the nearest
    previous matched entry in the current order that already existed at the extra's
    added_at (entries added later, e.g. by a newer import, are skipped). Extras
    sharing an anchor keep their current relative order; extras with no anchor stay
    at the start.
    """
    pool: dict[str, list[int]] = {}
    for i, (_, t, _) in enumerate(current):
        pool.setdefault(t, []).append(i)
    matched_idx: list[int] = []
    for t in desired:
        if pool.get(t):
            matched_idx.append(pool[t].pop(0))
    matched = set(matched_idx)
    after: dict[int, list[int]] = {}
    head: list[int] = []
    extras: list[str] = []
    for i, (e, _, added) in enumerate(current):
        if i in matched:
            continue
        extras.append(e)
        anchor = None
        for j in range(i - 1, -1, -1):
            if j in matched and (not added or not current[j][2] or current[j][2] <= added):
                anchor = j
                break
        (head if anchor is None else after.setdefault(anchor, [])).append(i)
    ordered = [current[i][0] for i in head]
    for i in matched_idx:
        ordered.append(current[i][0])
        ordered.extend(current[k][0] for k in after.get(i, []))
    return ordered, extras


def sync_sequence(playlist_id: str, desired: list[str], *, add_missing: bool = True,
                  origin_tracks: Iterable[str] = (), origin_before: Optional[str] = None,
                  remove_missing: bool = False) -> dict:
    """
    Make the playlist follow the Spotify track sequence `desired` (repeats allowed),
    reusing existing entries (entry ids, likes and history are kept): missing
    occurrences are appended first (when `add_missing`) and then everything is
    ordered with `merge_order`, so entries the user added by hand stay right after
    the Spotify entry they followed instead of drifting to the end.

    Entries not in `desired` are never removed unless `remove_missing` is set, and
    then only those that came from Spotify: track in `origin_tracks` and (when given)
    added at or before `origin_before`. Returns {"added", "reordered", "gone",
    "removed"}: `gone` = [(entry_id, track_id)] Spotify-sourced entries no longer on
    Spotify (kept unless removed), `removed` = the ones actually deleted.
    """
    desired = [t for t in desired if t]
    current = playlist_entries_full(playlist_id)
    have: dict[str, int] = {}
    for _, t, _a in current:
        have[t] = have.get(t, 0) + 1
    need: dict[str, int] = {}
    missing: list[str] = []
    for t in desired:
        need[t] = need.get(t, 0) + 1
        if need[t] > have.get(t, 0):
            missing.append(t)
    added = 0
    if missing and add_missing:
        missing = [t for t in missing if t in existing_track_ids(missing)]
        _insert_entries(playlist_id, missing)
        added = len(missing)
        current = playlist_entries_full(playlist_id)
    ordered, extras = merge_order(current, desired)
    by_entry = {e: (t, a) for e, t, a in current}
    origin = set(origin_tracks)
    gone = [(e, by_entry[e][0]) for e in extras
            if by_entry[e][0] in origin and (not origin_before or not by_entry[e][1]
                                             or by_entry[e][1] <= origin_before)]
    removed: list[tuple[str, str]] = []
    if remove_missing:
        for e, t in gone:
            if remove_entry(playlist_id, e):
                removed.append((e, t))
        dead = {e for e, _ in removed}
        ordered = [e for e in ordered if e not in dead]
    reordered = ordered != [e for e, _, _a in current if e not in {x for x, _ in removed}]
    if reordered:
        set_entry_order(playlist_id, ordered)
    return {"added": added, "reordered": reordered, "gone": gone, "removed": removed}


def rename(playlist_id: str, name: str) -> None:
    nova_db._backup_before_write()
    conn = nova_db.connect()
    try:
        with conn:
            conn.execute("UPDATE playlists SET name=? WHERE id=?", (name, playlist_id))
    finally:
        conn.close()


# ---------------------------------------------------------------------------
# CRUD
# ---------------------------------------------------------------------------

def create(name: str, owner_id: Optional[str], description: Optional[str] = None,
           track_ids: Optional[list[str]] = None) -> dict:
    row = nova_db.create_playlist(name)
    _upsert_meta(row["id"], owner_id=owner_id, description=description or None,
                 set_owner=True, set_description=True)
    if track_ids:
        added, _ = append_tracks(row["id"], track_ids)
        if owner_id:
            _kept(owner_id, added)
    return row


def delete(playlist_id: str) -> None:
    entry_ids = [e for e, _ in playlist_entries(playlist_id)]
    nova_db.clear_playlist_tracks(playlist_id)
    nova_db.delete_playlist(playlist_id)
    with connect() as conn:
        conn.execute("DELETE FROM v1_playlist_meta WHERE playlist_id=?", (playlist_id,))
        conn.execute("DELETE FROM v1_playlist_shares WHERE playlist_id=?", (playlist_id,))
        from .social import forget_playlist
        forget_playlist(conn, playlist_id)
        playlist_access.forget_playlist(conn, playlist_id, entry_ids)


# ---------------------------------------------------------------------------
# Wire mapping
# ---------------------------------------------------------------------------

def _summaries(playlist_ids: list[str]) -> dict[str, dict]:
    """trackCount + first covers for each playlist in one NOVA query."""
    out: dict[str, dict] = {pid: {"count": 0, "covers": []} for pid in playlist_ids}
    if not playlist_ids:
        return out
    conn = nova_db.connect()
    try:
        rows = conn.execute(
            f"""
            SELECT pt.playlist_id, t.id, t.cover_path
            FROM playlist_tracks pt JOIN tracks t ON t.id = pt.track_id
            WHERE pt.playlist_id IN ({','.join('?' * len(playlist_ids))})
            ORDER BY pt.playlist_id, pt.position, t.title
            """,
            playlist_ids,
        ).fetchall()
    finally:
        conn.close()
    for pid, tid, cover in rows:
        s = out[pid]
        s["count"] += 1
        if cover and len(s["covers"]) < ARTWORK_COVERS * 3 and all(c[1] != cover for c in s["covers"]):
            s["covers"].append((tid, cover))
    return out


def _artwork(covers: list[tuple[str, str]]) -> list[dict]:
    """First cover in 300 and 640, then up to 3 more distinct covers at 300
    (clients that build a 2x2 mosaic can use them; others take the first)."""
    images: list[dict] = []
    used = 0
    for tid, cover in covers:
        imgs = _art_images(tid, cover)
        if not imgs:
            continue
        images.extend(imgs if used == 0 else imgs[:1])
        used += 1
        if used >= ARTWORK_COVERS:
            break
    return images


def to_wire(row: dict, meta: Optional[dict], account: dict, summary: Optional[dict] = None,
            names: Optional[dict] = None, shares: Optional[dict] = None,
            on_profile: Optional[set] = None, access: Optional[playlist_access.Access] = None) -> dict:
    """What is not given is asked for: lists go through `wires`, which asks once for all of them."""
    if access is None:
        access = playlist_access.access(account["id"])
    if summary is None:
        summary = _summaries([row["id"]])[row["id"]]
    owner = owner_of(meta)
    obj: dict = {
        "id": row["id"],
        "name": row.get("name") or "",
        "artwork": _artwork(summary["covers"]),
        "trackCount": summary["count"],
        "editable": can_edit(account, meta, access.editing),
        "manageable": can_manage(account, meta),
        "role": ("owner" if owner and owner == account["id"]
                 else "editor" if row["id"] in access.editing else "viewer"),
    }
    desc = (meta or {}).get("description")
    if desc:
        obj["description"] = desc
    if obj["role"] == "owner" or row["id"] in access.open:
        obj["open"] = row["id"] in access.open
    if access.editors.get(row["id"]):
        obj["editors"] = access.editors[row["id"]]
    if obj["manageable"]:
        token = (share_tokens([row["id"]]) if shares is None else shares).get(row["id"])
        obj["public"] = token is not None
        if token:
            obj["shareUrl"] = f"{config.PUBLIC_URL}/lista/{token}"
    if owner and owner == account["id"]:
        if on_profile is None:
            from .social import published_ids
            on_profile = published_ids(owner)
        obj["onProfile"] = row["id"] in on_profile
    if owner:
        if names is None:
            names = _account_names([owner])
        name = names.get(owner, "")
        # A username may be an e-mail address: others never see it.
        obj["owner"] = {"id": owner, "name": name if owner == account["id"] or "@" not in name else ""}
    return obj


def visible_rows(account: dict) -> list[tuple[dict, Optional[dict]]]:
    """Own playlists (newest first), those of others this account fills, then shared ones (newest first)."""
    metas = _all_meta()
    editing = dict.fromkeys(playlist_access.editing_ids(account["id"]))
    own, shared = [], []
    for row in nova_db.get_playlists():
        meta = metas.get(row["id"])
        if row["id"] in editing:
            editing[row["id"]] = (row, meta)
            continue
        owner = owner_of(meta)
        if owner is None:
            shared.append((row, meta))
        elif owner == account["id"]:
            own.append((row, meta))

    own.sort(key=_created, reverse=True)
    shared.sort(key=_created, reverse=True)
    return own + [item for item in editing.values() if item] + shared


def _rows(playlist_ids: Iterable[str]) -> list[tuple[dict, Optional[dict]]]:
    """The ones that exist, in the same order."""
    rows, metas = {r["id"]: r for r in nova_db.get_playlists()}, _all_meta()
    return [(rows[i], metas.get(i)) for i in playlist_ids if i in rows]


def searchable_rows(account: dict) -> list[tuple[dict, Optional[dict]]]:
    """visible_rows, then what it follows and the open playlists of others: what a search can find."""
    from . import social
    items = visible_rows(account)
    more = dict.fromkeys([*social.followed_ids(account["id"]), *(i for i, _ in playlist_access.opened(account["id"]))])
    for row, _ in items:
        more.pop(row["id"], None)
    return items + _rows(more)


def _created(item: tuple[dict, Optional[dict]]) -> str:
    row, meta = item
    return (meta or {}).get("created_at") or row.get("created_at") or ""


def wires(account: dict, items: list[tuple[dict, Optional[dict]]]) -> list[dict]:
    """The wire of each (row, meta), with the same few queries however many there are."""
    from .social import published_ids
    ids = [r["id"] for r, _ in items]
    summaries, names, shares = _summaries(ids), _account_names(owner_of(m) for _, m in items), share_tokens(ids)
    on_profile, access = published_ids(account["id"]), playlist_access.access(account["id"])
    return [to_wire(r, m, account, summaries[r["id"]], names, shares, on_profile, access) for r, m in items]


def list_wire(account: dict, offset: int = 0, limit: Optional[int] = None) -> tuple[list[dict], int]:
    """Like visible_rows, with the account's smart playlists among its own and those it follows before the shared ones."""
    from . import smart_playlists as smart, social
    items = visible_rows(account)
    own = [item for item in items if owner_of(item[1]) == account["id"]]
    own += [(row, None) for row in smart.rows(account["id"])]
    own.sort(key=_created, reverse=True)
    editing = [item for item in items if owner_of(item[1]) not in (None, account["id"])]
    there = {row["id"] for row, _ in editing}
    followed = _rows(i for i in social.followed_ids(account["id"]) if i not in there)
    items = own + editing + followed + [item for item in items if not owner_of(item[1])]
    total = len(items)
    page = items[offset:] if limit is None else items[offset:offset + limit]
    found = {w["id"]: w for w in wires(account, [(r, m) for r, m in page if not smart.is_smart(r["id"])])}
    found.update((w["id"], w) for w in smart.summaries(
        account, [r for r, _ in page if smart.is_smart(r["id"])]))
    return [found[r["id"]] for r, _ in page], total


def open_wire(account: dict, offset: int, limit: int) -> tuple[list[dict], int]:
    """The open playlists of everybody, its own included, the last one opened first."""
    from . import social
    opened = dict(playlist_access.opened(account["id"]))
    items = _rows(opened)
    kept = set(social.kept_ids(account["id"]))
    return [{**w, "openedAt": opened[w["id"]], "followed": w["id"] in kept}
            for w in wires(account, items[offset:offset + limit])], len(items)
