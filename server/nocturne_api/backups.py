"""
Backups of both databases (library.db and nocturne.db) under <MUSIC_DIR>/.backups/.

One backup is a folder `<kind>-<YYYYMMDD-HHMMSS>/` holding the two files and meta.json. Older
`backup_*.db` files (library only) are still listed and restored. Nothing here touches a music
file: every write and delete stays inside that folder and the two databases.
"""
from __future__ import annotations

import json
import logging
import os
import re
import shutil
import sqlite3
import tempfile
import threading
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Optional

import database as nova_db

from . import config, db as nocturne_db, ids, lifecycle, ownership, sound, uploads, youtube

logger = logging.getLogger(__name__)

PARTS = ("library", "nocturne")
_FILES = {"library": "library.db", "nocturne": "nocturne.db"}
_REQUIRED_TABLES = {
    "library": {"tracks", "playlists", "playlist_tracks"},
    "nocturne": {"v1_schema_version", "v1_accounts", "v1_token_families", "v1_refresh_tokens", "v1_jobs"},
}
# What describes this server right now and survives a restore: who is signed in (so nobody is
# thrown out) and the job list (including the restore job itself).
_SESSION_TABLES = ("v1_token_families", "v1_refresh_tokens")
_LIVE_TABLES = (*_SESSION_TABLES, "v1_jobs")

_KEEP = {"auto": 10, "before-restore": 5}   # manual ones are only deleted by hand
_AUTO_EVERY = timedelta(hours=12)
_ID_RE = re.compile(r"(manual|auto|before-restore)-(\d{8}-\d{6})(?:-(\d+))?")
_LEGACY_RE = re.compile(r"backup_\d{8}_\d{6}")

_lock = threading.Lock()      # one copy or restore touches the files at a time
_restore = threading.Lock()   # held from the request of a restore until it ends


class BackupError(Exception):
    def __init__(self, message: str, code: str = "backup_failed") -> None:
        super().__init__(message)
        self.code = code


def begin_restore() -> bool:
    return _restore.acquire(blocking=False)


def end_restore() -> None:
    _restore.release()


def restore_in_progress() -> bool:
    return _restore.locked()


def _root() -> Path:
    return Path(nova_db._BACKUPS_DIR)


def _live_paths() -> dict[str, str]:
    return {"library": nova_db.DB_PATH, "nocturne": config.DB_PATH}


def _readonly(path: Path) -> sqlite3.Connection:
    # immutable: reading a copy must not create -wal / -shm files next to it
    return sqlite3.connect(f"{path.resolve().as_uri()}?mode=ro&immutable=1", uri=True)


