"""
SQLite database module for the music server library.
"""

import json
import logging
import os
import sqlite3
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Callable

from dotenv import load_dotenv

load_dotenv()

_MUSIC_DIR = os.getenv("MUSIC_DIR", "./music")
DB_PATH = str(Path(_MUSIC_DIR) / "library.db")
_COVERS_DIR = str(Path(_MUSIC_DIR) / ".covers")
_BACKUPS_DIR = str(Path(_MUSIC_DIR) / ".backups")
logger = logging.getLogger(__name__)

# Asked on every connection: None, or what says whether somebody may know of a song, by its id and the path of its
# file. nocturne_api/uploads.py puts its own here.
song_filter: Callable[[], Callable[[str, str | None], bool] | None] = lambda: None

# What stands for a table of songs when there is a filter. Reading it by its name is always safe; to write, and for what
# has to know every song, the table itself is `main.tracks`. `may_see` is only asked about the songs of an account.
_FILTERED = """
    CREATE TEMP VIEW {table} AS SELECT {columns} FROM main.{table}
    WHERE instr(COALESCE(file_path, ''), '/uploads/users/') = 0 OR may_see(id, file_path)
"""


def connect() -> sqlite3.Connection:
    """Return a new sqlite3 connection with row_factory set to Row. In it, `tracks` and `hidden_tracks` only have the
    songs whoever is asking may know of."""
    Path(DB_PATH).parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA foreign_keys=ON")
    may_see = song_filter()
    if may_see:
        conn.create_function("may_see", 2, may_see)
        conn.execute(_FILTERED.format(table="tracks", columns="rowid AS rowid, *"))
        conn.execute(_FILTERED.format(table="hidden_tracks", columns="*"))
    return conn


def _ensure_backup_storage() -> None:
    Path(_BACKUPS_DIR).mkdir(parents=True, exist_ok=True)


def _migrate_tracks_table() -> None:
    """Add missing columns to tracks table if they don't exist."""
    with connect() as conn:
        existing = {row[1] for row in conn.execute("PRAGMA table_info(tracks)").fetchall()}
        for col, col_type in [
            ("mood", "TEXT"),
            ("bpm", "REAL"),
            ("energy", "REAL"),
            ("valence", "REAL"),
            ("play_count", "INTEGER DEFAULT 0"),
            ("last_played", "TEXT"),
        ]:
            if col not in existing:
                try:
                    conn.execute(f"ALTER TABLE tracks ADD COLUMN {col} {col_type}")
                except Exception:
                    pass


