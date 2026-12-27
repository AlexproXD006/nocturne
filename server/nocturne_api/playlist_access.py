"""
Playlists open to every account here, and playlists several people fill.

  * Open: its owner lets every signed-in account of this server see it, keep it and find it. Not whoever is blocked
    (either way), and not while the owner's account cannot sign in.
  * Editor: a friend the owner lets change the songs, and nothing else: the name, the description, deleting, the link,
    the profile, opening it and the other editors stay out of their hands. Ends with the friendship.
  * Who fills it is only told to those who do, the owner and the editors. An administrator is not one of them.
  * Each entry remembers who added it when it was not the owner: without a record, it was the owner.
"""
from __future__ import annotations

from datetime import datetime, timezone
from typing import Iterable, NamedTuple, Optional

from .db import connect

MAX_EDITORS = 20

# Open playlists this person (:me) may see.
_OPEN = ("SELECT o.playlist_id, o.opened_at FROM v1_open_playlists o"
         " JOIN v1_accounts a ON a.id=o.owner_id AND a.disabled=0 AND a.pending=0"
         " WHERE NOT EXISTS (SELECT 1 FROM v1_blocks b WHERE (b.user_id=:me AND b.blocked_id=o.owner_id)"
         " OR (b.user_id=o.owner_id AND b.blocked_id=:me))")
# Playlists this person (:me) fills with their owner.
_EDITING = ("SELECT e.playlist_id FROM v1_playlist_editors e JOIN v1_playlist_meta m ON m.playlist_id=e.playlist_id"
            " JOIN v1_accounts a ON a.id=m.owner_id AND a.disabled=0 AND a.pending=0 WHERE e.user_id=:me")


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


# ── Who may do what ──────────────────────────────────────────────────────────

class Access(NamedTuple):
    """What an account needs to know of all the playlists at once, so that lists don't ask for each one."""
    open: frozenset[str]        # open ones it may see
    editing: frozenset[str]     # those of others it may fill
    editors: dict[str, int]     # how many editors each playlist has


def access(account_id: str) -> Access:
    with connect() as conn:
        opened = frozenset(r[0] for r in conn.execute(_OPEN, {"me": account_id}))
        editing = frozenset(r[0] for r in conn.execute(_EDITING, {"me": account_id}))
        editors = {r[0]: r[1] for r in conn.execute(
            "SELECT e.playlist_id, COUNT(*) FROM v1_playlist_editors e"
            " JOIN v1_accounts a ON a.id=e.user_id AND a.disabled=0 AND a.pending=0 GROUP BY e.playlist_id")}
    return Access(opened, editing, editors)


def opened(account_id: str) -> list[tuple[str, str]]:
    """[(playlist id, when it was opened)] of the open playlists this account may see, its own included, newest first."""
    with connect() as conn:
        return [(r[0], r[1]) for r in conn.execute(f"{_OPEN} ORDER BY o.opened_at DESC", {"me": account_id})]


def is_open_to(account_id: str, playlist_id: str) -> bool:
    with connect() as conn:
        return conn.execute(f"{_OPEN} AND o.playlist_id=:id", {"me": account_id, "id": playlist_id}).fetchone() is not None


def editing_ids(account_id: str) -> list[str]:
    """Playlists of others this account fills, the last one it was invited to first."""
    with connect() as conn:
        return [r[0] for r in conn.execute(f"{_EDITING} ORDER BY e.added_at DESC", {"me": account_id})]


def is_editor(account_id: str, playlist_id: str) -> bool:
    with connect() as conn:
        return conn.execute(f"{_EDITING} AND e.playlist_id=:id", {"me": account_id, "id": playlist_id}).fetchone() is not None


def reachable_playlist_ids(account: dict) -> set[str]:
    """Every playlist this account can open without a link: its library's, those it fills, the open ones and those on
    the profile of a friend (what it follows is always one of these two). Not what only an administrator can open."""
    from . import playlists as pl, social
    return ({row["id"] for row, _ in pl.visible_rows(account)}
            | {i for i, _ in opened(account["id"])} | social.shown_ids(account["id"]))


# ── Opening and closing ──────────────────────────────────────────────────────

def set_open(playlist_id: str, owner_id: str, on: bool) -> None:
    with connect() as conn:
        if on:
            conn.execute("INSERT OR IGNORE INTO v1_open_playlists(playlist_id, owner_id, opened_at) VALUES (?,?,?)",
                         (playlist_id, owner_id, _now()))
            return
        conn.execute("DELETE FROM v1_open_playlists WHERE playlist_id=?", (playlist_id,))
        # Friends still have it on the profile, if it is there.
        conn.execute("DELETE FROM v1_playlist_follows WHERE playlist_id=? AND NOT EXISTS ("
                     "SELECT 1 FROM v1_profile_playlists p JOIN v1_friendships f ON f.accepted_at IS NOT NULL"
                     " AND ((f.user_a=p.owner_id AND f.user_b=v1_playlist_follows.user_id)"
                     " OR (f.user_b=p.owner_id AND f.user_a=v1_playlist_follows.user_id))"
                     " WHERE p.playlist_id=v1_playlist_follows.playlist_id)", (playlist_id,))


# ── Editors ──────────────────────────────────────────────────────────────────

