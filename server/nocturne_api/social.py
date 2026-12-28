"""
Friends, profiles, and what each person lets their friends see. (Playlists open to every account, and those several
people fill: playlist_access.py.)

Everything is off until its owner turns it on, each thing on its own: profile (bio and published playlists), what is
playing, most played, activity. Only accepted friends ever see any of it; being an administrator opens nothing here.
A private session hides what happens while it lasts, also afterwards: those plays and likes never count.
Nobody is told whether an account exists, and an e-mail address used as a username is never shown.
"""
from __future__ import annotations

import json
import secrets
from collections import Counter
from datetime import datetime, timedelta, timezone
from math import sqrt
from typing import Iterable, Optional

from . import catalog, playlist_access, playlists as pl, uploads
from .db import connect
from .mapping import avatar_images, tracks_to_wire

import database as nova_db  # NOVA's database module (sys.path set by playlists.py)

BIO_MAX = 160
NOTE_MAX = 200
MAX_FRIENDS = 500
MAX_PENDING = 50             # requests sent and not answered
NOW_FRESH_S = 75             # apps report what they play about every 20 s
PRIVATE_HOURS = 6
TOP_DAYS = 90
ACTIVITY_DAYS = 30
SONGS_LISTED = 200           # songs received, for each person
MESSAGES_KEPT = 2000         # of each two people
SWITCHES = {"showProfile": "show_profile", "showNow": "show_now", "showTop": "show_top", "showActivity": "show_activity"}
_OFF = {"bio": "", "show_profile": 0, "show_now": 0, "show_top": 0, "show_activity": 0, "invite": None}


class SocialError(Exception):
    def __init__(self, status: int, code: str, message: str):
        super().__init__(message)
        self.status, self.code = status, code


def _now() -> datetime:
    return datetime.now(timezone.utc)


def _iso(when: Optional[datetime] = None) -> str:
    return (when or _now()).isoformat()


def _pair(a: str, b: str) -> tuple[str, str]:
    return (a, b) if a < b else (b, a)


def _marks(items: list) -> str:
    return ",".join("?" * len(items))


# ── People ───────────────────────────────────────────────────────────────────

def public_name(row) -> str:
    """The name others see. An e-mail address is never a name, wherever it was typed."""
    for name in (row["display_name"], row["username"]):
        name = (name or "").strip()
        if name and "@" not in name:
            return name
    return ""


def _people(ids: Iterable[str], every: bool = False) -> dict[str, dict]:
    """{id: {id, name, avatar}} of the accounts that exist and can sign in; with `every`, also those that cannot."""
    ids = list(dict.fromkeys(ids))
    if not ids:
        return {}
    with connect() as conn:
        rows = conn.execute(
            f"SELECT id, username, display_name, avatar FROM v1_accounts WHERE id IN ({_marks(ids)})"
            + ("" if every else " AND disabled=0 AND pending=0"), ids).fetchall()
    return {r["id"]: {"id": r["id"], "name": public_name(r), "avatar": avatar_images(r["avatar"])} for r in rows}


def _profiles(ids: Iterable[str]) -> dict[str, dict]:
    ids = list(dict.fromkeys(ids))
    if not ids:
        return {}
    with connect() as conn:
        rows = conn.execute(f"SELECT * FROM v1_profiles WHERE user_id IN ({_marks(ids)})", ids).fetchall()
    found = {r["user_id"]: dict(r) for r in rows}
    return {i: found.get(i, {"user_id": i, **_OFF}) for i in ids}


# ── My settings ──────────────────────────────────────────────────────────────

def private_until(user_id: str) -> Optional[str]:
    with connect() as conn:
        row = conn.execute("SELECT MAX(ends_at) FROM v1_private_sessions WHERE user_id=? AND ends_at>?",
                           (user_id, _iso())).fetchone()
    return row[0]


def settings(user_id: str) -> dict:
    p = _profiles([user_id])[user_id]
    return {"bio": p["bio"], **{k: bool(p[col]) for k, col in SWITCHES.items()}, "privateUntil": private_until(user_id)}


def save_settings(user_id: str, bio: Optional[str], switches: dict[str, bool]) -> dict:
    fields, args = [], []
    if bio is not None:
        bio = " ".join(bio.split())
        if len(bio) > BIO_MAX:
            raise SocialError(400, "bad_request", f"At most {BIO_MAX} characters.")
        fields.append("bio=?")
        args.append(bio)
    for key, on in switches.items():
        fields.append(f"{SWITCHES[key]}=?")
        args.append(int(on))
    with connect() as conn:
        conn.execute("INSERT OR IGNORE INTO v1_profiles(user_id) VALUES (?)", (user_id,))
        if fields:
            conn.execute(f"UPDATE v1_profiles SET {', '.join(fields)} WHERE user_id=?", (*args, user_id))
    return settings(user_id)