def init_db() -> None:
    """Create tables if they do not already exist."""
    _migrate_tracks_table()
    with connect() as conn:
        conn.executescript(
            """
            CREATE TABLE IF NOT EXISTS tracks (
                id          TEXT PRIMARY KEY,
                title       TEXT,
                artist      TEXT,
                album       TEXT,
                duration    INTEGER,
                file_path   TEXT,
                cover_path  TEXT,
                added_at    TEXT,
                mood        TEXT,
                bpm         REAL,
                energy      REAL,
                valence     REAL,
                play_count  INTEGER DEFAULT 0,
                last_played TEXT
            );
            CREATE INDEX IF NOT EXISTS idx_tracks_artist ON tracks(artist);
            CREATE INDEX IF NOT EXISTS idx_tracks_title  ON tracks(title);
            CREATE INDEX IF NOT EXISTS idx_tracks_mood   ON tracks(mood);
            CREATE INDEX IF NOT EXISTS idx_tracks_added  ON tracks(added_at);
            CREATE INDEX IF NOT EXISTS idx_tracks_played ON tracks(last_played);

            CREATE VIRTUAL TABLE IF NOT EXISTS tracks_fts USING fts5(
                title, artist, album,
                content='tracks',
                content_rowid='rowid'
            );
            CREATE TRIGGER IF NOT EXISTS tracks_ai AFTER INSERT ON tracks BEGIN
                INSERT INTO tracks_fts(rowid, title, artist, album)
                VALUES (new.rowid, new.title, new.artist, new.album);
            END;
            CREATE TRIGGER IF NOT EXISTS tracks_ad AFTER DELETE ON tracks BEGIN
                INSERT INTO tracks_fts(tracks_fts, rowid, title, artist, album)
                VALUES ('delete', old.rowid, old.title, old.artist, old.album);
            END;
            CREATE TRIGGER IF NOT EXISTS tracks_au AFTER UPDATE ON tracks BEGIN
                INSERT INTO tracks_fts(tracks_fts, rowid, title, artist, album)
                VALUES ('delete', old.rowid, old.title, old.artist, old.album);
                INSERT INTO tracks_fts(rowid, title, artist, album)
                VALUES (new.rowid, new.title, new.artist, new.album);
            END;

            CREATE TABLE IF NOT EXISTS playlists (
                id          TEXT PRIMARY KEY,
                name        TEXT NOT NULL,
                created_at  TEXT
            );

            -- One row per playlist *entry*: the same track may appear several
            -- times (entry_id is the stable identity of each occurrence).
            -- Older databases are converted by migrate_playlist_entries().
            CREATE TABLE IF NOT EXISTS playlist_tracks (
                entry_id    TEXT PRIMARY KEY,
                playlist_id TEXT NOT NULL,
                track_id    TEXT NOT NULL,
                position    INTEGER NOT NULL DEFAULT 0,
                added_at    TEXT,
                FOREIGN KEY (playlist_id) REFERENCES playlists(id) ON DELETE CASCADE,
                FOREIGN KEY (track_id)    REFERENCES tracks(id)    ON DELETE CASCADE
            );

            -- Songs an administrator took out of the library. The file stays on disk.
            CREATE TABLE IF NOT EXISTS hidden_tracks (
                id           TEXT PRIMARY KEY,
                file_path    TEXT,
                row_json     TEXT NOT NULL,               -- the whole tracks row, to bring it back as it was
                entries_json TEXT NOT NULL DEFAULT '[]',  -- its playlist entries: [{playlist_id, entry_id, position, added_at}]
                hidden_at    TEXT NOT NULL,
                hidden_by    TEXT
            );
            CREATE INDEX IF NOT EXISTS idx_hidden_tracks_path ON hidden_tracks(file_path);
            """
        )
        _create_library_version(conn)
    migrate_playlist_entries()


# ─────────────────────────────────────────────────────────────────────────────
# Library version
# ─────────────────────────────────────────────────────────────────────────────
# One counter that moves every time the catalogue changes (songs added, removed or edited), never
# with play counts. Triggers keep it, so every writer is covered: the API, the downloader and the
# command-line tools. Caches, the search index and the apps' local copy are keyed by it.

def _create_library_version(conn: sqlite3.Connection) -> None:
    conn.executescript(
        """
        CREATE INDEX IF NOT EXISTS idx_tracks_title_nocase ON tracks(title COLLATE NOCASE);
        CREATE INDEX IF NOT EXISTS idx_tracks_album_artist ON tracks(album, artist, title);

        CREATE TABLE IF NOT EXISTS library_state (
            key   TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );
        INSERT OR IGNORE INTO library_state(key, value) VALUES ('version', '1');
        INSERT OR IGNORE INTO library_state(key, value) VALUES ('epoch', lower(hex(randomblob(4))));

        CREATE TRIGGER IF NOT EXISTS library_version_ai AFTER INSERT ON tracks BEGIN
            UPDATE library_state SET value = CAST(value AS INTEGER) + 1 WHERE key = 'version';
        END;
        CREATE TRIGGER IF NOT EXISTS library_version_ad AFTER DELETE ON tracks BEGIN
            UPDATE library_state SET value = CAST(value AS INTEGER) + 1 WHERE key = 'version';
        END;
        CREATE TRIGGER IF NOT EXISTS library_version_au
        AFTER UPDATE OF title, artist, album, duration, file_path, cover_path, added_at ON tracks BEGIN
            UPDATE library_state SET value = CAST(value AS INTEGER) + 1 WHERE key = 'version';
        END;
        """
    )


