"""
The songs each account uploads: who may know that one exists, and what its owner and the administrators do with it.

A song is private until an administrator lets everybody have it. Unlike whose library a song is in (ownership.py),
this is a lock, and it fails closed:

  * Whose it is comes from its path, <music>/uploads/users/<account>/..., never from a table: with v1_uploads lost, or
    older than the library after a backup is put back, the songs in there are only their owner's.
  * It is applied where the library is opened. For anybody but the server's own work, `database.connect()` gives a
    connection in which `tracks` (and `hidden_tracks`) only has the songs that person may know of, so a query written
    tomorrow is covered too. To somebody else the song does not exist: 404, never 403.
  * Whoever asks is nobody until they are recognised: every request starts as `ANYBODY` (`as_anybody`, in app.py and
    subsonic/routes.py) and auth.py says who it is. Only what runs outside a request is the server itself. A task
    started by a request goes on seeing what that account sees.

A song that stops being public has to leave the rooms of together.py too: the routes do it, in the event loop.

What the server remembers about the whole library at once (catalogue, search) is kept apart for each `seen()`.
"""
from __future__ import annotations

import os
import re
import sqlite3
import threading
from collections import OrderedDict
from contextlib import contextmanager
from contextvars import ContextVar
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable, Generic, Iterable, Iterator, NamedTuple, Optional, TypeVar

# NOVA backend modules (database, downloader, ...) live in <server root>/backend.
import sys
sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "backend"))

from . import config
from .db import connect

import database as nova_db  # NOVA's database module

PRIVATE, PENDING, PUBLIC = "private", "pending", "public"

_OWNER_RE = re.compile(r"/uploads/users/([^/]+)/")


def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


# ── Who is looking ───────────────────────────────────────────────────────────

class Viewer(NamedTuple):
    user_id: Optional[str]
    admin: bool


ANYBODY = Viewer(None, False)
# None: the server's own work, which sees everything.
_viewer: ContextVar[Optional[Viewer]] = ContextVar("nocturne_viewer", default=None)


def _viewer_of(account: Optional[dict]) -> Viewer:
    if not account or account.get("disabled"):
        return ANYBODY
    return Viewer(account["id"], account.get("role") == "admin")


def look_as(account: Optional[dict]) -> None:
    """For the rest of this request. None: somebody without an account."""
    _viewer.set(_viewer_of(account))


@contextmanager
def _looking(viewer: Optional[Viewer]) -> Iterator[None]:
    token = _viewer.set(viewer)
    try:
        yield
    finally:
        _viewer.reset(token)


def viewing(account: dict):
    """What runs inside sees what this account does."""
    return _looking(_viewer_of(account))


def as_anybody():
    """What runs inside only sees what anybody could: for what others are shown, and for matching songs."""
    return _looking(ANYBODY)


def as_server():
    """What runs inside is the server's own work, whoever asked for it."""
    return _looking(None)


# ── The lock ─────────────────────────────────────────────────────────────────

def owner_of(file_path: Optional[str]) -> Optional[str]:
    """The account whose folder a file is in; None for the songs nobody uploaded this way."""
    found = _OWNER_RE.search(file_path or "")
    return found.group(1) if found else None


_lock = threading.Lock()
_revision = 0
_known_statuses: Optional[tuple[int, dict[str, str]]] = None
_known_closed: Optional[tuple[int, dict[str, str]]] = None


def _changed() -> None:
    global _revision
    with _lock:
        _revision += 1


def revision() -> int:
    """Grows with every change in what is whose or public."""
    return _revision


def restored() -> None:
    """The databases changed under us (a backup was put back, a test)."""
    _changed()


def _statuses() -> dict[str, str]:
    """track id -> status. What cannot be read is private."""
    global _known_statuses
    revision, known = _revision, _known_statuses        # no lock: asked for every song of a page
    if known and known[0] == revision:
        return known[1]
    try:
        with connect() as conn:
            found = {r[0]: r[1] for r in conn.execute("SELECT track_id, status FROM v1_uploads")}
    except sqlite3.Error:
        return {}
    _known_statuses = (revision, found)
    return found


