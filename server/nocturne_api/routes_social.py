"""
Friends and profiles (see social.py for who sees what):

  GET    /v1/me/social                         my settings
  PATCH  /v1/me/social                         {bio?, showProfile?, showNow?, showTop?, showActivity?}
  PUT    /v1/me/social/private                 {on}   private session, 6 hours at most
  POST   /v1/me/social/invite                  {renew?} -> {token, url}
  GET    /v1/friends                           friends, requests, blocked
  POST   /v1/friends/requests                  {username} | {invite}   always 202
  DELETE /v1/friends/requests/{id}             take one back
  GET    /v1/friends/invites/{token}           who is behind a link
  POST   /v1/friends/{id}/accept
  DELETE /v1/friends/{id}                      stop being friends, or decline
  PUT    /v1/friends/{id}/block                DELETE to undo
  GET    /v1/friends/{id}/blend                songs for the two
  POST   /v1/friends/{id}/songs                {trackId, note?}
  GET    /v1/friends/activity
  GET    /v1/me/songs                          songs received;  POST /v1/me/songs/read;  DELETE /v1/me/songs/{id}
  GET    /v1/profiles/{id}
  PUT    /v1/playlists/{id}/profile            {on}   publish on my profile
  PUT    /v1/playlists/{id}/follow             {on}   keep a friend's playlist, or an open one
  PUT    /v1/playlists/{id}/open               {on}   let every account here see it (playlist_access.py)
  GET    /v1/playlists/{id}/editors            who fills it, for those who do
  PUT    /v1/playlists/{id}/editors/{userId}   let a friend change its songs
  DELETE /v1/playlists/{id}/editors/{userId}   the owner, or that person leaving
"""
from __future__ import annotations

import asyncio
import re
from typing import Optional

from fastapi import APIRouter, Depends, HTTPException, Path, Query, Response
from pydantic import BaseModel, Field

from . import config, playlist_access, playlists as pl, push, sent_songs, social
from .auth import require_user
from .mapping import tracks_to_wire
from .ratelimit import _check
from .registration import require_trusted
from .routes_connect import push_to_user

router = APIRouter(tags=["social"])

REQUESTS_PER_HOUR = 20
SONGS_PER_HOUR = 60
EDITORS_PER_HOUR = 60
OPENED_PER_HOUR = 60
_TOKEN_RE = re.compile(r"^[A-Za-z0-9_-]{16,64}$")


def _http(e: social.SocialError) -> HTTPException:
    return HTTPException(status_code=e.status, detail={"message": str(e), "code": e.code})


async def _run(fn, *args):
    try:
        return await asyncio.to_thread(fn, *args)
    except social.SocialError as e:
        raise _http(e) from None


def _limit(what: str, user_id: str, times: int) -> None:
    wait = _check((what, user_id), times, 3600)
    if wait:
        raise HTTPException(429, detail={"message": "Too many requests.", "code": "rate_limited"}, headers={"Retry-After": str(wait)})


def _token(token: str) -> str:
    if not _TOKEN_RE.match(token):
        raise _http(social.SocialError(404, "not_found", "This link no longer works."))
    return token


# ── My settings ──────────────────────────────────────────────────────────────

class SettingsBody(BaseModel):
    bio: Optional[str] = Field(default=None, max_length=1000)
    showProfile: Optional[bool] = None
    showNow: Optional[bool] = None
    showTop: Optional[bool] = None
    showActivity: Optional[bool] = None


class OnBody(BaseModel):
    on: bool


class InviteBody(BaseModel):
    renew: bool = False


@router.get("/me/social")
async def my_settings(account: dict = Depends(require_user)):
    return await _run(social.settings, account["id"])


@router.patch("/me/social")
async def change_settings(body: SettingsBody, account: dict = Depends(require_user)):
    switches = {k: v for k in social.SWITCHES if (v := getattr(body, k)) is not None}
    return await _run(social.save_settings, account["id"], body.bio, switches)


@router.put("/me/social/private")
async def private_session(body: OnBody, account: dict = Depends(require_user)):
    _limit("private-session", account["id"], 60)
    return await _run(social.set_private, account["id"], body.on)