def library_version() -> str:
    """Opaque token of the catalogue's current state: "<epoch>.<counter>"."""
    with connect() as conn:
        state = {r[0]: r[1] for r in conn.execute("SELECT key, value FROM library_state")}
    return f"{state['epoch']}.{state['version']}"


def bump_library_version(conn: sqlite3.Connection) -> None:
    """For catalogue changes outside the tracks table (inside the caller's transaction)."""
    conn.execute("UPDATE library_state SET value = CAST(value AS INTEGER) + 1 WHERE key = 'version'")


def new_library_epoch() -> None:
    """After restoring a backup: the counter went back, so old tokens must not look current."""
    with connect() as conn:
        conn.execute("UPDATE library_state SET value = lower(hex(randomblob(4))) WHERE key = 'epoch'")


def get_tracks_by_ids(track_ids) -> dict[str, dict]:
    """The rows of these tracks by id (missing ids are left out)."""
    ids = list(dict.fromkeys(track_ids))
    out: dict[str, dict] = {}
    with connect() as conn:
        for i in range(0, len(ids), 500):
            chunk = ids[i:i + 500]
            marks = ",".join("?" * len(chunk))
            for row in conn.execute(f"SELECT * FROM tracks WHERE id IN ({marks})", chunk):
                out[row["id"]] = dict(row)
    return out


# ─────────────────────────────────────────────────────────────────────────────
# Playlist entries migration (PRIMARY KEY (playlist_id, track_id) -> entry_id)
# ─────────────────────────────────────────────────────────────────────────────

_PLAYLIST_ENTRIES_DDL = """
    CREATE TABLE {name} (
        entry_id    TEXT PRIMARY KEY,
        playlist_id TEXT NOT NULL,
        track_id    TEXT NOT NULL,
        position    INTEGER NOT NULL DEFAULT 0,
        added_at    TEXT,
        FOREIGN KEY (playlist_id) REFERENCES playlists(id) ON DELETE CASCADE,
        FOREIGN KEY (track_id)    REFERENCES tracks(id)    ON DELETE CASCADE
    )
"""
_PLAYLIST_ENTRIES_INDEXES = (
    "CREATE INDEX IF NOT EXISTS idx_playlist_tracks_pos   ON playlist_tracks(playlist_id, position)",
    "CREATE INDEX IF NOT EXISTS idx_playlist_tracks_track ON playlist_tracks(track_id)",
)


def new_entry_id() -> str:
    return uuid.uuid4().hex


def backup_db_named(label: str) -> str:
    """Consistent copy of library.db (SQLite backup API) as
    <MUSIC_DIR>/.backups/library-<label>-<timestamp>.db. Not rotated by _trim_backups()."""
    _ensure_backup_storage()
    ts = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
    dest = str(Path(_BACKUPS_DIR) / f"library-{label}-{ts}.db")
    src = sqlite3.connect(DB_PATH, timeout=30)
    dst = sqlite3.connect(dest)
    try:
        src.backup(dst)
    finally:
        dst.close()
        src.close()
    return dest


def _playlist_tracks_columns(conn) -> list[str]:
    return [r[1] for r in conn.execute("PRAGMA table_info(playlist_tracks)").fetchall()]