def set_private(user_id: str, on: bool) -> dict:
    """Turning it on again makes the one that is on last longer: every play is compared with every session."""
    now = _now()
    ends = now + timedelta(hours=PRIVATE_HOURS) if on else now
    with connect() as conn:
        active = conn.execute("UPDATE v1_private_sessions SET ends_at=? WHERE user_id=? AND ends_at>?",
                              (_iso(ends), user_id, _iso(now))).rowcount
        if on and not active:
            conn.execute("INSERT INTO v1_private_sessions(user_id, started_at, ends_at) VALUES (?,?,?)",
                         (user_id, _iso(now), _iso(ends)))
    return settings(user_id)


class _Hidden:
    """The private sessions of some people since a moment: was this instant inside one?"""

    def __init__(self, user_ids: list[str], since: str):
        self._spans: dict[str, list[tuple[datetime, datetime]]] = {}
        if user_ids:
            with connect() as conn:
                for r in conn.execute(f"SELECT user_id, started_at, ends_at FROM v1_private_sessions"
                                      f" WHERE ends_at>=? AND user_id IN ({_marks(user_ids)})", (since, *user_ids)):
                    self._spans.setdefault(r["user_id"], []).append(
                        (datetime.fromisoformat(r["started_at"]), datetime.fromisoformat(r["ends_at"])))

    def at(self, user_id: str, when: str) -> bool:
        spans = self._spans.get(user_id)
        if not spans:
            return False
        try:
            t = datetime.fromisoformat(when.replace("Z", "+00:00"))
        except ValueError:
            return True      # unknown moment: better hidden
        if t.tzinfo is None:
            t = t.replace(tzinfo=timezone.utc)
        return any(a <= t <= b for a, b in spans)


# ── Friendships ──────────────────────────────────────────────────────────────

def friend_ids(user_id: str) -> list[str]:
    with connect() as conn:
        rows = conn.execute("SELECT user_a, user_b FROM v1_friendships WHERE accepted_at IS NOT NULL AND (user_a=? OR user_b=?)",
                            (user_id, user_id)).fetchall()
    return [r["user_b"] if r["user_a"] == user_id else r["user_a"] for r in rows]


def are_friends(a: str, b: str) -> bool:
    """Not while one of the two accounts cannot sign in: nothing of it is shown meanwhile."""
    with connect() as conn:
        return conn.execute("SELECT 1 FROM v1_friendships f JOIN v1_accounts x ON x.id=f.user_a JOIN v1_accounts y ON y.id=f.user_b"
                            " WHERE f.user_a=? AND f.user_b=? AND f.accepted_at IS NOT NULL"
                            " AND x.disabled=0 AND x.pending=0 AND y.disabled=0 AND y.pending=0", _pair(a, b)).fetchone() is not None


def friends_of(user_id: str) -> dict[str, dict]:
    """{id: person} of everybody `are_friends` says yes to."""
    return _people(friend_ids(user_id))


def _blocked_between(conn, a: str, b: str) -> bool:
    return conn.execute("SELECT 1 FROM v1_blocks WHERE (user_id=? AND blocked_id=?) OR (user_id=? AND blocked_id=?)",
                        (a, b, b, a)).fetchone() is not None


def _forget_asks(conn, a: str, b: str) -> None:
    conn.execute("DELETE FROM v1_friend_asks WHERE (user_id=? AND target_id=?) OR (user_id=? AND target_id=?)", (a, b, b, a))


def _note_ask(user_id: str, name: str, target: Optional[str], known: bool = False) -> None:
    """`known`: who it is was seen (an invite), so two people with one name are told apart. For a typed name that
    would say that it exists."""
    with connect() as conn:
        base, n = name, 1
        while known and (row := conn.execute("SELECT target_id FROM v1_friend_asks WHERE user_id=? AND name=?",
                                             (user_id, name)).fetchone()) and row["target_id"] != target:
            n += 1
            name = f"{base} ({n})"
        conn.execute("INSERT OR IGNORE INTO v1_friend_asks(id, user_id, name, target_id, created_at) VALUES (?,?,?,?,?)",
                     (f"fa_{secrets.token_urlsafe(9)}", user_id, name, target, _iso()))