def _check(path: Path, required: frozenset[str] | set[str] = frozenset()) -> None:
    try:
        conn = _readonly(path)
        try:
            healthy = [r[0] for r in conn.execute("PRAGMA quick_check")] == ["ok"]
            tables = {r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")}
        finally:
            conn.close()
    except sqlite3.DatabaseError as exc:
        raise BackupError(f"{path.name} is damaged: {exc}", "damaged") from exc
    if not healthy or not required <= tables:
        raise BackupError(f"{path.name} is damaged or incomplete.", "damaged")


def _count(path: Path, table: str) -> Optional[int]:
    try:
        conn = _readonly(path)
        try:
            return conn.execute(f"SELECT COUNT(*) FROM {table}").fetchone()[0]
        finally:
            conn.close()
    except sqlite3.DatabaseError:
        return None


def _copy(source: sqlite3.Connection, dest: str | Path) -> None:
    """SQLite's backup API over `dest`; closes `source`."""
    try:
        target = sqlite3.connect(dest, timeout=30)
        try:
            source.backup(target)
        finally:
            target.close()
    finally:
        source.close()


def _folders() -> list[tuple[str, str, Path]]:
    """(kind, id, folder) of the finished backups, newest first."""
    root = _root()
    if not root.is_dir():
        return []
    found = []
    for path in root.iterdir():
        match = _ID_RE.fullmatch(path.name)
        if match and not path.is_symlink() and (path / "meta.json").is_file():
            found.append((match[2], int(match[3] or 1), match[1], path))
    return [(kind, path.name, path) for _stamp, _n, kind, path in sorted(found, reverse=True)]


def _check_space(sources: list[Path]) -> None:
    size = 0
    for source in sources:
        for path in (source, Path(f"{source}-wal")):
            if path.is_file():
                size += path.stat().st_size
    if shutil.disk_usage(_root()).free < 3 * size:
        raise BackupError("Not enough free disk space for a backup.", "no_space")


@lifecycle.hold()
def _create(kind: str, keep: Optional[str] = None) -> str:
    """Make one backup (caller holds _lock). `keep` survives the rotation."""
    root = _root()
    root.mkdir(parents=True, exist_ok=True)
    sources = {part: Path(path) for part, path in _live_paths().items() if Path(path).is_file()}
    if "library" not in sources:
        raise BackupError("There is no library database to back up.")
    _check_space(list(sources.values()))

    now = datetime.now(timezone.utc)
    base = backup_id = f"{kind}-{now:%Y%m%d-%H%M%S}"
    n = 1
    while (root / backup_id).exists():
        n += 1
        backup_id = f"{base}-{n}"

    tmp = Path(tempfile.mkdtemp(prefix=".tmp-", dir=root))  # mode 700; renamed only when complete
    try:
        sizes = {}
        for part, source in sources.items():
            dest = tmp / _FILES[part]
            os.close(os.open(dest, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600))
            _copy(sqlite3.connect(source, timeout=30), dest)
            _check(dest)
            sizes[part] = dest.stat().st_size
        meta = {
            "kind": kind,
            "createdAt": now.isoformat(),
            "version": _count(tmp / _FILES["nocturne"], "v1_schema_version") if "nocturne" in sources else None,
            "tracks": _count(tmp / _FILES["library"], "tracks"),
            "accounts": _count(tmp / _FILES["nocturne"], "v1_accounts") if "nocturne" in sources else None,
            "sizes": sizes,
        }
        with open(os.open(tmp / "meta.json", os.O_CREAT | os.O_WRONLY, 0o600), "w", encoding="utf-8") as f:
            json.dump(meta, f)
        os.rename(tmp, root / backup_id)
    except BaseException:
        shutil.rmtree(tmp, ignore_errors=True)
        raise

    if kind in _KEEP:
        for _kind, old_id, path in [f for f in _folders() if f[0] == kind][_KEEP[kind]:]:
            if old_id != keep:
                shutil.rmtree(path, ignore_errors=True)
    return backup_id


def create(kind: str = "manual") -> str:
    with _lock:
        return _create(kind)


def _auto_due() -> bool:
    for kind, backup_id, _path in _folders():
        if kind == "auto":
            made = datetime.strptime(_ID_RE.fullmatch(backup_id)[2], "%Y%m%d-%H%M%S").replace(tzinfo=timezone.utc)
            return not timedelta(0) <= datetime.now(timezone.utc) - made < _AUTO_EVERY
    return True


def auto(force: bool = False) -> Optional[str]:
    """The automatic backup before a write: only when the last one is over 12 hours old (or
    `force`). Never waits: while another copy or a restore runs, the write goes on without one."""
    if lifecycle.is_stopping() or restore_in_progress() or not _lock.acquire(blocking=False):
        return None
    try:
        return _create("auto") if force or _auto_due() else None
    finally:
        _lock.release()


def list_backups() -> list[dict]:
    out = []
    for kind, backup_id, path in _folders():
        try:
            meta = json.loads((path / "meta.json").read_text(encoding="utf-8"))
            parts = [p for p in PARTS if (path / _FILES[p]).is_file()]
            out.append({
                "id": backup_id,
                "createdAt": meta["createdAt"],
                "sizeBytes": sum((path / _FILES[p]).stat().st_size for p in parts),
                "label": "database",
                "kind": kind,
                "tracks": meta.get("tracks"),
                "accounts": meta.get("accounts"),
                "parts": parts,
            })
        except (OSError, ValueError, KeyError) as exc:
            logger.warning("unreadable backup %s: %s", backup_id, exc)
    for path in _root().glob("backup_*.db"):
        if not _LEGACY_RE.fullmatch(path.stem):
            continue
        stat = path.stat()
        out.append({
            "id": path.stem,
            "createdAt": datetime.fromtimestamp(stat.st_mtime, tz=timezone.utc).isoformat(),
            "sizeBytes": stat.st_size,
            "label": "database",
            "kind": "legacy",
            "tracks": _count(path, "tracks"),
            "accounts": None,
            "parts": ["library"],
        })
    return sorted(out, key=lambda b: b["createdAt"], reverse=True)


def _files_of(backup_id: str) -> dict[str, Path]:
    """The database files of a backup, never outside the backups folder."""
    root = _root().resolve()
    if _ID_RE.fullmatch(backup_id):
        folder = root / backup_id
        if folder.resolve().parent == root and folder.is_dir():
            files = {p: folder / _FILES[p] for p in PARTS if (folder / _FILES[p]).is_file()}
            if files:
                return files
    elif _LEGACY_RE.fullmatch(backup_id):
        path = root / f"{backup_id}.db"
        if path.resolve().parent == root and path.is_file():
            return {"library": path}
    raise BackupError("Backup not found.", "not_found")


def check_parts(backup_id: str, parts: Optional[list[str]] = None) -> dict[str, Path]:
    """The files a restore of `parts` (default: all it holds) would use."""
    files = _files_of(backup_id)
    wanted = [p for p in PARTS if p in (parts or files)]
    if any(p not in files for p in wanted):
        raise BackupError("This backup does not hold that part.", "part_missing")
    return {p: files[p] for p in wanted}


def delete(backup_id: str) -> None:
    with _lock:
        files = _files_of(backup_id)
        if not backup_id.startswith("manual-"):
            raise BackupError("Only manual backups can be deleted.", "not_manual")
        shutil.rmtree(next(iter(files.values())).parent)


def _apply(files: dict[str, Path]) -> None:
    """Copy each file over its live database (nothing is deleted: the server keeps running),
    then bring an older copy up to date."""
    for part, path in files.items():
        _copy(_readonly(path), _live_paths()[part])
    nova_db.init_db()
    nocturne_db.migrate()
    nova_db.new_library_epoch()
    uploads.restored()
    ownership.restored()
    ids.reset_cache()
    youtube.reset_cache()
    sound.forget()


def _keep_live_tables(target: str) -> None:
    """Put this server's sessions (of accounts that exist there) and jobs into `target`."""
    live = nocturne_db.connect()
    try:
        tables = {t: [dict(r) for r in live.execute(f"SELECT * FROM {t}")] for t in _LIVE_TABLES}
    finally:
        live.close()
    conn = nocturne_db.connect(target)
    try:
        with conn:
            accounts = {r[0] for r in conn.execute("SELECT id FROM v1_accounts")}
            for table, rows in tables.items():
                if table in _SESSION_TABLES:
                    rows = [r for r in rows if r["user_id"] in accounts]
                conn.execute(f"DELETE FROM {table}")
                for row in rows:
                    conn.execute(
                        f"INSERT INTO {table} ({', '.join(row)}) VALUES ({', '.join('?' * len(row))})",
                        list(row.values()),
                    )
    finally:
        conn.close()


@lifecycle.hold()
def restore(backup_id: str, parts: Optional[list[str]] = None) -> None:
    """Put a backup back. All or nothing: the current data is saved first as `before-restore`
    and put back if anything fails."""
    with _lock:
        if lifecycle.is_stopping():
            raise BackupError("The server is stopping: restore again once it is back.", "stopping")
        files = check_parts(backup_id, parts)
        for part, path in files.items():
            _check(path, _REQUIRED_TABLES[part])
        before = _create("before-restore", keep=backup_id)
        stage = Path(tempfile.mkdtemp(prefix=".tmp-", dir=_root()))
        try:
            if "nocturne" in files:
                # Prepared aside so the live database changes in one step: nobody polling or
                # refreshing a session ever sees the copy's sessions.
                staged = stage / _FILES["nocturne"]
                _copy(_readonly(files["nocturne"]), staged)
                nocturne_db.migrate(str(staged))
                _keep_live_tables(str(staged))
                files["nocturne"] = staged
            _apply(files)
        except Exception as exc:
            logger.error("restore of %s failed, going back to %s: %s", backup_id, before, exc)
            try:
                _apply(_files_of(before))
            except Exception as undo:
                raise BackupError(f"Restore failed ({exc}) and could not be undone ({undo}). "
                                  f"The previous data is in {before}.") from undo
            raise BackupError(f"Restore failed, nothing was changed: {exc}") from exc
        finally:
            shutil.rmtree(stage, ignore_errors=True)
