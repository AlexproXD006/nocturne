"""
YouTube for the apps that speak Subsonic, which know nothing about it: its results come mixed in the search as
songs with an id of their own ("yt-" and the video), and putting one in a playlist or starring it saves it first.
"""
from __future__ import annotations

import asyncio
import json
import logging
from typing import Awaitable, Callable, Optional

from fastapi import Response
from fastapi.responses import FileResponse

import database as nova_db

from .. import config, media, ownership, routes_youtube, settings_store, youtube as yt
from ..db import connect
from .answer import SubsonicError
from .shape import ROOT_ID, Library, _path_part, _refs

logger = logging.getLogger("nocturne.subsonic")

PREFIX = "yt-"
MAX_RESULTS = 10
MIN_QUERY = 3
TYPING_S = 0.7   # apps search on every key: only the words the person stops at go out
SEARCH_S = 8.0   # after this the library's results go alone
SAVE_S = 40.0    # apps give up at 60; a save that takes longer finishes by itself
KBPS = 128

_last_search: dict[str, object] = {}
_running: set[asyncio.Task] = set()


def video_of(song_id: Optional[str]) -> Optional[str]:
    video = (song_id or "").removeprefix(PREFIX)
    return video if video != song_id and yt.VIDEO_ID_RE.match(video) else None


def _keep(work: Awaitable) -> asyncio.Task:
    """A task that goes on even if nobody waits for it any more."""
    task = asyncio.ensure_future(work)
    _running.add(task)
    task.add_done_callback(_running.discard)
    return task


def child(meta: dict) -> dict:
    title, artist = meta.get("title") or "", meta.get("artist") or ""
    duration = round((meta.get("durationMs") or 0) / 1000)
    song_id = PREFIX + meta["id"]
    return {
        "id": song_id,
        "parent": ROOT_ID,
        "isDir": False,
        "title": title,
        "album": "STREAM",
        "artist": artist,
        "coverArt": song_id,
        "size": max(1, duration) * KBPS * 125,  # a guess: Amperfy hides the songs that have no size
        "contentType": "audio/mp4",
        "suffix": "m4a",
        "duration": duration,
        "bitRate": KBPS,
        "path": f"STREAM/{_path_part(f'{artist} - {title}' if artist else title)}.m4a",
        "type": "music",
        "mediaType": "song",
        "artists": _refs([artist] if artist else []),
        "displayArtist": artist,
    }


# ── search ──────────────────────────────────────────────────────────────────

async def _search(account: dict, query: str) -> tuple[list[dict], dict]:
    yt.usage_hit(account["id"], "search", config.YT_SEARCHES_PER_HOUR, 3600)
    results = await yt.search(query, MAX_RESULTS)
    return results, await asyncio.to_thread(yt.find_in_library, results)


async def find(account: dict, lib: Library, query: str, songs: list[dict], room: int) -> list[dict]:
    """What YouTube adds to the songs the library has found. Never an error: those are always worth showing."""
    query = " ".join(query.split())
    if room <= 0 or len(query) < MIN_QUERY or not settings_store.can_stream_youtube(account):
        return []
    mine = _last_search[account["id"]] = object()
    await asyncio.sleep(TYPING_S)
    if _last_search.get(account["id"]) is not mine:
        return []
    del _last_search[account["id"]]
    task = _keep(_search(account, query))
    await asyncio.wait({task}, timeout=SEARCH_S)
    if not task.done():
        return []
    if error := task.exception():
        logger.info("youtube search skipped: %s", error if isinstance(error, yt.YoutubeError) else type(error).__name__)
        return []
    results, owned = task.result()
    shown = {song["id"] for song in songs}
    hidden = ownership.hidden_from(account["id"])
    out = []
    for result in results[:room]:
        track_id = owned.get(result["id"])
        if track_id is None or track_id in hidden:  # somebody else's: it plays from disk all the same
            out.append(child(result))
        elif track_id in lib.rows and track_id not in shown:
            shown.add(track_id)
            out.append(lib.song(track_id))
    yt.warm([r["id"] for r in results if not owned.get(r["id"])])
    return out


# ── one song ────────────────────────────────────────────────────────────────

async def owned(video: str) -> Optional[str]:
    """The song of the library that was saved from this video."""
    return await asyncio.to_thread(yt.library_track_for, video)


async def song(account: dict, video: str) -> dict:
    routes_youtube._check_allowed(account)
    try:
        meta = yt.meta_for(video) or (await yt.resolve(video)).meta
    except yt.YoutubeError as error:
        raise routes_youtube._yt_err(error) from None
    return child({**meta, "id": video})


async def audio(account: dict, video: str, request) -> Response:
    routes_youtube._check_allowed(account)
    try:
        routes_youtube.count_play(account, video)
    except yt.YoutubeError as error:
        raise routes_youtube._yt_err(error) from None
    return await routes_youtube.audio_response(video, request, None)


async def cover(account: dict, video: str, size: int, request) -> Response:
    allowed = settings_store.can_stream_youtube(account)
    path = await asyncio.to_thread(yt.square_art, video, size or 640) if allowed else None
    if path is None:
        return await media.art_response(None, size, request)
    return FileResponse(path, media_type="image/jpeg", headers={"Cache-Control": "private, max-age=604800"})


# ── saving ──────────────────────────────────────────────────────────────────

async def _save(account: dict, video: str) -> str:
    """Saves the video in the library, or finds it there: the id of the song."""
    if track_id := await owned(video):
        return track_id
    answer = await routes_youtube.save(video, None, account)
    if answer["inLibrary"]:
        return answer["inLibrary"]
    while True:
        with connect() as conn:
            job = conn.execute("SELECT status, track_ids FROM v1_jobs WHERE id=?", (answer["job"]["id"],)).fetchone()
        if job and job["status"] == "done":
            return json.loads(job["track_ids"])[0]
        if not job or job["status"] == "failed":
            raise SubsonicError(0, "The song could not be downloaded from STREAM.")
        await asyncio.sleep(0.5)


async def own(account: dict, ids: list[str], late: Callable[[str], None]) -> list[str]:
    """The same songs, with those of YouTube already saved. One that takes too long is left out, and handed to
    `late` (in a thread) when it is ready. If one fails nothing has been changed yet, and the app is told."""
    videos = list(dict.fromkeys(v for i in ids if (v := video_of(i))))
    if not videos:
        return ids
    routes_youtube._check_allowed(account)
    tasks = {video: _keep(_save(account, video)) for video in videos}
    await asyncio.wait(tasks.values(), timeout=SAVE_S)
    done = {video: task for video, task in tasks.items() if task.done()}
    if errors := [error for task in done.values() if (error := task.exception())]:
        raise errors[0]
    ready = {video: task.result() for video, task in done.items()}

    async def later(task: asyncio.Task) -> None:
        try:
            await asyncio.to_thread(late, await task)
        except Exception as error:
            logger.warning("a song from YouTube was left out: %s", error)

    for task in tasks.values():
        if not task.done():
            _keep(later(task))
    out = []
    for song_id in ids:
        video = video_of(song_id)
        if video is None:
            out.append(song_id)
        elif video in ready:
            out.append(ready[video])
    return out


def add_late(account: dict, playlist_id: str) -> Callable[[str], None]:
    from .. import playlists as pl

    def add(track_id: str) -> None:
        # Asked again: meanwhile it may be gone, or no longer theirs to fill.
        if nova_db.get_playlist(playlist_id) and pl.can_edit(account, pl.get_meta(playlist_id)):
            pl.append_tracks(playlist_id, [track_id], allow_duplicates=True, by=account["id"])
            pl.touch(playlist_id)
    return add
