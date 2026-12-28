"""
What friends write to each other. A message may carry a song; those sent from a song's menu are here too.

  GET    /v1/friends/chats                     {items: [{person, last, unread}]}, the latest first
  GET    /v1/friends/{id}/messages?before=     {person, items, more}: the latest ones, or those before one; oldest first
  POST   /v1/friends/{id}/messages             {text?, trackId?}
  POST   /v1/friends/{id}/messages/read
  DELETE /v1/friends/messages/{id}             one of mine, for both

Only the two of them read what they wrote; administrators have no way in. Whoever wrote a message sees whether it was
read and, if it carried a song, what became of it (sent_songs.py).

When they are not friends any more both can still read it and delete what is theirs, but the other is nobody: no name, no
picture, nothing to write to and no news of what was read. It is the same after a block, after just parting and when an
account is disabled, so that nobody can tell which. If they are friends again, everything is back.
"""
from __future__ import annotations

import unicodedata
from typing import Container, Optional

from fastapi import APIRouter, Depends, Path, Query, Response
from pydantic import BaseModel, Field

import database as nova_db

from . import push, sent_songs, social
from .auth import require_user
from .db import connect
from .mapping import tracks_to_wire
from .ratelimit import _check
from .registration import require_trusted
from .routes_connect import push_to_user
from .routes_social import _http, _run

router = APIRouter(tags=["chat"])

TEXT_MAX = 2000
PER_MINUTE = 40
_BETWEEN = "((from_id=:me AND to_id=:friend) OR (from_id=:friend AND to_id=:me))"


def _clean(text: str) -> str:
    """As it was written, without what only confuses: control characters, and more than one empty line in a row."""
    kept = "".join(c for c in text.replace("\r\n", "\n") if c == "\n" or unicodedata.category(c) not in ("Cc", "Cs"))
    lines = [line.rstrip() for line in kept.strip().split("\n")]
    return "\n".join(line for i, line in enumerate(lines) if line or lines[i - 1])


def _gone(user_id: str) -> dict:
    """Who is not a friend, whatever the reason."""
    return {"id": user_id, "name": "", "avatar": [], "gone": True}


def _wire(rows: list, me: str, friends: Container[str]) -> list[dict]:
    songs = nova_db.get_tracks_by_ids([r["track_id"] for r in rows if r["track_id"]])
    wires = {w["id"]: w for w in tracks_to_wire(list(songs.values()))}

    def news(r) -> dict:
        if r["to_id"] not in friends:       # what I wrote, to somebody who still is one
            return {}
        return {"read": r["read_at"] is not None, **(sent_songs.wire(r) if r["track_id"] else {})}
    return [{"id": r["id"], "mine": r["from_id"] == me, "text": r["note"], "at": r["created_at"], **news(r),
             # A song that is gone, or that is only its owner's again: there was one, and no more is said.
             **({"track": wires.get(r["track_id"])} if r["track_id"] else {})} for r in rows]


def messages(me: str, friend: str, before: Optional[str], limit: int) -> dict:
    friends = {friend: person for person in social._people([friend]).values()} if social.are_friends(me, friend) else {}
    who = {"me": me, "friend": friend, "limit": limit + 1, "before": before}
    with connect() as conn:
        older = f" AND rowid < (SELECT rowid FROM v1_song_messages WHERE id=:before AND {_BETWEEN})" if before else ""
        rows = conn.execute(f"SELECT * FROM v1_song_messages WHERE {_BETWEEN}{older} ORDER BY rowid DESC LIMIT :limit", who).fetchall()
        if not friends and not rows and not conn.execute(f"SELECT 1 FROM v1_song_messages WHERE {_BETWEEN}", who).fetchone():
            raise social.SocialError(404, "not_found", "There is nobody here.")
    return {"person": friends.get(friend) or _gone(friend), "items": _wire(rows[:limit][::-1], me, friends), "more": len(rows) > limit}