@router.post("/me/social/invite")
async def my_invite(body: InviteBody, account: dict = Depends(require_trusted)):
    token = await _run(social.invite_token, account["id"], body.renew)
    return {"token": token, "url": f"{config.PUBLIC_URL}/app/?amigo={token}"}


# ── Friends ──────────────────────────────────────────────────────────────────

class RequestBody(BaseModel):
    username: Optional[str] = Field(default=None, min_length=1, max_length=64)
    invite: Optional[str] = Field(default=None, max_length=64)


class SongBody(BaseModel):
    trackId: str = Field(min_length=1, max_length=128)
    note: str = Field(default="", max_length=1000)


@router.get("/friends")
async def friends(account: dict = Depends(require_user)):
    return await _run(social.overview, account["id"])


@router.get("/friends/activity")
async def friends_activity(limit: int = Query(50, ge=1, le=100), account: dict = Depends(require_user)):
    return {"items": await _run(social.activity, account, limit)}


@router.post("/friends/requests", status_code=202)
async def ask(body: RequestBody, account: dict = Depends(require_trusted)):
    """The answer is the same whether or not there is anybody by that name."""
    if (body.username is None) == (body.invite is None):
        raise _http(social.SocialError(400, "bad_request", "Send username or invite."))
    _limit("friend-request", account["id"], REQUESTS_PER_HOUR)
    if body.invite is not None:
        who, happened = await _run(social.use_invite, account["id"], _token(body.invite))
    else:
        who, happened = await _run(social.request_by_username, account["id"], body.username)
    if who and happened:
        await push_to_user(who, {"type": "social", "what": happened})
    return {"ok": True}


@router.delete("/friends/requests/{ask_id}", status_code=204)
async def take_back(ask_id: str, account: dict = Depends(require_user)):
    await _run(social.take_back, account["id"], ask_id)
    return Response(status_code=204)


@router.get("/friends/invites/{token}")
async def see_invite(token: str, account: dict = Depends(require_user)):
    return await _run(social.see_invite, account["id"], _token(token))


@router.post("/friends/{user_id}/accept", status_code=204)
async def accept(user_id: str = Path(max_length=64), account: dict = Depends(require_user)):
    await _run(social.accept, account["id"], user_id)
    await push_to_user(user_id, {"type": "social", "what": "accepted"})
    return Response(status_code=204)


async def _parted(user_id: str, were_friends: bool) -> None:
    """Their open apps look again, without a word: the same for a block, and nothing when a request is declined."""
    if were_friends:
        await push_to_user(user_id, sent_songs.CHANGED)


@router.delete("/friends/{user_id}", status_code=204)
async def remove(user_id: str = Path(max_length=64), account: dict = Depends(require_user)):
    await _parted(user_id, await _run(social.remove, account["id"], user_id))
    return Response(status_code=204)


@router.put("/friends/{user_id}/block", status_code=204)
async def block(user_id: str = Path(max_length=64), account: dict = Depends(require_user)):
    await _parted(user_id, await _run(social.block, account["id"], user_id))
    return Response(status_code=204)


@router.delete("/friends/{user_id}/block", status_code=204)
async def unblock(user_id: str = Path(max_length=64), account: dict = Depends(require_user)):
    await _run(social.unblock, account["id"], user_id)
    return Response(status_code=204)


@router.get("/friends/{user_id}/blend")
async def blend(user_id: str = Path(max_length=64), account: dict = Depends(require_user)):
    from .routes_library import _liked_set
    if not await _run(social.are_friends, account["id"], user_id):
        raise _http(social.SocialError(404, "not_found", "There is nobody here."))
    rows = await _run(social.blend, account["id"], user_id)
    return {"items": await asyncio.to_thread(tracks_to_wire, rows, _liked_set(account["id"]))}


