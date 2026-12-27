"""
/v1/library/playlists, /v1/playlists/* — read + write API for playlists.

Visibility/ownership rules live in nocturne_api/playlists.py: `_load` applies them. Changing the songs takes
`edit=True` (owner, editors, admins); the playlist itself, `manage=True` (owner and admins).
Opening a playlist and choosing its editors: routes_social.py.
"""
from __future__ import annotations

import asyncio
from collections import Counter
from typing import Any, Optional

from fastapi import APIRouter, Depends, HTTPException, Query, Response
from pydantic import BaseModel

from .auth import require_user
from .mapping import tracks_to_wire
from . import playlist_access
from . import playlists as pl
from . import smart_playlists as smart
from . import social

import database as nova_db  # NOVA's database module (sys.path set by playlists.py)

router = APIRouter(tags=["playlists"])

MAX_TRACK_IDS = 5000


def _err(status: int, code: str, message: str) -> HTTPException:
    return HTTPException(status_code=status, detail={"message": message, "code": code})


def _not_found() -> HTTPException:
    return _err(404, "not_found", "Playlist not found.")


def _smart(playlist_id: str, account: dict) -> dict:
    row = smart.get(playlist_id, account["id"])
    if not row:
        raise _not_found()  # only its owner knows it exists, admins included
    return row


def _clean_rules(rules: Any) -> dict:
    try:
        return smart.check_rules(rules)
    except smart.RulesError as exc:
        raise _err(400, "bad_rules", str(exc))


def _load(playlist_id: str, account: dict, *, edit: bool = False, manage: bool = False) -> tuple[dict, Optional[dict]]:
    if smart.is_smart(playlist_id):  # whatever gets here would change its songs or share it
        _smart(playlist_id, account)
        raise _err(409, "smart_playlist", "A smart playlist fills itself: its songs can't be changed or shared.")
    row = nova_db.get_playlist(playlist_id)
    if not row:
        raise _not_found()
    meta = pl.get_meta(playlist_id)
    if not pl.can_view(account, meta) and not pl.share_tokens([playlist_id]) and not social.shown_to(account["id"], playlist_id):
        raise _not_found()  # someone else's private playlist: don't reveal it exists
    if (edit and not pl.can_edit(account, meta)) or (manage and not pl.can_manage(account, meta)):
        raise _err(403, "forbidden", "You can't edit this playlist.")
    return row, meta


def _detail(playlist_id: str, account: dict) -> dict:
    from .routes_library import _liked_set
    row = nova_db.get_playlist(playlist_id)
    meta = pl.get_meta(playlist_id)
    obj = pl.to_wire(row, meta, account)
    liked = _liked_set(account["id"])
    tracks = nova_db.get_playlist_tracks(playlist_id)
    added = {e: at for e, _, at in pl.playlist_entries_full(playlist_id)}
    by = playlist_access.credited(playlist_id, pl.owner_of(meta), account["id"], [t["entry_id"] for t in tracks])
    obj["tracks"] = [dict(wire, entryId=t["entry_id"],
                          **({"addedAt": added[t["entry_id"]]} if added.get(t["entry_id"]) else {}),
                          **({"addedBy": by[t["entry_id"]]} if t["entry_id"] in by else {}))
                     for t, wire in zip(tracks, tracks_to_wire(tracks, liked))]
    obj["trackCount"] = len(tracks)
    return obj


def _summary(playlist_id: str, account: dict) -> dict:
    return pl.to_wire(nova_db.get_playlist(playlist_id), pl.get_meta(playlist_id), account)


def _clean_name(name: Optional[str]) -> str:
    name = (name or "").strip()
    if not name or len(name) > pl.NAME_MAX:
        raise _err(400, "bad_request", f"Name must be 1–{pl.NAME_MAX} characters.")
    return name


def _clean_description(desc: Optional[str]) -> Optional[str]:
    if desc is None:
        return None
    desc = desc.strip()
    if len(desc) > pl.DESCRIPTION_MAX:
        raise _err(400, "bad_request", f"Description must be at most {pl.DESCRIPTION_MAX} characters.")
    return desc