def chats(me: str) -> list[dict]:
    with connect() as conn:
        rows = conn.execute(
            "SELECT m.*, CASE WHEN from_id=:me THEN to_id ELSE from_id END AS friend FROM v1_song_messages m WHERE rowid IN"
            " (SELECT MAX(rowid) FROM v1_song_messages WHERE from_id=:me OR to_id=:me"
            "  GROUP BY CASE WHEN from_id=:me THEN to_id ELSE from_id END) ORDER BY rowid DESC", {"me": me}).fetchall()
        unread = dict(conn.execute("SELECT from_id, COUNT(*) FROM v1_song_messages WHERE to_id=? AND read_at IS NULL GROUP BY 1", (me,)).fetchall())
    friends = social.friends_of(me)
    return [{"person": friends.get(r["friend"]) or _gone(r["friend"]), "last": last,
             "unread": unread.get(r["friend"], 0) if r["friend"] in friends else 0}
            for r, last in zip(rows, _wire(rows, me, friends))]


def send(me: str, friend: str, text: str, track_id: str) -> dict:
    text = _clean(text)
    if len(text) > TEXT_MAX or not (text or track_id):
        raise social.SocialError(400, "bad_request", f"Between 1 and {TEXT_MAX} characters, or a song.")
    sent = social.store_message(me, friend, track_id, text)
    with connect() as conn:
        rows = conn.execute("SELECT * FROM v1_song_messages WHERE id=?", (sent["id"],)).fetchall()
    return _wire(rows, me, {friend})[0]


def mark_read(me: str, friend: str) -> bool:
    """Whether there was anything to read."""
    if not social.are_friends(me, friend):
        raise social.SocialError(404, "not_found", "There is nobody here.")
    return bool(social.read_from(me, friend))


def delete(me: str, message_id: str) -> Optional[str]:
    """Returns who it was for, if they are friends."""
    with connect() as conn:
        row = conn.execute("SELECT to_id FROM v1_song_messages WHERE id=? AND from_id=?", (message_id, me)).fetchone()
        if not row:
            raise social.SocialError(404, "not_found", "Message not found.")
        conn.execute("DELETE FROM v1_song_messages WHERE id=?", (message_id,))
    return row["to_id"] if social.are_friends(me, row["to_id"]) else None


class MessageBody(BaseModel):
    text: str = Field(default="", max_length=TEXT_MAX * 2)
    trackId: str = Field(default="", max_length=128)


@router.get("/friends/chats")
async def my_chats(account: dict = Depends(require_user)):
    return {"items": await _run(chats, account["id"])}


@router.get("/friends/{user_id}/messages")
async def read_messages(user_id: str = Path(max_length=64), before: Optional[str] = Query(None, max_length=64),
                        limit: int = Query(50, ge=1, le=100), account: dict = Depends(require_user)):
    return await _run(messages, account["id"], user_id, before, limit)


@router.post("/friends/{user_id}/messages", status_code=201)
async def send_message(body: MessageBody, user_id: str = Path(max_length=64), account: dict = Depends(require_trusted)):
    wait = _check(("chat", account["id"]), PER_MINUTE, 60)
    if wait:
        error = _http(social.SocialError(429, "rate_limited", "Too many messages. Wait a moment."))
        error.headers = {"Retry-After": str(wait)}
        raise error
    sent = await _run(send, account["id"], user_id, body.text, body.trackId)
    await push_to_user(user_id, {"type": "social", "what": "message", "from": account["id"], "name": social.public_name(account)})
    await push_to_user(account["id"], sent_songs.CHANGED)       # my other devices
    push.message_sent(sent["id"])
    return sent


@router.post("/friends/{user_id}/messages/read", status_code=204)
async def messages_read(user_id: str = Path(max_length=64), account: dict = Depends(require_user)):
    if await _run(mark_read, account["id"], user_id):
        await push_to_user(account["id"], sent_songs.CHANGED)
        await push_to_user(user_id, sent_songs.CHANGED)
    return Response(status_code=204)


@router.delete("/friends/messages/{message_id}", status_code=204)
async def delete_message(message_id: str = Path(max_length=64), account: dict = Depends(require_user)):
    friend = await _run(delete, account["id"], message_id)
    await push_to_user(account["id"], sent_songs.CHANGED)
    if friend:
        await push_to_user(friend, sent_songs.CHANGED)
    return Response(status_code=204)