def _ask(user_id: str, target: str) -> Optional[str]:
    """Sends a request, or accepts the one `target` had sent. Returns what happened: 'requested', 'accepted' or None."""
    a, b = _pair(user_id, target)
    with connect() as conn:
        if user_id == target or _blocked_between(conn, user_id, target):
            return None
        row = conn.execute("SELECT * FROM v1_friendships WHERE user_a=? AND user_b=?", (a, b)).fetchone()
        if row:
            if row["accepted_at"] or row["requested_by"] == user_id:
                return None
            conn.execute("UPDATE v1_friendships SET accepted_at=? WHERE user_a=? AND user_b=?", (_iso(), a, b))
            _forget_asks(conn, a, b)
            return "accepted"
        conn.execute("INSERT OR IGNORE INTO v1_friendships(user_a, user_b, requested_by, created_at) VALUES (?,?,?,?)",
                     (a, b, user_id, _iso()))
    return "requested"


def _room_for_more(user_id: str) -> None:
    with connect() as conn:
        waiting = conn.execute("SELECT COUNT(*) FROM v1_friend_asks WHERE user_id=?", (user_id,)).fetchone()[0]
    if waiting >= MAX_PENDING:
        raise SocialError(409, "too_many_requests", "Too many requests are still waiting for an answer.")
    if len(friend_ids(user_id)) >= MAX_FRIENDS:
        raise SocialError(409, "too_many_friends", f"At most {MAX_FRIENDS} friends.")


def request_by_username(user_id: str, username: str) -> tuple[Optional[str], Optional[str]]:
    """(who, what happened), None when there is nobody to ask. The caller must not tell the difference."""
    username = username.strip()
    _room_for_more(user_id)
    with connect() as conn:
        row = conn.execute("SELECT id FROM v1_accounts WHERE lower(username)=lower(?) AND disabled=0 AND pending=0",
                           (username,)).fetchone()
    target = row["id"] if row else None
    if target == user_id:
        raise SocialError(400, "yourself", "That is you.")
    if target and are_friends(user_id, target):
        return target, None
    _note_ask(user_id, username, target)
    return target, _ask(user_id, target) if target else None


def invite_token(user_id: str, renew: bool = False) -> str:
    with connect() as conn:
        conn.execute("INSERT OR IGNORE INTO v1_profiles(user_id) VALUES (?)", (user_id,))
        token = conn.execute("SELECT invite FROM v1_profiles WHERE user_id=?", (user_id,)).fetchone()[0]
        if renew or not token:
            token = secrets.token_urlsafe(16)
            conn.execute("UPDATE v1_profiles SET invite=? WHERE user_id=?", (token, user_id))
    return token


def _invited_by(user_id: str, token: str) -> dict:
    with connect() as conn:
        row = conn.execute("SELECT user_id FROM v1_profiles WHERE invite=?", (token,)).fetchone()
        blocked = bool(row) and _blocked_between(conn, user_id, row["user_id"])
    person = _people([row["user_id"]]).get(row["user_id"]) if row and not blocked else None
    if not person:
        raise SocialError(404, "not_found", "This link no longer works.")
    return person


def see_invite(user_id: str, token: str) -> dict:
    """Who is behind an "add me" link: whoever shares it wants to be found."""
    person = _invited_by(user_id, token)
    return {**person, "me": person["id"] == user_id, "friend": are_friends(user_id, person["id"])}


def use_invite(user_id: str, token: str) -> tuple[str, Optional[str]]:
    person = _invited_by(user_id, token)
    if person["id"] == user_id:
        raise SocialError(400, "yourself", "That is you.")
    if are_friends(user_id, person["id"]):
        return person["id"], None
    _room_for_more(user_id)
    _note_ask(user_id, person["name"] or person["id"], person["id"], known=True)
    return person["id"], _ask(user_id, person["id"])


def take_back(user_id: str, ask_id: str) -> None:
    with connect() as conn:
        row = conn.execute("SELECT target_id FROM v1_friend_asks WHERE id=? AND user_id=?", (ask_id, user_id)).fetchone()
        conn.execute("DELETE FROM v1_friend_asks WHERE id=? AND user_id=?", (ask_id, user_id))
        if row and row["target_id"]:
            conn.execute("DELETE FROM v1_friendships WHERE user_a=? AND user_b=? AND accepted_at IS NULL AND requested_by=?",
                         (*_pair(user_id, row["target_id"]), user_id))


def accept(user_id: str, other: str) -> None:
    a, b = _pair(user_id, other)
    with connect() as conn:
        done = conn.execute("UPDATE v1_friendships SET accepted_at=? WHERE user_a=? AND user_b=? AND accepted_at IS NULL"
                            " AND requested_by=?", (_iso(), a, b, other)).rowcount
        _forget_asks(conn, a, b)
    if not done:
        raise SocialError(404, "not_found", "There is no such request.")