def migrate_playlist_entries() -> str | None:
    """
    Idempotent startup migration: let a track appear several times in a playlist.

    Old schema: playlist_tracks(playlist_id, track_id, position, PK(playlist_id, track_id)).
    New schema: playlist_tracks(entry_id PK, playlist_id, track_id, position, added_at).
    Existing rows are copied in their current order (position, then title, as the old
    readers sorted them) and renumbered 0..n-1 per playlist, each with a new entry_id.
    library.db is backed up first (SQLite backup API) to
    <MUSIC_DIR>/.backups/library-pre-playlist-entries-<ts>.db; the swap runs in one
    transaction and is verified (row count) before COMMIT. Returns the backup path when
    a migration ran, else None.
    """
    conn = sqlite3.connect(DB_PATH, timeout=30)
    try:
        cols = _playlist_tracks_columns(conn)
        if "entry_id" in cols or not cols:
            for ddl in _PLAYLIST_ENTRIES_INDEXES if cols else ():
                conn.execute(ddl)
            conn.commit()
            return None
    finally:
        conn.close()

    backup = backup_db_named("pre-playlist-entries")
    conn = sqlite3.connect(DB_PATH, timeout=30, isolation_level=None)
    try:
        conn.execute("PRAGMA foreign_keys=OFF")      # no-op inside a transaction: set before BEGIN
        conn.execute("BEGIN IMMEDIATE")
        try:
            if "entry_id" in _playlist_tracks_columns(conn):   # another process won the race
                conn.execute("ROLLBACK")
                return None
            conn.execute("DROP TABLE IF EXISTS playlist_tracks_entries_new")
            conn.execute(_PLAYLIST_ENTRIES_DDL.format(name="playlist_tracks_entries_new"))
            rows = conn.execute(
                """SELECT pt.playlist_id, pt.track_id
                   FROM playlist_tracks pt LEFT JOIN tracks t ON t.id = pt.track_id
                   ORDER BY pt.playlist_id, pt.position, t.title, pt.rowid"""
            ).fetchall()
            now = datetime.now(timezone.utc).isoformat()
            pos: dict[str, int] = {}
            out = []
            for pid, tid in rows:
                n = pos.get(pid, 0)
                pos[pid] = n + 1
                out.append((new_entry_id(), pid, tid, n, now))
            conn.executemany(
                "INSERT INTO playlist_tracks_entries_new(entry_id, playlist_id, track_id, position, added_at)"
                " VALUES (?,?,?,?,?)", out)
            copied = conn.execute("SELECT COUNT(*) FROM playlist_tracks_entries_new").fetchone()[0]
            if copied != len(rows):
                raise RuntimeError(f"playlist_tracks migration copied {copied} of {len(rows)} rows")
            conn.execute("DROP TABLE playlist_tracks")
            conn.execute("ALTER TABLE playlist_tracks_entries_new RENAME TO playlist_tracks")
            for ddl in _PLAYLIST_ENTRIES_INDEXES:
                conn.execute(ddl)
            conn.execute("COMMIT")
        except BaseException:
            conn.execute("ROLLBACK")
            raise
    finally:
        try:
            conn.execute("PRAGMA foreign_keys=ON")
        finally:
            conn.close()
    import logging
    logging.getLogger(__name__).info(
        "playlist_tracks migrated to entry ids (%d rows); backup: %s", len(rows), backup)
    return backup


def _row_to_dict(row) -> dict:
    if row is None:
        return None
    return dict(row)


def _backup_before_write(force: bool = False) -> str | None:
    """Automatic backup of both databases before a write, at most one every 12 hours
    (see nocturne_api/backups.py). Returns its id, or None when none was made."""
    try:
        from nocturne_api import backups
        return backups.auto(force=force)
    except (Exception, SystemExit) as exc:  # SystemExit: command-line tools without the server's secrets
        logger.warning("automatic backup not made: %s", exc)
        return None


def get_all_tracks() -> list[dict]:
    with connect() as conn:
        rows = conn.execute(
            "SELECT * FROM tracks ORDER BY artist, album, title"
        ).fetchall()
    return [_row_to_dict(r) for r in rows]


def get_track(track_id: str) -> dict | None:
    with connect() as conn:
        row = conn.execute(
            "SELECT * FROM tracks WHERE id = ?", (track_id,)
        ).fetchone()
    return _row_to_dict(row)


def search_tracks(query: str) -> list[dict]:
    pattern = f"%{query}%"
    with connect() as conn:
        rows = conn.execute(
            """
            SELECT * FROM tracks
            WHERE title  LIKE ?
               OR artist LIKE ?
               OR album  LIKE ?
            ORDER BY artist, album, title
            """,
            (pattern, pattern, pattern),
        ).fetchall()
    return [_row_to_dict(r) for r in rows]