def _clean_ids(ids, *, required: bool, field: str = "trackIds") -> list[str]:
    if ids is None:
        if required:
            raise _err(400, "bad_request", f"{field} is required.")
        return []
    if not isinstance(ids, list) or not all(isinstance(i, str) and i for i in ids):
        raise _err(400, "bad_request", f"{field} must be a list of ids.")
    if len(ids) > MAX_TRACK_IDS:
        raise _err(400, "bad_request", f"At most {MAX_TRACK_IDS} ids per request.")
    return ids


# ---------------------------------------------------------------------------
# Read
# ---------------------------------------------------------------------------

@router.get("/library/playlists")
async def list_playlists(
    offset: int = Query(0, ge=0),
    limit: int = Query(50, ge=1, le=200),
    account: dict = Depends(require_user),
):
    items, total = await asyncio.to_thread(pl.list_wire, account, offset, limit)
    return {"items": items, "offset": offset, "limit": limit, "total": total}


@router.get("/playlists/open")
async def open_playlists(
    offset: int = Query(0, ge=0),
    limit: int = Query(50, ge=1, le=200),
    account: dict = Depends(require_user),
):
    items, total = await asyncio.to_thread(pl.open_wire, account, offset, limit)
    return {"items": items, "offset": offset, "limit": limit, "total": total}


@router.get("/playlists/{playlist_id}")
@router.get("/library/playlists/{playlist_id}")
async def get_playlist(playlist_id: str, account: dict = Depends(require_user)):
    if smart.is_smart(playlist_id):
        return await asyncio.to_thread(smart.detail, account, _smart(playlist_id, account))
    _load(playlist_id, account)
    out = await asyncio.to_thread(_detail, playlist_id, account)
    followed = await asyncio.to_thread(social.follow_state, account["id"], playlist_id)
    return out if followed is None else {**out, "followed": followed}


# ---------------------------------------------------------------------------
# Write
# ---------------------------------------------------------------------------

class CreateBody(BaseModel):
    name: Optional[str] = None
    description: Optional[str] = None
    trackIds: Optional[list] = None
    rules: Optional[Any] = None


class PatchBody(BaseModel):
    name: Optional[str] = None
    description: Optional[str] = None
    rules: Optional[Any] = None


class PreviewBody(BaseModel):
    rules: Optional[Any] = None
    id: Optional[str] = None


class TrackIdsBody(BaseModel):
    trackIds: Optional[list] = None


class AddTracksBody(BaseModel):
    trackIds: Optional[list] = None
    allowDuplicates: Optional[bool] = False


class ReorderBody(BaseModel):
    trackIds: Optional[list] = None
    entryIds: Optional[list] = None


@router.post("/playlists", status_code=201)
async def create_playlist(body: CreateBody, account: dict = Depends(require_user)):
    name = _clean_name(body.name)
    desc = _clean_description(body.description)
    if body.rules is not None:
        if body.trackIds is not None:
            raise _err(400, "bad_request", "Send rules or trackIds, not both.")
        rules = _clean_rules(body.rules)
        smart_row = await asyncio.to_thread(smart.create, account["id"], name, desc, rules)
        if not smart_row:
            raise _err(409, "limit_reached", f"At most {smart.MAX_PER_ACCOUNT} smart playlists per account.")
        return await asyncio.to_thread(smart.detail, account, smart_row)
    ids = _clean_ids(body.trackIds, required=False)
    row = await asyncio.to_thread(pl.create, name, account["id"], desc, ids)
    return await asyncio.to_thread(_detail, row["id"], account)


@router.post("/smart-playlists/preview")
async def preview_smart_playlist(body: PreviewBody, account: dict = Depends(require_user)):
    rules = _clean_rules(body.rules)
    return await asyncio.to_thread(smart.preview, account, rules, body.id)


