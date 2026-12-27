"""
/v1 — whose library each song is in (rules in ownership.py).

  GET    /v1/library/songs/{id}/scope                        who has it, who added it and what may be done
  PUT    /v1/library/songs/{id}/scope   {shared}             share it with everybody, or stop
  PUT    /v1/library/songs/{id}                              into my library
  DELETE /v1/library/songs/{id}                              out of it
  GET    /v1/library/added                                   what I added
  GET    /v1/me/library                 PATCH {shareNew}
  GET    /v1/admin/song-log                                  who added, shared or took out each song (administrators)
"""
from __future__ import annotations

from typing import Literal, Optional

from fastapi import APIRouter, Depends, HTTPException, Query, Response
from pydantic import BaseModel

from . import ownership, social
from .auth import require_user
from .mapping import _art_images, tracks_to_wire
from .registration import require_trusted
from .roles import require_admin

router = APIRouter(tags=["library"])


class ScopeBody(BaseModel):
    shared: bool


class PrefsBody(BaseModel):
    shareNew: bool


def _http(e: ownership.ScopeError) -> HTTPException:
    return HTTPException(e.status, detail={"message": str(e), "code": e.code})


@router.get("/library/songs/{track_id}/scope")
def song_scope(track_id: str, account: dict = Depends(require_user)):
    try:
        return ownership.scope(account, track_id)
    except ownership.ScopeError as e:
        raise _http(e) from None


@router.put("/library/songs/{track_id}/scope")
def share_song(track_id: str, body: ScopeBody, account: dict = Depends(require_trusted)):
    try:
        ownership.set_shared(account, track_id, body.shared)
        return ownership.scope(account, track_id)
    except ownership.ScopeError as e:
        raise _http(e) from None


@router.put("/library/songs/{track_id}", status_code=204)
def hold_song(track_id: str, account: dict = Depends(require_user)):
    try:
        ownership._song(track_id)
    except ownership.ScopeError as e:
        raise _http(e) from None
    ownership.hold(account["id"], [track_id])
    return Response(status_code=204)


@router.delete("/library/songs/{track_id}", status_code=204)
def drop_song(track_id: str, account: dict = Depends(require_user)):
    try:
        ownership.remove(account, track_id)
    except ownership.ScopeError as e:
        raise _http(e) from None
    return Response(status_code=204)


@router.get("/library/added")
def added_songs(offset: int = Query(0, ge=0), limit: int = Query(50, ge=1, le=5000), account: dict = Depends(require_user)):
    from .routes_library import _liked_set
    found, total = ownership.added_by(account["id"], offset, limit)
    wires = tracks_to_wire([f["row"] for f in found], _liked_set(account["id"]))
    return {"items": [{"track": wire, "at": f["at"], "shared": f["shared"], "source": f["source"]} for f, wire in zip(found, wires)],
            "offset": offset, "limit": limit, "total": total}


@router.get("/me/library")
def preferences(account: dict = Depends(require_user)):
    return {"shareNew": ownership.share_new(account["id"])}


@router.patch("/me/library")
def save_preferences(body: PrefsBody, account: dict = Depends(require_user)):
    ownership.set_share_new(account["id"], body.shareNew)
    return {"shareNew": body.shareNew}


@router.get("/admin/song-log")
def song_log(
    offset: int = Query(0, ge=0),
    limit: int = Query(50, ge=1, le=5000),
    user: Optional[str] = Query(None, max_length=64),
    action: Optional[Literal["added", "joined", "shared", "unshared", "removed"]] = Query(None),
    q: Optional[str] = Query(None, max_length=200),
    account: dict = Depends(require_admin),
):
    rows, total = ownership.log(offset, limit, user, action, q)
    people = social._people((r["user_id"] for r in rows if r["user_id"]), every=True)
    items = []
    for r in rows:
        song = r["row"]
        items.append({
            "id": r["id"], "at": r["at"], "action": r["action"], "source": r["source"], "trackId": r["track_id"],
            "title": (song or r)["title"] or "", "artist": (song or r)["artist"] or "",
            "artwork": _art_images(song["id"], song["cover_path"]) if song else [],
            "exists": song is not None, "scope": r["scope"], "user": people.get(r["user_id"]),
        })
    return {"items": items, "offset": offset, "limit": limit, "total": total}