def search_tracks_fts(query: str) -> list[dict]:
    """Full-text search using FTS5."""
    with connect() as conn:
        rows = conn.execute(
            """
            SELECT t.* FROM tracks t
            JOIN tracks_fts f ON t.rowid = f.rowid
            WHERE tracks_fts MATCH ?
            ORDER BY rank
            """,
            (query,),
        ).fetchall()
    return [_row_to_dict(r) for r in rows]


def upsert_track(track: dict) -> None:
    """Insert or replace a track record."""
    if not track.get("id"):
        track["id"] = str(uuid.uuid4())
    if not track.get("added_at"):
        track["added_at"] = datetime.now(timezone.utc).isoformat()

    _backup_before_write()

    with connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        # Adding a hidden song again (downloaded on purpose) brings it back, lists and count included.
        _unhide(conn, track["id"])
        conn.execute(
            """
            INSERT INTO main.tracks (id, title, artist, album, duration, file_path, cover_path, added_at)
            VALUES (:id, :title, :artist, :album, :duration, :file_path, :cover_path, :added_at)
            ON CONFLICT(id) DO UPDATE SET
                title      = excluded.title,
                artist     = excluded.artist,
                album      = excluded.album,
                duration   = excluded.duration,
                file_path  = excluded.file_path,
                cover_path = excluded.cover_path,
                added_at   = COALESCE(tracks.added_at, excluded.added_at)
            """,
            {
                "id":         track.get("id"),
                "title":      track.get("title"),
                "artist":     track.get("artist"),
                "album":      track.get("album"),
                "duration":   track.get("duration"),
                "file_path":  track.get("file_path"),
                "cover_path": track.get("cover_path"),
                "added_at":   track.get("added_at"),
            },
        )
        # The same file under another id replaces what was hidden.
        conn.execute(
            "DELETE FROM main.hidden_tracks WHERE file_path = ? AND file_path != ''",
            (track.get("file_path"),),
        )


def delete_track(track_id: str) -> None:
    _backup_before_write()
    with connect() as conn:
        conn.execute("DELETE FROM main.tracks WHERE id = ?", (track_id,))


def edit_track(track_id: str, changes: dict) -> None:
    """New values for `title`, `artist` or `album`."""
    _backup_before_write()
    with connect() as conn:
        for column in ("title", "artist", "album"):
            if column in changes:
                conn.execute(f"UPDATE main.tracks SET {column} = ? WHERE id = ?", (changes[column], track_id))


# ─────────────────────────────────────────────────────────────────────────────
# Hidden tracks
# ─────────────────────────────────────────────────────────────────────────────
# Likes and play history live in the other database and stay: a restored song keeps its id.

def hide_track(track_id: str, by: str | None) -> bool:
    """Take a song out of the library and its playlists, remembering both. Never touches
    the file. False if there is no such song."""
    _backup_before_write()
    with connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        return _hide(conn, track_id, by)


def _hide(conn: sqlite3.Connection, track_id: str, by: str | None) -> bool:
    """Move a song out of the library, inside the caller's transaction."""
    row = conn.execute("SELECT * FROM tracks WHERE id = ?", (track_id,)).fetchone()
    if row is None:
        return False
    entries = [dict(e) for e in conn.execute(
        "SELECT playlist_id, entry_id, position, added_at FROM playlist_tracks"
        " WHERE track_id = ? ORDER BY playlist_id, position, rowid", (track_id,))]
    conn.execute(
        "INSERT OR REPLACE INTO main.hidden_tracks(id, file_path, row_json, entries_json, hidden_at, hidden_by)"
        " VALUES (?,?,?,?,?,?)",
        (track_id, row["file_path"], json.dumps(dict(row)), json.dumps(entries),
         datetime.now(timezone.utc).isoformat(), by),
    )
    conn.execute("DELETE FROM main.tracks WHERE id = ?", (track_id,))  # cascades to its entries
    return True