def _may_see(viewer: Viewer, track_id: str, file_path: Optional[str]) -> bool:
    owner = owner_of(file_path)
    if owner is None or owner == viewer.user_id:
        return True
    status = _statuses().get(track_id)
    return status == PUBLIC or (viewer.admin and status == PENDING)


def _filter() -> Optional[Callable[[str, Optional[str]], bool]]:
    viewer = _viewer.get()
    return None if viewer is None else lambda track_id, file_path: _may_see(viewer, track_id, file_path)


nova_db.song_filter = _filter


def _closed() -> dict[str, str]:
    """track id -> owner, of every upload that is not public."""
    global _known_closed
    revision, known = _revision, _known_closed
    if known and known[0] == revision:
        return known[1]
    statuses = _statuses()
    with as_server():
        rows = nova_db.get_uploaded_tracks()
    found = {r["id"]: owner_of(r["file_path"]) for r in rows if statuses.get(r["id"]) != PUBLIC}
    _known_closed = (revision, found)
    return found


def closed_to(user_id: str) -> frozenset[str]:
    """The uploads that are not in this account's library, nor can be: those of others that are not public. To an
    administrator, also the ones waiting."""
    return frozenset(t for t, owner in _closed().items() if owner != user_id)


def unseen() -> frozenset[str]:
    """The songs whoever is looking must not find out about, for what is stored by id and not by song."""
    viewer = _viewer.get()
    if viewer is None:
        return frozenset()
    statuses = _statuses()
    return frozenset(t for t, owner in _closed().items()
                     if owner != viewer.user_id and not (viewer.admin and statuses.get(t) == PENDING))


def seen() -> Optional[frozenset[str]]:
    """The uploads that are not public and whoever is looking does see: what tells apart one view of the library from
    another. None for the server itself, which sees them all."""
    if _viewer.get() is None:
        return None
    return frozenset(_closed()) - unseen()


def is_closed(track_id: str) -> bool:
    return track_id in _closed()


T = TypeVar("T")


class PerView(Generic[T]):
    """Something worked out from the whole library, for its present version: one for each `seen()`, the latest ones."""

    def __init__(self, size: int = 12):
        self._size = size
        self._lock = threading.Lock()
        self._version: Optional[str] = None
        self._kept: OrderedDict[Optional[frozenset[str]], T] = OrderedDict()

    def get(self, build: Callable[[], T]) -> T:
        with self._lock:
            # Read before the rows: a change that lands while building rebuilds next time.
            version, view = nova_db.library_version(), seen()
            if version != self._version:
                self._kept.clear()
                self._version = version
            if view in self._kept:
                self._kept.move_to_end(view)
            else:
                self._kept[view] = build()
                if len(self._kept) > self._size:
                    self._kept.popitem(last=False)
            return self._kept[view]


# ── What is not done with a song that is not public ──────────────────────────

_T = {
    "es": {
        "not_found": "No se ha encontrado la canción.",
        "private_upload": "Esta canción es privada. Hazla pública antes de compartirla.",
        "is_upload": "Esta canción la ha subido alguien: se cambia desde «Tu música».",
        "not_pending": "Esta canción ya no está pendiente de revisar.",
        "uploads_disabled": "En este servidor no se puede subir música.",
        "unsupported_media_type": "El archivo no es una canción que se pueda leer.",
        "payload_too_large": "El archivo es demasiado grande.",
        "quota_exceeded": "No te queda espacio para esta canción.",
        "disk_full": "El servidor no tiene espacio libre ahora mismo.",
        "upload_in_progress": "Ya se está subiendo otra canción con tu cuenta. Espera a que termine.",
        "upload_interrupted": "La subida se ha cortado. Vuelve a intentarlo.",
        "server_error": "No se ha podido guardar la canción.",
    },
    "en": {
        "not_found": "Song not found.",
        "private_upload": "This song is private. Make it public before sharing it.",
        "is_upload": "Somebody uploaded this song: it is changed from “Your music”.",
        "not_pending": "This song is no longer waiting for a review.",
        "uploads_disabled": "Music can't be uploaded to this server.",
        "unsupported_media_type": "The file is not a song that can be read.",
        "payload_too_large": "The file is too large.",
        "quota_exceeded": "You have no room left for this song.",
        "disk_full": "The server has no free space right now.",
        "upload_in_progress": "Another song is being uploaded with your account. Wait until it ends.",
        "upload_interrupted": "The upload was cut off. Try again.",
        "server_error": "The song could not be saved.",
    },
}