@router.patch("/playlists/{playlist_id}")
async def update_playlist(playlist_id: str, body: PatchBody, account: dict = Depends(require_user)):
    fields = body.model_fields_set if hasattr(body, "model_fields_set") else body.__fields_set__
    if smart.is_smart(playlist_id):
        _smart(playlist_id, account)
        await asyncio.to_thread(
            smart.update, playlist_id, account["id"],
            name=_clean_name(body.name) if "name" in fields else None,
            description=_clean_description(body.description), set_description="description" in fields,
            rules=_clean_rules(body.rules) if "rules" in fields else None)
        return (await asyncio.to_thread(smart.summaries, account, [_smart(playlist_id, account)]))[0]
    _load(playlist_id, account, manage=True)
    if "name" in fields:
        await asyncio.to_thread(pl.rename, playlist_id, _clean_name(body.name))
    if "description" in fields:
        desc = _clean_description(body.description)
        pl._upsert_meta(playlist_id, description=desc or None, set_description=True)
    else:
        pl.touch(playlist_id)
    return await asyncio.to_thread(_summary, playlist_id, account)


@router.delete("/playlists/{playlist_id}", status_code=204)
async def delete_playlist(playlist_id: str, account: dict = Depends(require_user)):
    if smart.is_smart(playlist_id):
        _smart(playlist_id, account)
        await asyncio.to_thread(smart.delete, playlist_id, account["id"])
        return Response(status_code=204)
    _load(playlist_id, account, manage=True)
    await asyncio.to_thread(pl.delete, playlist_id)
    return Response(status_code=204)


@router.post("/playlists/{playlist_id}/tracks")
async def add_tracks(playlist_id: str, body: AddTracksBody, account: dict = Depends(require_user)):
    _load(playlist_id, account, edit=True)
    ids = _clean_ids(body.trackIds, required=True)
    added, skipped = await asyncio.to_thread(pl.append_tracks, playlist_id, ids,
                                             bool(body.allowDuplicates), account["id"])
    pl.touch(playlist_id)
    return {
        "added": added,
        "skipped": skipped,
        "playlist": await asyncio.to_thread(_summary, playlist_id, account),
    }


@router.delete("/playlists/{playlist_id}/entries/{entry_id}", status_code=204)
async def remove_entry(playlist_id: str, entry_id: str, account: dict = Depends(require_user)):
    """Remove ONE occurrence of a track (by its entryId)."""
    _load(playlist_id, account, edit=True)
    if not await asyncio.to_thread(pl.remove_entry, playlist_id, entry_id):
        raise _err(404, "not_found", "Entry not found in this playlist.")
    pl.touch(playlist_id)
    return Response(status_code=204)


@router.delete("/playlists/{playlist_id}/tracks/{track_id}", status_code=204)
async def remove_track(playlist_id: str, track_id: str, account: dict = Depends(require_user)):
    _load(playlist_id, account, edit=True)
    if await asyncio.to_thread(pl.remove_track, playlist_id, track_id):
        pl.touch(playlist_id)
    return Response(status_code=204)


@router.put("/playlists/{playlist_id}/tracks")
async def reorder_tracks(playlist_id: str, body: ReorderBody, account: dict = Depends(require_user)):
    """Reorder with either {entryIds} (permutation of the current entry ids) or the
    legacy {trackIds} (permutation of the current multiset of track ids)."""
    _load(playlist_id, account, edit=True)
    entries = await asyncio.to_thread(pl.playlist_entries, playlist_id)
    if body.entryIds is not None:
        ids = _clean_ids(body.entryIds, required=True, field="entryIds")
        current = [e for e, _ in entries]
        if len(ids) != len(current) or len(set(ids)) != len(ids) or set(ids) != set(current):
            raise _err(400, "bad_request", "entryIds must be a permutation of the playlist's current entries.")
        if ids != current:
            await asyncio.to_thread(pl.set_entry_order, playlist_id, ids)
            pl.touch(playlist_id)
        return await asyncio.to_thread(_detail, playlist_id, account)
    ids = _clean_ids(body.trackIds, required=True)
    current = [t for _, t in entries]
    if len(ids) != len(current) or Counter(ids) != Counter(current):
        raise _err(400, "bad_request", "trackIds must be a permutation of the playlist's current tracks.")
    if ids != current:
        await asyncio.to_thread(pl.set_order, playlist_id, ids)
        pl.touch(playlist_id)
    return await asyncio.to_thread(_detail, playlist_id, account)
