"""
What became of a song sent to a friend: whether they heard it, kept it in a playlist and sent it on.

Whoever sent it sees that it happened (chat.py), and nothing else: not when, nor in which playlist, nor to whom. That is
why only a yes is stored. It is what was done after getting the song, and while the two are friends.

A private session leaves no trace, neither then nor later: see `_in_private`.
"""
from __future__ import annotations

import logging
from datetime import datetime, timedelta
from typing import Iterable, Optional

from . import social
from .db import connect

logger = logging.getLogger("nocturne.sent_songs")

HEARD, KEPT, FORWARDED = "heard", "kept", "forwarded"       # columns of v1_song_messages
CHANGED = {"type": "social", "what": "chat"}


def wire(row) -> dict:
    return {what: bool(row[what]) for what in (HEARD, KEPT, FORWARDED)}


def heard(user_id: str, track_id: str, played_at: str, before: float = 0) -> None:
    """A play that counted, which began at `played_at`; up to `before` seconds sooner, when that is not known for sure."""
    _note(user_id, HEARD, [track_id], played_at, before)


def kept(user_id: str, track_ids: Iterable[str]) -> None:
    """Songs somebody has just put in a playlist."""
    _note(user_id, KEPT, track_ids, social._iso())


def forwarded(user_id: str, track_id: str, to: str) -> None:
    """Sending a song back to whoever sent it is not sending it on."""
    _note(user_id, FORWARDED, [track_id], social._iso(), to=to)


def _in_private(conn, user_id: str, since: str, before: float) -> bool:
    """Any private session from then until now, not only one going on at `since`: a song can be paused, and go on inside
    a session that began meanwhile. A yes that is missing says nothing; one that should not be there breaks a promise."""
    since = social._iso(datetime.fromisoformat(since) - timedelta(seconds=before))
    return conn.execute("SELECT 1 FROM v1_private_sessions WHERE user_id=? AND ends_at>=? AND started_at<=?",
                        (user_id, since, social._iso())).fetchone() is not None


def _note(user_id: str, what: str, track_ids: Iterable[str], at: str, before: float = 0, to: Optional[str] = None) -> None:
    """Never fails: whatever goes wrong here, the play, the playlist and the message are already saved."""
    try:
        for sender in _mark(user_id, what, list(dict.fromkeys(track_ids)), at, before, to):
            from .routes_connect import push_soon
            push_soon(sender, CHANGED)
    except Exception:
        logger.exception("Could not note that a song sent to a friend was %s", what)


def _mark(user_id: str, what: str, track_ids: list[str], at: str, before: float, to: Optional[str]) -> set[str]:
    """Returns whose messages say something new."""
    with connect() as conn:
        news = [r for i in range(0, len(track_ids), 500) for r in conn.execute(
            f"SELECT id, from_id FROM v1_song_messages WHERE to_id=? AND {what}=0 AND created_at<=?"
            f" AND track_id IN ({social._marks(track_ids[i:i + 500])})", (user_id, at, *track_ids[i:i + 500]))]
        if not news or _in_private(conn, user_id, at, before):
            return set()
    friends = social.friends_of(user_id)
    news = [r for r in news if r["from_id"] in friends and r["from_id"] != to]
    with connect() as conn:
        conn.executemany(f"UPDATE v1_song_messages SET {what}=1 WHERE id=?", [(r["id"],) for r in news])
    return {r["from_id"] for r in news}