@router.post("/friends/{user_id}/songs", status_code=201)
async def send_song(body: SongBody, user_id: str = Path(max_length=64), account: dict = Depends(require_trusted)):
    _limit("friend-song", account["id"], SONGS_PER_HOUR)
    sent = await _run(social.send_song, account["id"], user_id, body.trackId, body.note)
    await push_to_user(user_id, {"type": "social", "what": "song"})
    push.message_sent(sent["id"])
    return sent


@router.get("/profiles/{user_id}")
async def profile(user_id: str = Path(max_length=64), account: dict = Depends(require_user)):
    return await _run(social.profile, account, user_id)


# ── Songs received ───────────────────────────────────────────────────────────

@router.get("/me/songs")
async def received(account: dict = Depends(require_user)):
    return {"items": await _run(social.received_songs, account["id"])}


async def _tell(senders: list[str]) -> None:
    for sender in senders:
        await push_to_user(sender, sent_songs.CHANGED)


@router.post("/me/songs/read", status_code=204)
async def read(account: dict = Depends(require_user)):
    await _tell(await _run(social.read_songs, account["id"]))
    return Response(status_code=204)


@router.delete("/me/songs/{message_id}", status_code=204)
async def delete_song(message_id: str, account: dict = Depends(require_user)):
    await _tell(await _run(social.delete_song, account["id"], message_id))
    return Response(status_code=204)


# ── Playlists on the profile, open and with editors ──────────────────────────

def _own(playlist_id: str, account: dict) -> None:
    """An administrator may change it, but it is not theirs to show to anybody."""
    from .routes_playlists import _load
    _, meta = _load(playlist_id, account)
    if pl.owner_of(meta) != account["id"]:
        raise _http(social.SocialError(403, "forbidden", "Only its owner can do this."))


@router.put("/playlists/{playlist_id}/profile")
async def publish(playlist_id: str, body: OnBody, account: dict = Depends(require_trusted)):
    from .routes_playlists import _summary
    _own(playlist_id, account)
    await _run(social.publish, playlist_id, account["id"], body.on)
    return await asyncio.to_thread(_summary, playlist_id, account)


@router.put("/playlists/{playlist_id}/follow", status_code=204)
async def follow(playlist_id: str, body: OnBody, account: dict = Depends(require_user)):
    await _run(social.follow, account["id"], playlist_id, body.on)
    return Response(status_code=204)


@router.put("/playlists/{playlist_id}/open")
async def open_to_all(playlist_id: str, body: OnBody, account: dict = Depends(require_trusted)):
    from .routes_playlists import _summary
    _own(playlist_id, account)
    _limit("open-playlist", account["id"], OPENED_PER_HOUR)
    await _run(playlist_access.set_open, playlist_id, account["id"], body.on)
    return await asyncio.to_thread(_summary, playlist_id, account)


@router.get("/playlists/{playlist_id}/editors")
async def editors(playlist_id: str, account: dict = Depends(require_user)):
    from .routes_playlists import _load
    _, meta = _load(playlist_id, account)
    owner = pl.owner_of(meta)
    if owner != account["id"] and not playlist_access.is_editor(account["id"], playlist_id):
        raise _http(social.SocialError(403, "forbidden", "Only those who fill it can see who they are."))
    return await _run(playlist_access.editors, playlist_id, owner)


@router.put("/playlists/{playlist_id}/editors/{user_id}", status_code=204)
async def add_editor(playlist_id: str, user_id: str = Path(max_length=64), account: dict = Depends(require_trusted)):
    _own(playlist_id, account)
    _limit("playlist-editor", account["id"], EDITORS_PER_HOUR)
    if await _run(playlist_access.add_editor, playlist_id, account["id"], user_id):
        await push_to_user(user_id, {"type": "social", "what": "editor"})
    return Response(status_code=204)


@router.delete("/playlists/{playlist_id}/editors/{user_id}", status_code=204)
async def remove_editor(playlist_id: str, user_id: str = Path(max_length=64), account: dict = Depends(require_user)):
    if user_id == account["id"]:
        from .routes_playlists import _load
        _load(playlist_id, account)
    else:
        _own(playlist_id, account)
    await _run(playlist_access.remove_editor, playlist_id, user_id)
    return Response(status_code=204)