def remove(user_id: str, other: str) -> bool:
    """Ends a friendship or declines a request (whoever asked is not told). What each followed of the other goes with
    it, unless it is open to everybody, and neither fills the playlists of the other any more. Returns whether they
    were friends."""
    with connect() as conn:
        friends = conn.execute("DELETE FROM v1_friendships WHERE user_a=? AND user_b=? AND accepted_at IS NOT NULL",
                               _pair(user_id, other)).rowcount > 0
        conn.execute("DELETE FROM v1_friendships WHERE user_a=? AND user_b=?", _pair(user_id, other))
        for who, owner in ((user_id, other), (other, user_id)):
            conn.execute("DELETE FROM v1_playlist_follows WHERE user_id=? AND playlist_id IN"
                         " (SELECT playlist_id FROM v1_profile_playlists WHERE owner_id=?)"
                         " AND playlist_id NOT IN (SELECT playlist_id FROM v1_open_playlists)", (who, owner))
        playlist_access.part(conn, user_id, other)
    return friends


def block(user_id: str, other: str) -> bool:
    """What the two wrote to each other stays, as when they only stop being friends: nobody can tell one from the
    other. Returns whether they were friends."""
    if user_id == other:
        raise SocialError(400, "bad_request", "You can't block yourself.")
    if other not in _people([other]):
        raise SocialError(404, "not_found", "There is nobody here.")
    friends = remove(user_id, other)
    with connect() as conn:
        conn.execute("INSERT OR IGNORE INTO v1_blocks(user_id, blocked_id, created_at) VALUES (?,?,?)", (user_id, other, _iso()))
        for who, owner in ((user_id, other), (other, user_id)):     # the open ones too: they are hidden from now on
            conn.execute("DELETE FROM v1_playlist_follows WHERE user_id=? AND playlist_id IN"
                         " (SELECT playlist_id FROM v1_open_playlists WHERE owner_id=?)", (who, owner))
    return friends


def unblock(user_id: str, other: str) -> None:
    with connect() as conn:
        conn.execute("DELETE FROM v1_blocks WHERE user_id=? AND blocked_id=?", (user_id, other))


# ── What is playing ──────────────────────────────────────────────────────────

def _text(value, limit: int = 300) -> str:
    return value.strip()[:limit] if isinstance(value, str) else ""


def _streamed(track: dict) -> Optional[dict]:
    """A YouTube song as the friend's app described it: only plain text is taken from it."""
    title = _text(track.get("title"))
    if not title:
        return None
    artists = track.get("artists") if isinstance(track.get("artists"), list) else []
    names = [_text(a.get("name")) for a in artists[:10] if isinstance(a, dict)]
    return {"id": track["id"], "title": title, "artists": [{"id": "", "name": n} for n in names if n], "artwork": []}


@uploads.as_anybody()
def now_playing(user_ids: list[str]) -> dict[str, dict]:
    """{user id: song} for those of `user_ids` who show it, are not in a private session and are listening."""
    profiles = _profiles(user_ids)
    shown = [i for i in user_ids if profiles[i]["show_now"]]
    if not shown:
        return {}
    now = _now()
    hidden = _Hidden(shown, _iso(now))
    shown = [i for i in shown if not hidden.at(i, _iso(now))]
    if not shown:
        return {}
    with connect() as conn:
        rows = conn.execute(f"SELECT user_id, state FROM v1_connect_sessions WHERE last_seen>=? AND user_id IN ({_marks(shown)})"
                            " ORDER BY last_seen", (_iso(now - timedelta(seconds=NOW_FRESH_S)), *shown)).fetchall()
    playing: dict[str, dict] = {}
    for r in rows:
        try:
            state = json.loads(r["state"])
        except (TypeError, ValueError):
            continue
        track = state.get("track") if isinstance(state, dict) and state.get("status") == "playing" else None
        if isinstance(track, dict) and isinstance(track.get("id"), str):
            playing[r["user_id"]] = track
    known = nova_db.get_tracks_by_ids([t["id"] for t in playing.values()])
    wires = {w["id"]: w for w in tracks_to_wire(list(known.values()))}
    out = {}
    for uid, track in playing.items():
        song = wires.get(track["id"]) or (_streamed(track) if track["id"].startswith("yt:") else None)
        if song:
            out[uid] = song
    return out


# ── Lists ────────────────────────────────────────────────────────────────────