def _editor_rows(playlist_id: str) -> list[tuple[str, str]]:
    with connect() as conn:
        return [(r[0], r[1]) for r in conn.execute(
            "SELECT user_id, added_at FROM v1_playlist_editors WHERE playlist_id=? ORDER BY added_at", (playlist_id,))]


def editors(playlist_id: str, owner_id: str) -> dict:
    from .social import _people
    rows = _editor_rows(playlist_id)
    people = _people([owner_id, *(i for i, _ in rows)])
    return {"owner": people.get(owner_id),
            "editors": [{**people[i], "addedAt": at} for i, at in rows if i in people]}


def add_editor(playlist_id: str, owner_id: str, user_id: str) -> bool:
    """Lets a friend of the owner fill the playlist. False when they already did."""
    from .social import SocialError, are_friends
    with connect() as conn:
        conn.execute("BEGIN IMMEDIATE")     # the friendship cannot end, nor another editor come in, half way
        if not are_friends(owner_id, user_id):
            raise SocialError(404, "not_found", "There is nobody here.")
        there = {r[0] for r in conn.execute("SELECT user_id FROM v1_playlist_editors WHERE playlist_id=?", (playlist_id,))}
        if user_id in there:
            return False
        if len(there) >= MAX_EDITORS:
            raise SocialError(409, "limit_reached", f"At most {MAX_EDITORS} editors in a playlist.")
        conn.execute("INSERT INTO v1_playlist_editors(playlist_id, user_id, added_at) VALUES (?,?,?)",
                     (playlist_id, user_id, _now()))
    return True


def remove_editor(playlist_id: str, user_id: str) -> None:
    """The songs they added stay."""
    with connect() as conn:
        conn.execute("DELETE FROM v1_playlist_editors WHERE playlist_id=? AND user_id=?", (playlist_id, user_id))


# ── Who added each entry ─────────────────────────────────────────────────────

def note_added(playlist_id: str, by: dict[str, Optional[str]]) -> None:
    """`by`: {entry id: who added it}. The owner's (or None) need no record."""
    with connect() as conn:
        row = conn.execute("SELECT owner_id FROM v1_playlist_meta WHERE playlist_id=?", (playlist_id,)).fetchone()
        owner = row["owner_id"] if row else None
        conn.executemany("INSERT OR REPLACE INTO v1_playlist_entry_by(entry_id, user_id) VALUES (?,?)",
                         [(e, who) for e, who in by.items() if who is not None and who != owner])


def added_by(entry_ids: Iterable[str]) -> dict[str, str]:
    """{entry id: who added it} of the entries that have a record."""
    ids = list(entry_ids)
    out: dict[str, str] = {}
    with connect() as conn:
        for i in range(0, len(ids), 500):
            chunk = ids[i:i + 500]
            out.update((r[0], r[1]) for r in conn.execute(
                f"SELECT entry_id, user_id FROM v1_playlist_entry_by WHERE entry_id IN ({','.join('?' * len(chunk))})", chunk))
    return out


def credited(playlist_id: str, owner_id: Optional[str], viewer_id: str, entry_ids: list[str]) -> dict[str, dict]:
    """{entry id: person} for those who fill the playlist together; nothing for anybody else. Songs of somebody who no
    longer does carry no name."""
    from .social import _people
    who = [i for i, _ in _editor_rows(playlist_id)]
    if not who or viewer_id not in (owner_id, *who):
        return {}
    people, by = _people([owner_id, *who]), added_by(entry_ids)
    return {e: people[i] for e in entry_ids if (i := by.get(e, owner_id)) in people}


# ── Clean-up ─────────────────────────────────────────────────────────────────

def forget_entries(conn, entry_ids: Iterable[str]) -> None:
    conn.executemany("DELETE FROM v1_playlist_entry_by WHERE entry_id=?", [(e,) for e in entry_ids])


def forget_playlist(conn, playlist_id: str, entry_ids: Iterable[str]) -> None:
    conn.execute("DELETE FROM v1_open_playlists WHERE playlist_id=?", (playlist_id,))
    conn.execute("DELETE FROM v1_playlist_editors WHERE playlist_id=?", (playlist_id,))
    forget_entries(conn, entry_ids)


def part(conn, a: str, b: str) -> None:
    """Two people who are no longer friends: neither fills the playlists of the other."""
    for who, owner in ((a, b), (b, a)):
        conn.execute("DELETE FROM v1_playlist_editors WHERE user_id=? AND playlist_id IN"
                     " (SELECT playlist_id FROM v1_playlist_meta WHERE owner_id=?)", (who, owner))


def forget_account(conn, user_id: str) -> None:
    """Its playlists stay, closed and without editors. What it added to those of others was not the owner's either:
    the record stays, with nobody in it."""
    conn.execute("DELETE FROM v1_open_playlists WHERE owner_id=?", (user_id,))
    conn.execute("DELETE FROM v1_playlist_editors WHERE user_id=? OR playlist_id IN"
                 " (SELECT playlist_id FROM v1_playlist_meta WHERE owner_id=?)", (user_id, user_id))
    conn.execute("UPDATE v1_playlist_entry_by SET user_id='' WHERE user_id=?", (user_id,))
