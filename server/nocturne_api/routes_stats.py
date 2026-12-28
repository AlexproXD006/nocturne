"""
/v1/stats/summary, /v1/stats/history, /v1/stats/heatmap — per-user listening stats.
/v1/artists/{id}/image — Deezer artist photo (cached).
"""
from __future__ import annotations

import os
import sys
from datetime import datetime
from typing import Literal

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "backend"))

from fastapi import APIRouter, Depends, HTTPException, Query

from . import catalog, stats as S, uploads
from .artist_images import get_artist_image, get_artist_images
from .auth import require_user
from .db import connect
from .ids import artist_id, lookup_entity
from .mapping import album_to_wire, artist_to_wire, track_to_wire

import database as nova_db

router = APIRouter(tags=["stats"])


def _track_rows(track_ids: set[str]) -> dict[str, dict]:
    rows: dict[str, dict] = {}
    ids = list(track_ids)
    if not ids:
        return rows
    conn = nova_db.connect()
    try:
        for i in range(0, len(ids), 500):
            chunk = ids[i : i + 500]
            q = ",".join("?" * len(chunk))
            for r in conn.execute(f"SELECT * FROM tracks WHERE id IN ({q})", chunk):
                d = dict(r)
                rows[d["id"]] = d
    finally:
        conn.close()
    return rows


def _meta(plays: list[dict], cat: catalog.Catalog):
    """rows and durations by track, and the ids of each one's artists."""
    rows = _track_rows({p["track_id"] for p in plays})
    durations = {tid: r.get("duration") or 0 for tid, r in rows.items()}
    artists_of = {tid: [artist_id(n) for n in cat.song(r).artists] for tid, r in rows.items()}
    return rows, durations, artists_of


def _today():
    return datetime.now(S.TZ).date()


def _range_totals(user_id: str, kind: str, offset: int):
    """(start, end, plays) for the period; start/end None for 'all'."""
    if kind == "all":
        start = end = None
    else:
        start = S.period_start(kind, _today(), offset)
        end = S.period_end(kind, start)
    with connect() as conn:
        plays = S.fetch_plays(conn, user_id, start, end)
    return start, end, plays


@router.get("/stats/summary")
async def stats_summary(
    range: Literal["week", "month", "year", "all"] = "week",
    offset: int = Query(0, ge=0, le=1000),
    limit: int = Query(10, ge=1, le=50),
    account: dict = Depends(require_user),
):
    uid = account["id"]
    start, end, plays = _range_totals(uid, range, offset)
    cat = catalog.current()
    rows, durations, artists_of = _meta(plays, cat)
    cur = S.totals(plays, durations, artists_of)

    prev = None
    if range != "all":
        _, _, pplays = _range_totals(uid, range, offset + 1)
        prows, pdur, part = _meta(pplays, cat)
        prev = S.totals(pplays, pdur, part)

    top_tracks = []
    for tid, n, secs in S.group_by_key(plays, durations, lambda t: [t] if t in rows else [])[:limit]:
        top_tracks.append({"track": track_to_wire(rows[tid], cat=cat), "plays": n, "minutes": S.minutes(secs)})

    art = S.group_by_key(plays, durations, lambda t: artists_of.get(t, []))[:limit]
    names = {artist_id(n): n for r in rows.values() for n in cat.song(r).artists}
    names.update((aid, cat.artists[aid].name) for aid, _, _ in art if aid in cat.artists)
    images = await get_artist_images([names[a[0]] for a in art])
    top_artists = []
    for aid, n, secs in art:
        w = artist_to_wire(names[aid])
        w["image"] = images.get(names[aid])
        top_artists.append({"artist": w, "plays": n, "minutes": S.minutes(secs)})

    def album_keys(t):
        key = cat.song(rows[t]).album_id if t in rows else None
        return [key] if key in cat.albums else []

    top_albums = [{"album": album_to_wire(cat.albums[key]), "plays": n, "minutes": S.minutes(secs)}
                  for key, n, secs in S.group_by_key(plays, durations, album_keys)[:limit]]

    return {
        "range": range,
        "offset": 0 if range == "all" else offset,
        "start": start.isoformat() if start else None,
        "end": end.isoformat() if end else None,
        "label": S.period_label(range, start),
        "timezone": "Europe/Madrid",
        "totals": cur,
        "previous": prev,
        "delta": S.delta(cur, prev),
        "topTracks": top_tracks,
        "topArtists": top_artists,
        "topAlbums": top_albums,
    }


@router.get("/stats/history")
async def stats_history(
    period: Literal["week", "month"] = "week",
    count: int = Query(26, ge=1, le=120),
    account: dict = Depends(require_user),
):
    buckets = S.history_buckets(period, count, _today())
    with connect() as conn:
        plays = S.fetch_plays(conn, account["id"], buckets[0], None)
    _, durations, _ = _meta(plays, catalog.current())
    return {"period": period, "timezone": "Europe/Madrid",
            "items": S.bucketize(plays, durations, period, buckets)}


@router.get("/stats/heatmap")
async def stats_heatmap(
    range: Literal["week", "month", "year", "all"] = "year",
    offset: int = Query(0, ge=0, le=1000),
    account: dict = Depends(require_user),
):
    _, _, plays = _range_totals(account["id"], range, offset)
    _, durations, _ = _meta(plays, catalog.current())
    return {"range": range, "offset": offset, "timezone": "Europe/Madrid",
            "weekdays": ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"],
            "minutes": S.heatmap(plays, durations)}


@router.get("/artists/{artist_id}/image")
async def artist_image(artist_id: str, account: dict = Depends(require_user)):
    ent = lookup_entity(artist_id)
    if not ent or ent["kind"] != "artist" or (uploads.unseen() and not catalog.current().artist(artist_id)):
        raise HTTPException(status_code=404, detail={"message": "Artist not found.", "code": "not_found"})
    return {"id": artist_id, "name": ent["name"], "url": await get_artist_image(ent["name"])}