def overview(user_id: str) -> dict:
    """Friends (listening first, then by name), requests received and sent, people blocked, songs not opened yet."""
    with connect() as conn:
        rows = conn.execute("SELECT * FROM v1_friendships WHERE user_a=? OR user_b=? ORDER BY created_at DESC", (user_id, user_id)).fetchall()
        blocked = [r[0] for r in conn.execute("SELECT blocked_id FROM v1_blocks WHERE user_id=? ORDER BY created_at DESC", (user_id,))]
        asks = conn.execute("SELECT id, name, created_at FROM v1_friend_asks WHERE user_id=? ORDER BY created_at DESC", (user_id,)).fetchall()
        news = conn.execute("SELECT from_id, track_id FROM v1_song_messages WHERE to_id=? AND read_at IS NULL", (user_id,)).fetchall()
    other = {id(r): r["user_b"] if r["user_a"] == user_id else r["user_a"] for r in rows}
    people = _people([*other.values(), *blocked])
    friends = [other[id(r)] for r in rows if r["accepted_at"] and other[id(r)] in people]
    playing = now_playing(friends)
    items = [{**people[i], **({"now": playing[i]} if i in playing else {})} for i in friends]
    items.sort(key=lambda f: ("now" not in f, f["name"].casefold()))
    waiting = [(other[id(r)], r) for r in rows if not r["accepted_at"] and other[id(r)] in people]
    return {
        "friends": items,
        "received": [{**people[i], "at": r["created_at"]} for i, r in waiting if r["requested_by"] != user_id],
        "sent": [{"id": r["id"], "name": r["name"], "at": r["created_at"]} for r in asks],
        "blocked": [people[i] for i in blocked if i in people],
        "unreadSongs": sum(1 for r in news if r["track_id"] and r["from_id"] in friends),
        "unreadMessages": sum(1 for r in news if r["from_id"] in friends),
    }


# ── Taste ────────────────────────────────────────────────────────────────────

def _plays_of(user_id: str) -> Counter:
    """How many times each library song was played lately, private sessions apart."""
    since = _iso(_now() - timedelta(days=TOP_DAYS))
    hidden = _Hidden([user_id], since)
    with connect() as conn:
        rows = conn.execute("SELECT track_id, played_at FROM v1_plays WHERE user_id=? AND played_at>=?", (user_id, since)).fetchall()
    return Counter(r["track_id"] for r in rows if not hidden.at(user_id, r["played_at"]))


def _artists_of(plays: Counter, rows: dict[str, dict]) -> Counter:
    cat = catalog.current()
    out: Counter = Counter()
    for tid, n in plays.items():
        if tid in rows:
            for name in cat.song(rows[tid]).artists[:3]:
                out[name] += n
    return out


def _alike(a: Counter, b: Counter) -> int:
    """0-100: cosine of the two lists of artists. The root keeps one favourite from deciding it all."""
    if not a or not b:
        return 0
    dot = sum(sqrt(a[k] * b[k]) for k in a.keys() & b.keys())
    return round(100 * dot / sqrt(sum(a.values()) * sum(b.values())))


@uploads.as_anybody()
def match(user_id: str, friend: str) -> Optional[dict]:
    """How alike two tastes are; None unless both show what they play most."""
    profiles = _profiles([user_id, friend])
    if not all(p["show_top"] for p in profiles.values()):
        return None
    mine, theirs = _plays_of(user_id), _plays_of(friend)
    rows = nova_db.get_tracks_by_ids([*mine, *theirs])
    a, b = _artists_of(mine, rows), _artists_of(theirs, rows)
    shared = sorted(a.keys() & b.keys(), key=lambda k: (-min(a[k], b[k]), k))
    return {"percent": _alike(a, b), "artists": shared[:5]}