def message(code: str, account: Optional[dict]) -> str:
    """In the language of the account: Spanish unless it says English, as in the e-mails."""
    return _T["en" if (account or {}).get("language") == "en" else "es"][code]


def http_error(status: int, code: str, account: Optional[dict]):
    from fastapi import HTTPException
    return HTTPException(status_code=status, detail={"message": message(code, account), "code": code})


def refuse_closed(track_id: str, account: dict) -> None:
    """For what would hand a song that is not public to others."""
    if is_closed(track_id):
        raise http_error(409, "private_upload", account)


# ── Links without a session ──────────────────────────────────────────────────
# A signed link to a song that is not public is for one account: it carries which, and it stops working when that
# account may no longer have the song. The rest are as they were.

def link_owner(track_id: str) -> Optional[str]:
    """The account a link made now has to be tied to, if any."""
    owner = _closed().get(track_id)
    if owner is None:
        return None
    viewer = _viewer.get()
    return viewer.user_id if viewer and viewer.user_id else owner


def open_link(user_id: Optional[str]) -> None:
    """The rest of the request looks as the account of the link, or as nobody in particular."""
    from .auth import get_account_by_id
    look_as(get_account_by_id(user_id) if user_id else None)


# ── Rows ─────────────────────────────────────────────────────────────────────

class UploadError(Exception):
    def __init__(self, status: int, code: str):
        super().__init__(code)
        self.status, self.code = status, code


def status_of(track_id: str) -> str:
    return _statuses().get(track_id, PRIVATE)


def _records(track_ids: Iterable[str]) -> dict[str, dict]:
    ids = list(track_ids)
    out: dict[str, dict] = {}
    with connect() as conn:
        for i in range(0, len(ids), 500):
            chunk = ids[i:i + 500]
            out.update((r["track_id"], dict(r)) for r in conn.execute(
                f"SELECT * FROM v1_uploads WHERE track_id IN ({','.join('?' * len(chunk))})", chunk))
    return out


def _item(row: dict, record: Optional[dict]) -> dict:
    record = record or {}
    size = record.get("bytes")
    if size is None:
        try:
            size = os.path.getsize(row["file_path"])
        except OSError:
            size = 0
    status = record.get("status", PRIVATE)
    return {"row": row, "owner": owner_of(row["file_path"]), "status": status, "bytes": size,
            "at": record.get("created_at") or row.get("added_at"),
            "rejected": status == PRIVATE and bool(record.get("reviewed_at"))}


def _items(rows: list[dict]) -> list[dict]:
    records = _records(r["id"] for r in rows)
    found = [_item(r, records.get(r["id"])) for r in rows]
    return sorted(found, key=lambda i: (i["at"] or "", i["row"]["id"]), reverse=True)


def of_account(user_id: str) -> list[dict]:
    """What an account has uploaded, the newest first: {row, owner, status, bytes, at, rejected}."""
    with as_server():
        rows = nova_db.get_uploaded_tracks(user_id)
    return _items(rows)


def used_bytes(user_id: str) -> int:
    return sum(i["bytes"] for i in of_account(user_id))


def waiting() -> list[dict]:
    """What administrators have to look at, the first to ask first."""
    with as_server():
        rows = nova_db.get_uploaded_tracks()
    return [i for i in reversed(_items(rows)) if i["status"] == PENDING]


def usage() -> dict[str, dict]:
    """account id -> {count, bytes}: all an administrator is told of what is private."""
    with as_server():
        rows = nova_db.get_uploaded_tracks()
    out: dict[str, dict] = {}
    for item in _items(rows):
        mine = out.setdefault(item["owner"], {"count": 0, "bytes": 0})
        mine["count"] += 1
        mine["bytes"] += item["bytes"]
    return out