def _restore_entry(conn: sqlite3.Connection, track_id: str, entry: dict) -> None:
    pid = entry["playlist_id"]
    if not conn.execute("SELECT 1 FROM playlists WHERE id = ?", (pid,)).fetchone():
        return
    end = conn.execute(
        "SELECT COALESCE(MAX(position), -1) + 1 FROM playlist_tracks WHERE playlist_id = ?", (pid,)
    ).fetchone()[0]
    position = min(entry["position"], end)
    # Make room only if the slot was taken meanwhile: hiding leaves gaps that must be refilled.
    if conn.execute("SELECT 1 FROM playlist_tracks WHERE playlist_id = ? AND position = ?",
                    (pid, position)).fetchone():
        conn.execute("UPDATE playlist_tracks SET position = position + 1"
                     " WHERE playlist_id = ? AND position >= ?", (pid, position))
    conn.execute(
        "INSERT OR IGNORE INTO playlist_tracks(entry_id, playlist_id, track_id, position, added_at)"
        " VALUES (?,?,?,?,?)",
        (entry["entry_id"], pid, track_id, position, entry["added_at"]),
    )


def _unhide(conn: sqlite3.Connection, track_id: str) -> bool:
    """Move a hidden song back into the library, inside the caller's transaction."""
    hidden = conn.execute("SELECT * FROM hidden_tracks WHERE id = ?", (track_id,)).fetchone()
    if hidden is None:
        return False
    saved = json.loads(hidden["row_json"])
    cols = [r[1] for r in conn.execute("PRAGMA main.table_info(tracks)") if r[1] in saved]
    conn.execute(
        f"INSERT INTO main.tracks ({', '.join(cols)}) VALUES ({', '.join('?' * len(cols))})",
        [saved[c] for c in cols],
    )
    for entry in json.loads(hidden["entries_json"]):
        _restore_entry(conn, track_id, entry)
    conn.execute("DELETE FROM main.hidden_tracks WHERE id = ?", (track_id,))
    return True


def unhide_track(track_id: str) -> dict | None:
    """Put a hidden song back as it was, with its playlist entries. None if it is not hidden."""
    _backup_before_write()
    with connect() as conn:
        conn.execute("BEGIN IMMEDIATE")
        if not _unhide(conn, track_id):
            return None
        return dict(conn.execute("SELECT * FROM tracks WHERE id = ?", (track_id,)).fetchone())


def _hidden_row(row: sqlite3.Row) -> dict:
    return {**json.loads(row["row_json"]), "hidden_at": row["hidden_at"]}


def get_hidden_track(track_id: str) -> dict | None:
    with connect() as conn:
        row = conn.execute("SELECT * FROM hidden_tracks WHERE id = ?", (track_id,)).fetchone()
    return _hidden_row(row) if row else None


def get_hidden_tracks(offset: int, limit: int) -> tuple[list[dict], int]:
    """One page of hidden songs (their track rows plus `hidden_at`), latest first, and the total."""
    with connect() as conn:
        total = conn.execute("SELECT COUNT(*) FROM hidden_tracks").fetchone()[0]
        rows = conn.execute(
            "SELECT * FROM hidden_tracks ORDER BY hidden_at DESC, id LIMIT ? OFFSET ?", (limit, offset)
        ).fetchall()
    return [_hidden_row(r) for r in rows], total


def get_known_tracks() -> tuple[set[str], set[str]]:
    """Ids and file paths of every song in the library or hidden from it, in one read. Every one, whoever is asking."""
    with connect() as conn:
        rows = conn.execute(
            "SELECT id, file_path FROM main.tracks UNION ALL SELECT id, file_path FROM main.hidden_tracks"
        ).fetchall()
    return {r["id"] for r in rows}, {r["file_path"] for r in rows if r["file_path"]}


def get_uploaded_tracks(user_id: str | None = None) -> list[dict]:
    """The songs in the folders of the accounts, or in the one of `user_id`."""
    with connect() as conn:
        rows = conn.execute("SELECT * FROM tracks WHERE instr(file_path, ?)",
                            (f"/uploads/users/{user_id}/" if user_id else "/uploads/users/",)).fetchall()
    return [_row_to_dict(r) for r in rows]