@uploads.as_anybody()
def blend(user_id: str, friend: str, limit: int = 40) -> list[dict]:
    """Songs for the two: first what both play, then the favourites of each in turns. Needs both to show their top."""
    profiles = _profiles([user_id, friend])
    if not all(p["show_top"] for p in profiles.values()):
        raise SocialError(403, "not_shared", "Both of you have to show what you play most.")
    mine, theirs = _plays_of(user_id), _plays_of(friend)
    both = sorted(mine.keys() & theirs.keys(), key=lambda t: (-min(mine[t], theirs[t]), t))
    turns = [t for pair in zip(*(self_top + [None] * limit for self_top in
                                 ([t for t, _ in mine.most_common(limit)], [t for t, _ in theirs.most_common(limit)])))
             for t in pair if t]
    rows = nova_db.get_tracks_by_ids([*both, *turns])
    ids = [t for t in dict.fromkeys([*both[:limit // 2], *turns, *both]) if t in rows][:limit]
    return [rows[t] for t in ids]


# ── Profile ──────────────────────────────────────────────────────────────────

def published(owner_id: str, viewer: dict) -> list[dict]:
    with connect() as conn:
        rows = conn.execute("SELECT playlist_id, published_at FROM v1_profile_playlists WHERE owner_id=? ORDER BY published_at DESC", (owner_id,)).fetchall()
    at = {r["playlist_id"]: r["published_at"] for r in rows}
    kept = set(kept_ids(viewer["id"]))
    items = [(row, meta) for row, meta in pl._rows(at) if pl.owner_of(meta) == owner_id]
    return [{**w, "publishedAt": at[w["id"]], "followed": w["id"] in kept} for w in pl.wires(viewer, items)]


def profile(viewer: dict, user_id: str) -> dict:
    """What `viewer` may see of a person: all of it when it is themselves, nothing at all unless they are friends."""
    me = viewer["id"] == user_id
    person = _people([user_id]).get(user_id) if me or are_friends(viewer["id"], user_id) else None
    if not person:
        raise SocialError(404, "not_found", "There is nobody here.")
    p = _profiles([user_id])[user_id]
    out: dict = {**person, "me": me, "bio": "", "playlists": []}
    if me or p["show_profile"]:
        out["bio"] = p["bio"]
        out["playlists"] = published(user_id, viewer)
    if me or p["show_top"]:
        plays = _plays_of(user_id)
        with uploads.as_anybody():      # theirs too: it is what others are shown
            rows = nova_db.get_tracks_by_ids(list(plays))
            top = [rows[t] for t, _ in plays.most_common() if t in rows][:10]
            out["topTracks"] = tracks_to_wire(top)
            out["topArtists"] = [name for name, _ in _artists_of(plays, rows).most_common(8)]
    if not me:
        now = now_playing([user_id]).get(user_id)
        if now:
            out["now"] = now
        same = match(viewer["id"], user_id)
        if same:
            out["match"] = same
    return out


# ── Published playlists ──────────────────────────────────────────────────────

def publish(playlist_id: str, owner_id: str, on: bool) -> None:
    with connect() as conn:
        if on:
            conn.execute("INSERT OR IGNORE INTO v1_profile_playlists(playlist_id, owner_id, published_at) VALUES (?,?,?)",
                         (playlist_id, owner_id, _iso()))
        else:
            conn.execute("DELETE FROM v1_profile_playlists WHERE playlist_id=?", (playlist_id,))
            conn.execute("DELETE FROM v1_playlist_follows WHERE playlist_id=?"
                         " AND playlist_id NOT IN (SELECT playlist_id FROM v1_open_playlists)", (playlist_id,))


def published_ids(owner_id: str) -> set[str]:
    with connect() as conn:
        return {r[0] for r in conn.execute("SELECT playlist_id FROM v1_profile_playlists WHERE owner_id=?", (owner_id,))}


def shown_to(viewer_id: str, playlist_id: str) -> bool:
    """Is this playlist on the profile of a friend who shows it?"""
    with connect() as conn:
        row = conn.execute("SELECT p.owner_id FROM v1_profile_playlists p JOIN v1_profiles f ON f.user_id=p.owner_id"
                           " WHERE p.playlist_id=? AND f.show_profile=1", (playlist_id,)).fetchone()
    return bool(row) and are_friends(viewer_id, row["owner_id"])


def shown_ids(viewer_id: str) -> set[str]:
    """Every playlist `shown_to` says yes to."""
    with connect() as conn:
        return {r[0] for r in conn.execute(
            "SELECT p.playlist_id FROM v1_profile_playlists p JOIN v1_profiles s ON s.user_id=p.owner_id AND s.show_profile=1"
            " JOIN v1_friendships f ON f.accepted_at IS NOT NULL"
            " AND ((f.user_a=p.owner_id AND f.user_b=?) OR (f.user_b=p.owner_id AND f.user_a=?))"
            " JOIN v1_accounts x ON x.id=f.user_a AND x.disabled=0 AND x.pending=0"
            " JOIN v1_accounts y ON y.id=f.user_b AND y.disabled=0 AND y.pending=0", (viewer_id, viewer_id))}


def _can_follow(user_id: str, playlist_id: str) -> bool:
    """On the profile of a friend, or an open one of somebody else."""
    return shown_to(user_id, playlist_id) or (playlist_access.is_open_to(user_id, playlist_id)
                                              and pl.owner_of(pl.get_meta(playlist_id)) != user_id)


def follow(user_id: str, playlist_id: str, on: bool) -> None:
    if on and not _can_follow(user_id, playlist_id):
        raise SocialError(404, "not_found", "Playlist not found.")
    with connect() as conn:
        if on:
            conn.execute("INSERT OR IGNORE INTO v1_playlist_follows(user_id, playlist_id, created_at) VALUES (?,?,?)",
                         (user_id, playlist_id, _iso()))
        else:
            conn.execute("DELETE FROM v1_playlist_follows WHERE user_id=? AND playlist_id=?", (user_id, playlist_id))


def follow_state(user_id: str, playlist_id: str) -> Optional[bool]:
    """Is somebody else's playlist kept in this library? None when it is not one to keep."""
    if not _can_follow(user_id, playlist_id):
        return None
    with connect() as conn:
        return conn.execute("SELECT 1 FROM v1_playlist_follows WHERE user_id=? AND playlist_id=?", (user_id, playlist_id)).fetchone() is not None


def kept_ids(user_id: str) -> list[str]:
    """Playlists of others this person asked to keep, newest first, also those that cannot be seen right now."""
    with connect() as conn:
        return [r[0] for r in conn.execute("SELECT playlist_id FROM v1_playlist_follows WHERE user_id=? ORDER BY created_at DESC", (user_id,))]


def followed_ids(user_id: str) -> list[str]:
    """Playlists kept from others that can still be seen, newest first."""
    ids = kept_ids(user_id)
    if not ids:
        return []
    seen = shown_ids(user_id) | {i for i, _ in playlist_access.opened(user_id)}
    return [i for i in ids if i in seen]


# ── Activity ─────────────────────────────────────────────────────────────────

@uploads.as_anybody()
def activity(viewer: dict, limit: int = 50) -> list[dict]:
    """Recent likes and published playlists of the friends who show them, newest first."""
    friends = friend_ids(viewer["id"])
    profiles = _profiles(friends)
    shown = [i for i in friends if profiles[i]["show_activity"]]
    people = _people(shown)
    if not people:
        return []
    ids, since = list(people), _iso(_now() - timedelta(days=ACTIVITY_DAYS))
    hidden = _Hidden(ids, since)
    with connect() as conn:
        likes = conn.execute(f"SELECT user_id, track_id, liked_at AS at FROM v1_likes WHERE liked_at>=? AND user_id IN ({_marks(ids)})"
                             " ORDER BY liked_at DESC LIMIT ?", (since, *ids, limit * 4)).fetchall()
        lists = conn.execute(f"SELECT owner_id AS user_id, playlist_id, published_at AS at FROM v1_profile_playlists"
                             f" WHERE published_at>=? AND owner_id IN ({_marks(ids)})", (since, *ids)).fetchall()
    events = [("like", r["user_id"], r["track_id"], r["at"]) for r in likes]
    events += [("playlist", r["user_id"], r["playlist_id"], r["at"]) for r in lists if profiles[r["user_id"]]["show_profile"]]
    events = [e for e in events if not hidden.at(e[1], e[3])]
    events.sort(key=lambda e: e[3], reverse=True)
    songs = nova_db.get_tracks_by_ids([e[2] for e in events if e[0] == "like"])
    wires = {w["id"]: w for w in tracks_to_wire(list(songs.values()))}
    owners = {e[2]: e[1] for e in events if e[0] == "playlist"}
    shown_lists = {w["id"]: w for w in pl.wires(viewer, [
        (row, meta) for row, meta in pl._rows(owners) if pl.owner_of(meta) == owners[row["id"]]])}
    out: list[dict] = []
    for kind, uid, ref, at in events:
        if len(out) >= limit:
            break
        if kind == "like" and ref in wires:
            out.append({"kind": kind, "person": people[uid], "at": at, "track": wires[ref]})
        elif kind == "playlist" and ref in shown_lists:
            out.append({"kind": kind, "person": people[uid], "at": at, "playlist": shown_lists[ref]})
    return out


# ── Songs sent to a friend ───────────────────────────────────────────────────

def store_message(user_id: str, friend: str, track_id: str, text: str) -> dict:
    """What somebody sends a friend: a song, words, or both. (chat.py reads them.)"""
    if not are_friends(user_id, friend):
        raise SocialError(404, "not_found", "There is nobody here.")
    if track_id:
        if not nova_db.get_track(track_id):
            raise SocialError(404, "track_not_found", "Track not found.")
        if uploads.is_closed(track_id):
            from .auth import get_account_by_id
            raise SocialError(409, "private_upload", uploads.message("private_upload", get_account_by_id(user_id)))
    message_id, at = f"sm_{secrets.token_urlsafe(9)}", _iso()
    with connect() as conn:
        conn.execute("INSERT INTO v1_song_messages(id, from_id, to_id, track_id, note, created_at) VALUES (?,?,?,?,?,?)",
                     (message_id, user_id, friend, track_id, text, at))
        conn.execute("DELETE FROM v1_song_messages WHERE rowid IN (SELECT rowid FROM v1_song_messages"
                     " WHERE (from_id=? AND to_id=?) OR (from_id=? AND to_id=?) ORDER BY rowid DESC LIMIT -1 OFFSET ?)",
                     (user_id, friend, friend, user_id, MESSAGES_KEPT))
    if track_id:
        from . import sent_songs
        sent_songs.forwarded(user_id, track_id, friend)
    return {"id": message_id, "at": at}


def send_song(user_id: str, friend: str, track_id: str, note: str) -> dict:
    note = " ".join(note.split())
    if len(note) > NOTE_MAX:
        raise SocialError(400, "bad_request", f"At most {NOTE_MAX} characters.")
    return store_message(user_id, friend, track_id, note)


def received_songs(user_id: str) -> list[dict]:
    """Only those of friends: the name of anybody else is not told, whatever the reason they are not."""
    with connect() as conn:
        rows = conn.execute("SELECT * FROM v1_song_messages WHERE to_id=? AND track_id!='' AND off_list=0"
                            " ORDER BY created_at DESC LIMIT ?", (user_id, SONGS_LISTED)).fetchall()
    people = friends_of(user_id)
    rows = [r for r in rows if r["from_id"] in people]
    songs = nova_db.get_tracks_by_ids([r["track_id"] for r in rows])
    wires = {w["id"]: w for w in tracks_to_wire(list(songs.values()))}
    return [{"id": r["id"], "person": people[r["from_id"]], "track": wires[r["track_id"]], "note": r["note"],
             "at": r["created_at"], "read": r["read_at"] is not None} for r in rows if r["track_id"] in wires]


def _read(user_id: str, where: str, *args) -> list[str]:
    """Marks messages of friends as read. Returns who wrote them: they are told."""
    friends = friends_of(user_id)
    with connect() as conn:
        rows = [r for r in conn.execute(f"SELECT id, from_id FROM v1_song_messages WHERE to_id=? AND read_at IS NULL AND {where}",
                                        (user_id, *args)).fetchall() if r["from_id"] in friends]
        conn.executemany("UPDATE v1_song_messages SET read_at=? WHERE id=?", [(_iso(), r["id"]) for r in rows])
    return list(dict.fromkeys(r["from_id"] for r in rows))


def read_from(user_id: str, friend: str) -> list[str]:
    return _read(user_id, "from_id=?", friend)


def read_songs(user_id: str) -> list[str]:
    return _read(user_id, "track_id!=''")


def delete_song(user_id: str, message_id: str) -> list[str]:
    """Out of the songs received, and read. What the two wrote to each other stays as it was."""
    with connect() as conn:
        conn.execute("UPDATE v1_song_messages SET off_list=1 WHERE id=? AND to_id=?", (message_id, user_id))
    return _read(user_id, "id=?", message_id)


# ── Clean-up ─────────────────────────────────────────────────────────────────

def forget_playlist(conn, playlist_id: str) -> None:
    conn.execute("DELETE FROM v1_profile_playlists WHERE playlist_id=?", (playlist_id,))
    conn.execute("DELETE FROM v1_playlist_follows WHERE playlist_id=?", (playlist_id,))


def forget_account(user_id: str) -> None:
    """Everything of a deleted account."""
    with connect() as conn:
        conn.execute("DELETE FROM v1_playlist_follows WHERE user_id=? OR playlist_id IN"
                     " (SELECT playlist_id FROM v1_profile_playlists WHERE owner_id=?) OR playlist_id IN"
                     " (SELECT playlist_id FROM v1_open_playlists WHERE owner_id=?)", (user_id, user_id, user_id))
        playlist_access.forget_account(conn, user_id)
        conn.execute("DELETE FROM v1_profile_playlists WHERE owner_id=?", (user_id,))
        conn.execute("DELETE FROM v1_friendships WHERE user_a=? OR user_b=?", (user_id, user_id))
        conn.execute("DELETE FROM v1_friend_asks WHERE user_id=?", (user_id,))
        conn.execute("UPDATE v1_friend_asks SET target_id=NULL WHERE target_id=?", (user_id,))
        conn.execute("DELETE FROM v1_blocks WHERE user_id=? OR blocked_id=?", (user_id, user_id))
        conn.execute("DELETE FROM v1_song_messages WHERE from_id=? OR to_id=?", (user_id, user_id))
        conn.execute("DELETE FROM v1_private_sessions WHERE user_id=?", (user_id,))
        conn.execute("DELETE FROM v1_profiles WHERE user_id=?", (user_id,))