def item(track_id: str) -> Optional[dict]:
    """One upload, if whoever is looking may know of it."""
    row = nova_db.get_track(track_id)
    if not row or owner_of(row["file_path"]) is None:
        return None
    return _items([row])[0]


def _own(account: dict, track_id: str) -> dict:
    found = item(track_id)
    if not found or found["owner"] != account["id"]:
        raise UploadError(404, "not_found")
    return found


# ── From one status to another ───────────────────────────────────────────────

def register(user_id: str, track_id: str, size: int) -> None:
    """Before the song goes into the library, so that nobody sees it for a moment."""
    with connect() as conn:
        conn.execute("INSERT OR REPLACE INTO v1_uploads(track_id, user_id, bytes, status, created_at) VALUES (?,?,?,?,?)",
                     (track_id, user_id, size, PRIVATE, _now()))
    _changed()


def stored() -> None:
    """The song is in the library now."""
    _changed()


def _set(track_id: str, status: str, was: tuple[str, ...], reviewer: Optional[str] = None) -> bool:
    """False if it was in none of those: somebody else got there first."""
    at = _now() if reviewer else None
    with connect() as conn:
        done = conn.execute(
            f"UPDATE v1_uploads SET status=?, reviewed_at=?, reviewed_by=? WHERE track_id=? AND status IN ({','.join('?' * len(was))})",
            (status, at, reviewer, track_id, *was)).rowcount > 0
    return done


def _tell_the_apps() -> None:
    """What each account sees has changed: the copies the apps keep, and what is worked out from the library."""
    _changed()
    with nova_db.connect() as lib:
        nova_db.bump_library_version(lib)


def _ensure_record(found: dict) -> None:
    """One that lost its row (an older copy of the database) gets it back, as it is taken to be."""
    row = found["row"]
    with connect() as conn:
        conn.execute("INSERT OR IGNORE INTO v1_uploads(track_id, user_id, bytes, status, created_at) VALUES (?,?,?,?,?)",
                     (row["id"], found["owner"], found["bytes"], PRIVATE, found["at"] or _now()))


def publish(account: dict, track_id: str) -> str:
    """The owner asks for everybody to have it; an administrator needs nobody's leave. Returns the status it is left in."""
    found = _own(account, track_id)
    _ensure_record(found)
    if account.get("role") == "admin":
        if _set(track_id, PUBLIC, (PRIVATE, PENDING), account["id"]):
            _open(found["row"], account["id"])
        return PUBLIC
    if _set(track_id, PENDING, (PRIVATE,)):
        _tell_the_apps()
    return item(track_id)["status"]


def _open(row: dict, by: str) -> None:
    from . import ownership
    ownership.opened(row, owner_of(row["file_path"]))
    _tell_the_apps()


def review(admin: dict, track_id: str, approve: bool) -> str:
    found = item(track_id)
    if not found or (found["status"] == PRIVATE and found["owner"] != admin["id"]):
        raise UploadError(404, "not_found")
    if not _set(track_id, PUBLIC if approve else PRIVATE, (PENDING,), admin["id"]):
        raise UploadError(409, "not_pending")
    if approve:
        _open(found["row"], admin["id"])
    else:
        _withdrawn(found)
    return PUBLIC if approve else PRIVATE


def unpublish(account: dict, track_id: str) -> str:
    """Only its owner's again, for everybody else as if it had never been."""
    found = _own(account, track_id)
    if _set(track_id, PRIVATE, (PENDING, PUBLIC)):
        _withdrawn(found)
    return PRIVATE


def take_down(track_id: str) -> bool:
    """An administrator takes it out of the library: it stays in its owner's. False if it is not an upload."""
    found = item(track_id)
    if not found:
        return False
    from .auth import get_account_by_id
    if get_account_by_id(found["owner"]) is None:       # nobody is left to have it
        _remove(found)
    elif _set(track_id, PRIVATE, (PENDING, PUBLIC)):
        _withdrawn(found)
    return True