def get_playlists() -> list[dict]:
    with connect() as conn:
        rows = conn.execute(
            "SELECT * FROM playlists ORDER BY created_at DESC"
        ).fetchall()
    return [_row_to_dict(r) for r in rows]


def get_playlist(playlist_id: str) -> dict | None:
    with connect() as conn:
        row = conn.execute("SELECT * FROM playlists WHERE id = ?", (playlist_id,)).fetchone()
    return _row_to_dict(row)


def create_playlist(name: str) -> dict:
    _backup_before_write()
    playlist = {
        "id":         str(uuid.uuid4()),
        "name":       name,
        "created_at": datetime.now(timezone.utc).isoformat(),
    }
    with connect() as conn:
        conn.execute(
            "INSERT INTO playlists (id, name, created_at) VALUES (:id, :name, :created_at)",
            playlist,
        )
    return playlist


def delete_playlist(playlist_id: str) -> None:
    _backup_before_write()
    with connect() as conn:
        conn.execute("DELETE FROM playlists WHERE id = ?", (playlist_id,))


def clear_playlist_tracks(playlist_id: str) -> None:
    _backup_before_write()
    with connect() as conn:
        conn.execute("DELETE FROM playlist_tracks WHERE playlist_id = ?", (playlist_id,))


def get_playlist_tracks(playlist_id: str) -> list[dict]:
    """Tracks in playlist order, one item per entry (a track may repeat). Each item
    is the track row plus `entry_id` and `position` of that occurrence."""
    with connect() as conn:
        rows = conn.execute(
            """
            SELECT t.*, pt.entry_id AS entry_id, pt.position AS position
            FROM tracks t
            JOIN playlist_tracks pt ON pt.track_id = t.id
            WHERE pt.playlist_id = ?
            ORDER BY pt.position, pt.rowid
            """,
            (playlist_id,),
        ).fetchall()
    return [_row_to_dict(r) for r in rows]


def get_playlist_entries(playlist_id: str, conn=None) -> list[tuple[str, str]]:
    """[(entry_id, track_id)] in playlist order (only entries whose track exists)."""
    own = conn is None
    conn = conn or connect()
    try:
        rows = conn.execute(
            "SELECT pt.entry_id, pt.track_id FROM playlist_tracks pt JOIN tracks t ON t.id = pt.track_id"
            " WHERE pt.playlist_id = ? ORDER BY pt.position, pt.rowid",
            (playlist_id,),
        ).fetchall()
    finally:
        if own:
            conn.close()
    return [(r[0], r[1]) for r in rows]


def add_track_to_playlist(playlist_id: str, track_id: str, allow_duplicates: bool = False) -> str | None:
    """Append a track. Legacy behaviour (default): no-op if it is already in the
    playlist. Returns the new entry_id, or None when nothing was added."""
    _backup_before_write()
    with connect() as conn:
        if not allow_duplicates and conn.execute(
                "SELECT 1 FROM playlist_tracks WHERE playlist_id = ? AND track_id = ? LIMIT 1",
                (playlist_id, track_id)).fetchone():
            return None
        max_pos = conn.execute(
            "SELECT COALESCE(MAX(position), -1) FROM playlist_tracks WHERE playlist_id = ?",
            (playlist_id,),
        ).fetchone()[0]
        entry_id = new_entry_id()
        conn.execute(
            """
            INSERT INTO playlist_tracks (entry_id, playlist_id, track_id, position, added_at)
            VALUES (?, ?, ?, ?, ?)
            """,
            (entry_id, playlist_id, track_id, max_pos + 1, datetime.now(timezone.utc).isoformat()),
        )
    return entry_id


def remove_track_from_playlist(playlist_id: str, track_id: str) -> None:
    """Remove every occurrence of the track from the playlist."""
    _backup_before_write()
    with connect() as conn:
        conn.execute(
            "DELETE FROM playlist_tracks WHERE playlist_id = ? AND track_id = ?",
            (playlist_id, track_id),
        )