def _withdrawn(found: dict) -> None:
    from . import ownership
    track_id, owner = found["row"]["id"], found["owner"]
    _changed()              # closed from here on; what follows is what others had of it
    with connect() as conn:
        ownership.closed(conn, track_id, owner)
        conn.execute("DELETE FROM v1_song_messages WHERE track_id=? AND to_id!=?", (track_id, owner))
        conn.execute("DELETE FROM v1_mixes WHERE user_id!=? AND instr(track_ids, ?)", (owner, f'"{track_id}"'))
        # The history of the cleanup keeps titles.
        conn.execute("DELETE FROM v1_cleanup_changes WHERE json_extract(journal, '$.track_id')=?", (track_id,))
        conn.execute("DELETE FROM v1_cleanup_proposals WHERE track_id=?", (track_id,))
    _tell_the_apps()


def edit(account: dict, track_id: str, changes: dict) -> dict:
    """`changes`: title, artist or album, only the ones that change; empty means none."""
    _own(account, track_id)
    if changes:
        nova_db.edit_track(track_id, {k: v or None for k, v in changes.items()})
    return item(track_id)


# ── Deleting ─────────────────────────────────────────────────────────────────

def delete(account: dict, track_id: str) -> None:
    _remove(_own(account, track_id))


def forget_file(dest: Path) -> None:
    """One that did not get into the library after all, with what was made next to it and written down of it."""
    from downloader import _stable_id
    from . import ownership
    for path in [dest, *_beside(dest)]:
        path.unlink(missing_ok=True)
    track_id = _stable_id(str(dest))
    with connect() as conn:
        conn.execute("DELETE FROM v1_uploads WHERE track_id=?", (track_id,))
    ownership.forget_song(track_id)


def _beside(audio: Path) -> list[Path]:
    return [p for p in audio.parent.glob("*") if p != audio and p.name.startswith(f"{audio.stem}.")]


def _files_of(row: dict) -> list[Path]:
    """Everything made from the song, apart from the song itself."""
    import cover_art
    from . import routes_download, thumbs
    out = _beside(Path(row["file_path"]))
    out += [Path(cover_art.official_cover_path(row["id"])), routes_download.exports_dir() / f"{row['id']}.mp3"]
    for cover in filter(None, {row.get("cover_path"), *(str(p) for p in out if p.suffix in (".jpg", ".png"))}):
        out += thumbs.made_from(cover)
    return out


def _remove(found: dict) -> None:
    """The file first: if it cannot be deleted nothing else has changed, and it can be tried again."""
    from . import ownership, stems
    row, track_id = found["row"], found["row"]["id"]
    others = _files_of(row)
    Path(row["file_path"]).unlink(missing_ok=True)
    for path in others:
        try:
            path.unlink(missing_ok=True)
        except OSError:
            pass
    with as_server():
        nova_db.delete_track(track_id)
        stems.delete_separation(track_id)
        with connect() as conn:
            conn.execute("DELETE FROM v1_mixes WHERE instr(track_ids, ?)", (f'"{track_id}"',))
            conn.execute("DELETE FROM v1_jobs WHERE track_ids=?", (f'["{track_id}"]',))
            conn.execute("DELETE FROM v1_cleanup_changes WHERE json_extract(journal, '$.track_id')=?", (track_id,))
            for table in _tables_about_songs(conn):
                conn.execute(f'DELETE FROM "{table}" WHERE track_id=?', (track_id,))
    ownership.restored()
    _changed()


def _tables_about_songs(conn: sqlite3.Connection) -> list[str]:
    names = [r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'v1\\_%' ESCAPE '\\'")]
    return [n for n in names if any(c[1] == "track_id" for c in conn.execute(f'PRAGMA table_info("{n}")'))]


def forget_account(user_id: str) -> list[str]:
    """What was not public goes with the account; what was stays for everybody. Returns the ids of what is gone."""
    import logging
    mine = [found for found in of_account(user_id) if found["status"] != PUBLIC]
    for found in mine:
        try:
            _remove(found)
        except OSError as error:        # closed all the same: nobody is that account any more
            logging.getLogger("nocturne").warning("an upload of a deleted account is still on disk: %s", type(error).__name__)
    _changed()
    return [found["row"]["id"] for found in mine]