def remove_playlist_entry(playlist_id: str, entry_id: str) -> bool:
    """Remove one occurrence. Returns False if the entry is not in the playlist."""
    with connect() as conn:
        if not any(e == entry_id for e, _ in get_playlist_entries(playlist_id, conn)):
            return False
    _backup_before_write()
    with connect() as conn:
        cur = conn.execute("DELETE FROM playlist_tracks WHERE playlist_id = ? AND entry_id = ?",
                           (playlist_id, entry_id))
        return cur.rowcount > 0


def playlist_places(conn: sqlite3.Connection, playlist_id: str) -> dict[int, str]:
    """{place in the playlist: entry id} of the songs whoever is asking does not know of."""
    known = {e for e, _ in get_playlist_entries(playlist_id, conn)}
    every = conn.execute("SELECT pt.entry_id FROM playlist_tracks pt JOIN main.tracks t ON t.id = pt.track_id"
                         " WHERE pt.playlist_id = ? ORDER BY pt.position, pt.rowid", (playlist_id,)).fetchall()
    return {i: r[0] for i, r in enumerate(every) if r[0] not in known}


def set_playlist_order(conn: sqlite3.Connection, playlist_id: str, entry_ids: list[str], unknown: dict[int, str]) -> None:
    """These entries, in this order, and those of `playlist_places` where they were."""
    order = list(entry_ids)
    for place in sorted(unknown):
        order.insert(place, unknown[place])
    conn.executemany("UPDATE playlist_tracks SET position = ? WHERE playlist_id = ? AND entry_id = ?",
                     [(i, playlist_id, e) for i, e in enumerate(order)])


def reorder_playlist_entries(playlist_id: str, entry_ids: list) -> None:
    """Set the order by entry ids. Entries not listed keep their relative order after them."""
    _backup_before_write()
    with connect() as conn:
        current = [e for e, _ in get_playlist_entries(playlist_id, conn)]
        known = set(current)
        listed = [e for e in dict.fromkeys(entry_ids) if e in known]
        used = set(listed)
        rest = [e for e in current if e not in used]
        set_playlist_order(conn, playlist_id, listed + rest, playlist_places(conn, playlist_id))


def reorder_playlist_tracks(playlist_id: str, track_ids: list) -> None:
    """Reorder tracks in a playlist by providing the ordered list of track IDs.
    With repeated tracks, the n-th occurrence of an id in `track_ids` takes the
    n-th entry of that track (in current order); unlisted entries go last."""
    _backup_before_write()
    with connect() as conn:
        current = get_playlist_entries(playlist_id, conn)
        pool: dict[str, list[str]] = {}
        for e, t in current:
            pool.setdefault(t, []).append(e)
        listed: list[str] = []
        for t in track_ids:
            if pool.get(t):
                listed.append(pool[t].pop(0))
        used = set(listed)
        rest = [e for e, _ in current if e not in used]
        set_playlist_order(conn, playlist_id, listed + rest, playlist_places(conn, playlist_id))


def update_track_play_count(track_id: str) -> None:
    """Increment the play count and update last_played timestamp for a track.
    No backup here: listening is not worth one."""
    from datetime import datetime, timezone
    now = datetime.now(timezone.utc).isoformat()
    with connect() as conn:
        conn.execute(
            "UPDATE main.tracks SET play_count = play_count + 1, last_played = ? WHERE id = ?",
            (now, track_id),
        )


def get_new_tracks(days: int = 7, limit: int = 100) -> list[dict]:
    """Get tracks added within the last N days."""
    from datetime import datetime, timezone, timedelta
    cutoff = datetime.now(timezone.utc) - timedelta(days=days)
    cutoff_str = cutoff.isoformat()
    with connect() as conn:
        rows = conn.execute(
            "SELECT * FROM tracks WHERE added_at >= ? ORDER BY added_at DESC LIMIT ?",
            (cutoff_str, limit),
        ).fetchall()
    return [_row_to_dict(r) for r in rows]


