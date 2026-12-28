"""
Nocturne-specific SQLite database — additive tables only.
Never modifies NOVA's existing tables.
"""
from __future__ import annotations

import sqlite3
from pathlib import Path
from threading import Lock

from . import config

_lock = Lock()


def connect(path: str | None = None) -> sqlite3.Connection:
    path = path or config.DB_PATH
    Path(path).parent.mkdir(parents=True, exist_ok=True)
    conn = sqlite3.connect(path, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA foreign_keys=ON")
    return conn


# ---------------------------------------------------------------------------
# Additive migrations
# ---------------------------------------------------------------------------

_MIGRATIONS: list[tuple[int, str]] = [
    (1, """
        CREATE TABLE IF NOT EXISTS v1_schema_version (
            version INTEGER PRIMARY KEY,
            applied_at TEXT NOT NULL DEFAULT (datetime('now'))
        );

        CREATE TABLE IF NOT EXISTS v1_accounts (
            id                  TEXT PRIMARY KEY,
            username            TEXT UNIQUE COLLATE NOCASE,
            display_name        TEXT,
            password_hash       TEXT,
            role                TEXT NOT NULL DEFAULT 'user'
                                    CHECK(role IN ('admin','user')),
            disabled            INTEGER NOT NULL DEFAULT 0,
            created_at          TEXT,
            last_login_at       TEXT,
            password_changed_at TEXT,
            nova_user_id        TEXT
        );

        CREATE TABLE IF NOT EXISTS v1_token_families (
            id              TEXT PRIMARY KEY,
            user_id         TEXT NOT NULL,
            created_at      TEXT NOT NULL,
            revoked_at      TEXT,
            revoked_reason  TEXT
        );

        CREATE TABLE IF NOT EXISTS v1_refresh_tokens (
            id          TEXT PRIMARY KEY,
            family_id   TEXT NOT NULL,
            user_id     TEXT NOT NULL,
            token_hash  TEXT UNIQUE NOT NULL,
            created_at  TEXT NOT NULL,
            expires_at  TEXT NOT NULL,
            used_at     TEXT,
            revoked_at  TEXT
        );

        CREATE TABLE IF NOT EXISTS v1_login_attempts (
            id          INTEGER PRIMARY KEY AUTOINCREMENT,
            username    TEXT NOT NULL COLLATE NOCASE,
            ip          TEXT NOT NULL,
            at          TEXT NOT NULL,
            success     INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_login_attempts_ip_at
            ON v1_login_attempts(ip, at);
        CREATE INDEX IF NOT EXISTS idx_login_attempts_user_ip_at
            ON v1_login_attempts(username, ip, at);

        CREATE TABLE IF NOT EXISTS v1_likes (
            user_id     TEXT NOT NULL,
            track_id    TEXT NOT NULL,
            liked_at    TEXT NOT NULL,
            PRIMARY KEY (user_id, track_id)
        );
        CREATE INDEX IF NOT EXISTS idx_v1_likes_user ON v1_likes(user_id, liked_at);

        CREATE TABLE IF NOT EXISTS v1_plays (
            id          INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id     TEXT NOT NULL,
            track_id    TEXT NOT NULL,
            played_at   TEXT NOT NULL,
            seconds     REAL NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_v1_plays_user_track
            ON v1_plays(user_id, track_id, played_at);

        CREATE TABLE IF NOT EXISTS v1_entities (
            id          TEXT PRIMARY KEY,
            kind        TEXT NOT NULL,
            name        TEXT NOT NULL,
            artist_key  TEXT
        );

        CREATE TABLE IF NOT EXISTS v1_track_artists (
            track_id    TEXT NOT NULL,
            artist_id   TEXT NOT NULL,
            PRIMARY KEY (track_id, artist_id)
        );
        CREATE INDEX IF NOT EXISTS idx_v1_ta_artist ON v1_track_artists(artist_id);

        CREATE TABLE IF NOT EXISTS v1_artist_exceptions (
            name TEXT PRIMARY KEY
        );

        CREATE TABLE IF NOT EXISTS v1_lyrics (
            track_id    TEXT PRIMARY KEY,
            format      TEXT NOT NULL CHECK(format IN ('ttml','lrc')),
            content     TEXT NOT NULL,
            updated_at  TEXT NOT NULL,
            updated_by  TEXT
        );

        CREATE TABLE IF NOT EXISTS v1_jobs (
            id          TEXT PRIMARY KEY,
            kind        TEXT NOT NULL,
            source      TEXT,
            title       TEXT NOT NULL DEFAULT '',
            nova_job_id TEXT,
            status      TEXT NOT NULL DEFAULT 'queued',
            progress    REAL,
            message     TEXT,
            error       TEXT,
            track_ids   TEXT NOT NULL DEFAULT '[]',
            created_at  TEXT NOT NULL,
            finished_at TEXT,
            created_by  TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_v1_jobs_created ON v1_jobs(created_at DESC);

        CREATE TABLE IF NOT EXISTS v1_source_cache (
            id          TEXT PRIMARY KEY,
            payload     TEXT NOT NULL,
            expires_at  TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS v1_audit (
            id          INTEGER PRIMARY KEY AUTOINCREMENT,
            at          TEXT NOT NULL,
            actor_id    TEXT,
            action      TEXT NOT NULL,
            target      TEXT,
            ip          TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_v1_audit_at ON v1_audit(at DESC);
    """),
    (2, """
        -- Migration guard: add last_login_at if missing (upgrade from is_admin schema)
        SELECT 1;
    """),
    (3, """
        -- Nocturne Connect: remote playback control between a user's devices.
        CREATE TABLE IF NOT EXISTS v1_connect_sessions (
            id           TEXT PRIMARY KEY,
            user_id      TEXT NOT NULL,
            name         TEXT NOT NULL,
            platform     TEXT NOT NULL DEFAULT 'web',
            controllable INTEGER NOT NULL DEFAULT 1,
            state        TEXT NOT NULL DEFAULT '{}',
            last_seen    TEXT NOT NULL,
            created_at   TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_v1_connect_user ON v1_connect_sessions(user_id);
    """),
    (4, """
        -- Automatic lyrics from LRCLIB (nocturne_api/lyrics_auto.py). The admin-curated
        -- v1_lyrics table and .lrc files next to the audio keep priority.
        -- 'not_found' rows are negative-cache entries refetched after 7 days.
        CREATE TABLE IF NOT EXISTS v1_lyrics_auto (
            track_id       TEXT PRIMARY KEY,
            status         TEXT NOT NULL
                               CHECK(status IN ('found','instrumental','not_found')),
            synced         TEXT,
            plain          TEXT,
            source         TEXT,
            matched_title  TEXT,
            matched_artist TEXT,
            lrclib_id      INTEGER,
            confidence     REAL,
            fetched_at     TEXT NOT NULL
        );
    """),
    (5, """
        -- User playlists: owner/description for NOVA's playlists table (library.db).
        -- No row (or owner_id NULL) = shared/legacy playlist: visible to everyone,
        -- editable by admins only. See nocturne_api/routes_playlists.py.
        CREATE TABLE IF NOT EXISTS v1_playlist_meta (
            playlist_id  TEXT PRIMARY KEY,
            owner_id     TEXT,
            description  TEXT,
            created_at   TEXT NOT NULL,
            updated_at   TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_v1_playlist_meta_owner ON v1_playlist_meta(owner_id);

        -- Spotify account connection per user (OAuth Authorization Code).
        -- access_token / refresh_token are encrypted at rest (nocturne_api/spotify.py).
        CREATE TABLE IF NOT EXISTS v1_spotify_tokens (
            user_id            TEXT PRIMARY KEY,
            access_token       TEXT,
            refresh_token      TEXT NOT NULL,
            expires_at         TEXT NOT NULL,
            refresh_expires_at TEXT,
            scope              TEXT,
            account_id         TEXT,
            account_name       TEXT,
            created_at         TEXT NOT NULL,
            updated_at         TEXT NOT NULL
        );

        -- Spotify playlist imports (background job, nocturne_api/spotify_import.py).
        CREATE TABLE IF NOT EXISTS v1_spotify_imports (
            id                   TEXT PRIMARY KEY,
            user_id              TEXT NOT NULL,
            status               TEXT NOT NULL DEFAULT 'queued'
                                     CHECK(status IN ('queued','reading','matching',
                                                      'downloading','done','failed','cancelled')),
            spotify_playlist_id  TEXT NOT NULL,
            spotify_name         TEXT,
            spotify_image        TEXT,
            playlist_id          TEXT,
            download             INTEGER NOT NULL DEFAULT 1,
            total                INTEGER NOT NULL DEFAULT 0,
            matched              INTEGER NOT NULL DEFAULT 0,
            downloaded           INTEGER NOT NULL DEFAULT 0,
            failed               INTEGER NOT NULL DEFAULT 0,
            failures             TEXT NOT NULL DEFAULT '[]',
            error                TEXT,
            created_at           TEXT NOT NULL,
            started_at           TEXT,
            finished_at          TEXT,
            updated_at           TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_v1_spotify_imports_user
            ON v1_spotify_imports(user_id, created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_v1_spotify_imports_status
            ON v1_spotify_imports(status);

        -- Spotify track id -> library track id, learnt by imports (match or download).
        -- Lets later imports/re-syncs reuse the exact track without fuzzy matching.
        CREATE TABLE IF NOT EXISTS v1_spotify_track_map (
            spotify_track_id TEXT PRIMARY KEY,
            track_id         TEXT NOT NULL,
            source           TEXT NOT NULL,
            created_at       TEXT NOT NULL
        );
    """),
    (6, """
        -- Clean Spotify metadata of every imported track (cached at import time
        -- and by the spotify_* CLIs): used to fix library titles, covers and lyrics.
        CREATE TABLE IF NOT EXISTS v1_spotify_track_meta (
            spotify_track_id TEXT PRIMARY KEY,
            name             TEXT NOT NULL,
            artists          TEXT NOT NULL DEFAULT '[]',   -- JSON list of names
            album            TEXT,
            duration_ms      INTEGER,
            image_url        TEXT,                          -- largest album image
            isrc             TEXT,
            updated_at       TEXT NOT NULL
        );

        -- Original library metadata of tracks renamed from Spotify (first change
        -- wins, so the oldest values are always kept). Undo source.
        CREATE TABLE IF NOT EXISTS v1_spotify_meta_undo (
            track_id    TEXT PRIMARY KEY,
            old_title   TEXT,
            old_artist  TEXT,
            old_album   TEXT,
            new_title   TEXT,
            new_artist  TEXT,
            new_album   TEXT,
            spotify_track_id TEXT,
            changed_at  TEXT NOT NULL
        );
    """),
    (7, """
        -- Lyrics review (nocturne_api/lrc_review.py): tracks whose .lrc file is worse
        -- than the LRCLIB lyrics are served from v1_lyrics_auto instead. .lrc files
        -- themselves are never modified.
        CREATE TABLE IF NOT EXISTS v1_lyrics_prefs (
            track_id    TEXT PRIMARY KEY,
            prefer_auto INTEGER NOT NULL DEFAULT 0,
            reason      TEXT,
            decided_at  TEXT NOT NULL
        );

        -- Per-track lyrics timing offset (ms), shared by all users.
        CREATE TABLE IF NOT EXISTS v1_lyrics_offset (
            track_id   TEXT PRIMARY KEY,
            offset_ms  INTEGER NOT NULL DEFAULT 0,
            updated_at TEXT NOT NULL,
            updated_by TEXT
        );
    """),
    (8, """
        -- Admin lyrics may also be plain text: widen the format CHECK (table rebuild).
        CREATE TABLE v1_lyrics_new (
            track_id    TEXT PRIMARY KEY,
            format      TEXT NOT NULL CHECK(format IN ('ttml','lrc','plain')),
            content     TEXT NOT NULL,
            updated_at  TEXT NOT NULL,
            updated_by  TEXT
        );
        INSERT INTO v1_lyrics_new SELECT track_id, format, content, updated_at, updated_by FROM v1_lyrics;
        DROP TABLE v1_lyrics;
        ALTER TABLE v1_lyrics_new RENAME TO v1_lyrics;
    """),
    (9, """
        -- Artist photos (Deezer) cache; found=0 rows are negative-cache entries.
        CREATE TABLE IF NOT EXISTS v1_artist_images (
            artist_id  TEXT PRIMARY KEY,
            name       TEXT NOT NULL,
            url        TEXT,
            found      INTEGER NOT NULL DEFAULT 0,
            fetched_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_v1_plays_user_time
            ON v1_plays(user_id, played_at);
    """),
    # 10: client-generated play id so a queued report that is re-sent is deduped
    (10, """
        ALTER TABLE v1_plays ADD COLUMN play_id TEXT;
        CREATE UNIQUE INDEX IF NOT EXISTS idx_v1_plays_play_id
            ON v1_plays(user_id, play_id) WHERE play_id IS NOT NULL;
    """),
    # 11: ListenBrainz scrobbling (nocturne_api/listenbrainz.py). The user token is
    # encrypted at rest with the same helper as the Spotify tokens; the queue holds
    # listens waiting to be submitted (retry with backoff survives restarts).
    (11, """
        CREATE TABLE IF NOT EXISTS v1_listenbrainz (
            user_id     TEXT PRIMARY KEY,
            token       TEXT NOT NULL,
            lb_user     TEXT,
            enabled     INTEGER NOT NULL DEFAULT 1,
            now_playing INTEGER NOT NULL DEFAULT 0,
            last_ok_at  TEXT,
            last_error  TEXT,
            created_at  TEXT NOT NULL,
            updated_at  TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS v1_listenbrainz_queue (
            id              INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id         TEXT NOT NULL,
            play_id         TEXT,
            listened_at     INTEGER NOT NULL,
            payload         TEXT NOT NULL,
            attempts        INTEGER NOT NULL DEFAULT 0,
            next_attempt_at TEXT NOT NULL,
            last_error      TEXT,
            created_at      TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_v1_lbq_due ON v1_listenbrainz_queue(next_attempt_at);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_v1_lbq_play
            ON v1_listenbrainz_queue(user_id, play_id) WHERE play_id IS NOT NULL;
    """),
    # 12: cached daily mixes ("Hecho para ti", nocturne_api/mixes.py)
    (12, """
        CREATE TABLE IF NOT EXISTS v1_mixes (
            user_id      TEXT NOT NULL,
            mix_id       TEXT NOT NULL,
            position     INTEGER NOT NULL DEFAULT 0,
            title        TEXT NOT NULL,
            subtitle     TEXT NOT NULL DEFAULT '',
            track_ids    TEXT NOT NULL DEFAULT '[]',
            cover        TEXT,
            generated_at TEXT NOT NULL,
            PRIMARY KEY (user_id, mix_id)
        );
    """),
    # 13: per-user equalizer (nocturne_api/eq.py): active state + custom presets
    (13, """
        CREATE TABLE IF NOT EXISTS v1_eq_state (
            user_id    TEXT PRIMARY KEY,
            enabled    INTEGER NOT NULL DEFAULT 1,
            preamp     REAL NOT NULL DEFAULT 0,
            gains      TEXT NOT NULL DEFAULT '[0,0,0,0,0,0,0,0,0,0]',
            preset_id  TEXT,
            updated_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS v1_eq_presets (
            id         TEXT PRIMARY KEY,
            user_id    TEXT NOT NULL,
            name       TEXT NOT NULL,
            preamp     REAL NOT NULL DEFAULT 0,
            gains      TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_v1_eq_presets_user ON v1_eq_presets(user_id, created_at);
    """),
    # 14: crash / diagnostic reports sent by the apps (nocturne_api/diagnostics.py)
    (14, """
        CREATE TABLE IF NOT EXISTS v1_diagnostics (
            id          TEXT PRIMARY KEY,
            user_id     TEXT NOT NULL,
            created_at  TEXT NOT NULL,
            source      TEXT NOT NULL,
            kind        TEXT NOT NULL,
            app_version TEXT NOT NULL DEFAULT '',
            os          TEXT NOT NULL DEFAULT '',
            device      TEXT NOT NULL DEFAULT '',
            occurred_at TEXT,
            body        TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_v1_diagnostics_created ON v1_diagnostics(created_at);
    """),
    # 15: cached universal share links (nocturne_api/share_link.py)
    (15, """
        CREATE TABLE IF NOT EXISTS v1_share_links (
            track_id   TEXT PRIMARY KEY,
            spotify_id TEXT,
            payload    TEXT,
            odesli_ok  INTEGER NOT NULL DEFAULT 0,
            checked_at REAL NOT NULL,
            updated_at TEXT NOT NULL
        );
    """),
    # 16: single-use password-reset tokens (only the SHA-256 of the token is stored)
    (16, """
        CREATE TABLE IF NOT EXISTS v1_password_resets (
            id          TEXT PRIMARY KEY,
            user_id     TEXT NOT NULL,
            token_hash  TEXT NOT NULL UNIQUE,
            created_at  TEXT NOT NULL,
            expires_at  TEXT NOT NULL,
            used_at     TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_v1_password_resets_user ON v1_password_resets(user_id);
    """),
    # 17: lyrics editor for every user (nocturne_api/routes_lyrics.py): where the text
    # came from, and the last 10 previous versions per track so an admin can revert.
    (17, """
        ALTER TABLE v1_lyrics ADD COLUMN source TEXT;
        CREATE TABLE IF NOT EXISTS v1_lyrics_history (
            id          INTEGER PRIMARY KEY AUTOINCREMENT,
            track_id    TEXT NOT NULL,
            format      TEXT NOT NULL,
            content     TEXT NOT NULL,
            source      TEXT,
            updated_by  TEXT,
            updated_at  TEXT,
            archived_at TEXT NOT NULL,
            archived_by TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_v1_lyrics_history_track ON v1_lyrics_history(track_id, id);

        -- Classification of the .lrc next to each audio file (nocturne_api/lyrics_status.py),
        -- refreshed only when the file's mtime / size change: the admin coverage never re-reads files.
        CREATE TABLE IF NOT EXISTS v1_lrc_cache (
            track_id  TEXT PRIMARY KEY,
            path      TEXT,
            mtime     REAL,
            size      INTEGER,
            kind      TEXT NOT NULL,          -- user | nova | fake | none
            has_plain INTEGER NOT NULL DEFAULT 0
        );
    """),
    # 18: lyrics batch 2 - retry_later status (retry_at / attempts), reports of wrong lyrics
    # (+ e-mail debounce queue), clean lookup metadata, FTS5 lyric-phrase index,
    # translations cache, retry-scheduler runs and the LRCLIB publish log.
    (18, """
        -- v1_lyrics_auto is rebuilt: the status CHECK gains 'retry_later' (a source was
        -- rate limited; retry_at = cool-down end) and rows get an attempts counter.
        DROP TABLE IF EXISTS v1_lyrics_auto_new;
        CREATE TABLE v1_lyrics_auto_new (
            track_id       TEXT PRIMARY KEY,
            status         TEXT NOT NULL
                               CHECK(status IN ('found','instrumental','not_found','retry_later')),
            synced         TEXT,
            plain          TEXT,
            source         TEXT,
            matched_title  TEXT,
            matched_artist TEXT,
            lrclib_id      INTEGER,
            confidence     REAL,
            fetched_at     TEXT NOT NULL,
            retry_at       TEXT,
            attempts       INTEGER NOT NULL DEFAULT 0
        );
        INSERT INTO v1_lyrics_auto_new
            (track_id,status,synced,plain,source,matched_title,matched_artist,lrclib_id,confidence,fetched_at)
            SELECT track_id,status,synced,plain,source,matched_title,matched_artist,lrclib_id,confidence,fetched_at
            FROM v1_lyrics_auto;
        UPDATE v1_lyrics_auto_new SET attempts = 1 WHERE status = 'not_found';
        DROP TABLE v1_lyrics_auto;
        ALTER TABLE v1_lyrics_auto_new RENAME TO v1_lyrics_auto;

        CREATE TABLE IF NOT EXISTS v1_lyrics_reports (
            id              TEXT PRIMARY KEY,
            track_id        TEXT NOT NULL,
            user_id         TEXT NOT NULL,
            reason          TEXT NOT NULL,
            comment         TEXT,
            created_at      TEXT NOT NULL,
            status          TEXT NOT NULL DEFAULT 'open',
            resolved_by     TEXT,
            resolved_at     TEXT,
            resolution_note TEXT,
            lyrics_snapshot TEXT
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_v1_lyrics_reports_open
            ON v1_lyrics_reports(user_id, track_id) WHERE status = 'open';
        CREATE INDEX IF NOT EXISTS idx_v1_lyrics_reports_status ON v1_lyrics_reports(status, created_at);
        CREATE TABLE IF NOT EXISTS v1_lyrics_report_queue (
            report_id TEXT PRIMARY KEY,
            queued_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS v1_lyrics_report_mail (
            id           INTEGER PRIMARY KEY CHECK (id = 1),
            last_sent_at TEXT
        );

        CREATE TABLE IF NOT EXISTS v1_lyrics_lookup_meta (
            track_id     TEXT PRIMARY KEY,
            clean_title  TEXT,
            clean_artist TEXT,
            clean_album  TEXT,
            duration_ms  INTEGER,
            spotify_id   TEXT,
            confidence   REAL,
            checked_at   TEXT NOT NULL
        );

        CREATE VIRTUAL TABLE IF NOT EXISTS v1_lyrics_fts USING fts5(
            track_id UNINDEXED, text, tokenize = 'unicode61 remove_diacritics 2'
        );
        CREATE TABLE IF NOT EXISTS v1_lyrics_fts_meta (
            track_id   TEXT PRIMARY KEY,
            sig        TEXT,
            indexed_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS v1_lyrics_translations (
            track_id   TEXT NOT NULL,
            lang       TEXT NOT NULL,
            source     TEXT NOT NULL,
            lines      TEXT NOT NULL,
            text_hash  TEXT NOT NULL,
            created_at TEXT NOT NULL,
            PRIMARY KEY (track_id, lang)
        );

        CREATE TABLE IF NOT EXISTS v1_lyrics_retry_runs (
            id          INTEGER PRIMARY KEY AUTOINCREMENT,
            started_at  TEXT NOT NULL,
            finished_at TEXT,
            checked     INTEGER NOT NULL DEFAULT 0,
            found       INTEGER NOT NULL DEFAULT 0,
            errors      INTEGER NOT NULL DEFAULT 0,
            trigger     TEXT
        );

        CREATE TABLE IF NOT EXISTS v1_lyrics_published (
            track_id     TEXT NOT NULL,
            user_id      TEXT NOT NULL,
            content_hash TEXT NOT NULL,
            published_at TEXT NOT NULL,
            PRIMARY KEY (track_id, content_hash)
        );
    """),
    # 19: stem separation - ready separations (LRU eviction), per-user usage (daily rate
    # limit) and per-track DJ metadata (BPM / musical key). The jobs themselves live in v1_jobs.
    (19, """
        CREATE TABLE IF NOT EXISTS v1_stems (
            track_id     TEXT NOT NULL,
            model        TEXT NOT NULL,
            size_bytes   INTEGER NOT NULL DEFAULT 0,
            duration     REAL,
            device       TEXT,
            gain         REAL NOT NULL DEFAULT 1.0,
            created_at   TEXT NOT NULL,
            created_by   TEXT,
            last_used_at TEXT NOT NULL,
            PRIMARY KEY (track_id, model)
        );
        CREATE INDEX IF NOT EXISTS idx_v1_stems_used ON v1_stems(last_used_at);

        CREATE TABLE IF NOT EXISTS v1_stems_usage (
            id         INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id    TEXT NOT NULL,
            track_id   TEXT NOT NULL,
            created_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_v1_stems_usage_user ON v1_stems_usage(user_id, created_at);

        CREATE TABLE IF NOT EXISTS v1_track_dj (
            track_id    TEXT PRIMARY KEY,
            bpm         REAL,
            key         TEXT,
            camelot     TEXT,
            confidence  REAL,
            analyzed_at TEXT NOT NULL
        );
    """),
    (20, """
        -- Server settings (key/value; first user: youtubeStreaming).
        CREATE TABLE IF NOT EXISTS v1_settings (
            key        TEXT PRIMARY KEY,
            value      TEXT NOT NULL,
            updated_at TEXT NOT NULL DEFAULT (datetime('now')),
            updated_by TEXT
        );

        -- YouTube streaming: video id -> library track id (filled when a stream is saved).
        CREATE TABLE IF NOT EXISTS v1_yt_map (
            video_id   TEXT PRIMARY KEY,
            track_id   TEXT NOT NULL,
            created_at TEXT NOT NULL
        );

        -- YouTube streaming usage per user (rate limits: searches / plays).
        CREATE TABLE IF NOT EXISTS v1_yt_usage (
            id      INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id TEXT NOT NULL,
            kind    TEXT NOT NULL,
            at      INTEGER NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_v1_yt_usage ON v1_yt_usage(user_id, kind, at);
    """),
    # 21: public playlists (nocturne_api/shared_playlists.py); no row = private
    (21, """
        CREATE TABLE IF NOT EXISTS v1_playlist_shares (
            playlist_id TEXT PRIMARY KEY,
            token       TEXT NOT NULL UNIQUE,
            created_by  TEXT,
            created_at  TEXT NOT NULL
        );
    """),
    # 22: music video of a library track (nocturne_api/clips.py); video_id NULL = looked for, none found
    (22, """
        CREATE TABLE IF NOT EXISTS v1_track_clips (
            track_id   TEXT PRIMARY KEY,
            video_id   TEXT,
            sync       TEXT NOT NULL DEFAULT '[]',
            coverage   REAL,
            checked_at INTEGER NOT NULL
        );
    """),
    (23, """
        ALTER TABLE v1_refresh_tokens ADD COLUMN parent_id TEXT;     -- token it was issued for
        ALTER TABLE v1_refresh_tokens ADD COLUMN confirmed_at TEXT;  -- first proof that the client received it
        CREATE INDEX IF NOT EXISTS idx_v1_rt_parent ON v1_refresh_tokens(parent_id);
    """),
    # 25: the catalogue (nocturne_api/catalog_sync.py): what Deezer knows about the library
    (25, """
        CREATE TABLE IF NOT EXISTS v1_album_facts (
            id INTEGER PRIMARY KEY,            -- Deezer album id
            title TEXT NOT NULL,
            artist TEXT NOT NULL,
            type TEXT,                         -- album | ep | single | compilation
            released TEXT,                     -- YYYY-MM-DD
            total_tracks INTEGER,
            genres TEXT NOT NULL DEFAULT '[]', -- names in English, as Deezer gives them
            tracks TEXT NOT NULL DEFAULT '[]', -- [[isrc, disc, position, title, explicit], ...]
            checked_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS v1_track_facts (
            track_id TEXT PRIMARY KEY,
            basis TEXT NOT NULL,               -- what was looked up; a change (title fixed) looks it up again
            status TEXT NOT NULL,              -- found | no_album | none
            album_id INTEGER,                  -- v1_album_facts.id, only when it is the album our library names
            disc INTEGER,
            position INTEGER,
            explicit INTEGER,
            released TEXT,                     -- of its album, or of the recording when the album is unknown
            genres TEXT NOT NULL DEFAULT '[]',
            checked_at TEXT NOT NULL
        );
    """),
    # 26: library cleanup (nocturne_api/cleanup.py): proposals to review and the undo history
    (26, """
        CREATE TABLE IF NOT EXISTS v1_cleanup_proposals (
            id         TEXT PRIMARY KEY,
            kind       TEXT NOT NULL,          -- data | duplicate | cover
            track_id   TEXT NOT NULL,          -- the song, or the one to keep
            confidence REAL NOT NULL,
            basis      TEXT NOT NULL,          -- hash of the rows it was made from
            payload    TEXT NOT NULL,          -- JSON
            status     TEXT NOT NULL,          -- open | ignored
            created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS v1_cleanup_changes (
            id         TEXT PRIMARY KEY,
            batch_id   TEXT NOT NULL,
            kind       TEXT NOT NULL,
            summary    TEXT NOT NULL,          -- JSON shown in the history
            journal    TEXT NOT NULL,          -- JSON: everything needed to undo it
            state      TEXT NOT NULL,          -- applying | applied | undone
            created_by TEXT,
            created_at TEXT NOT NULL,
            undone_at  TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_v1_cleanup_changes_at ON v1_cleanup_changes(created_at);
    """),
    # 27: smart playlists (nocturne_api/smart_playlists.py)
    (27, """
        CREATE TABLE IF NOT EXISTS v1_smart_playlists (
            id TEXT PRIMARY KEY,           -- sp_...
            owner_id TEXT NOT NULL,
            name TEXT NOT NULL,
            description TEXT,
            rules TEXT NOT NULL,           -- JSON, already checked
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_v1_smart_playlists_owner ON v1_smart_playlists(owner_id);
        -- «Redescubre» is new: the mixes made before it are due now, not tomorrow.
        UPDATE v1_mixes SET generated_at='1970-01-01T00:00:00+00:00';
    """),
    # 28: other music apps over OpenSubsonic (nocturne_api/subsonic, app_passwords.py)
    (28, """
        CREATE TABLE IF NOT EXISTS v1_app_passwords (
            id TEXT PRIMARY KEY,          -- 4 characters; the password starts with them
            user_id TEXT NOT NULL,
            name TEXT NOT NULL,
            created_at TEXT NOT NULL,
            last_used_at TEXT,
            last_used_by TEXT             -- the `c` parameter of the app
        );
        CREATE INDEX IF NOT EXISTS idx_v1_app_passwords_user ON v1_app_passwords(user_id);
        CREATE TABLE IF NOT EXISTS v1_subsonic_queue (
            user_id TEXT PRIMARY KEY,
            track_ids TEXT NOT NULL,
            current TEXT,
            position_ms INTEGER NOT NULL DEFAULT 0,
            changed_at TEXT NOT NULL,
            changed_by TEXT
        );
    """),
    # 29: how every song sounds (nocturne_api/sound.py)
    (29, """
        CREATE TABLE IF NOT EXISTS v1_sound (
            track_id TEXT PRIMARY KEY,
            basis    TEXT NOT NULL,        -- the file and the version of the analysis; a change listens again
            sound    TEXT,                 -- JSON of sound_worker.listen
            error    TEXT,                 -- why there is none
            heard_at TEXT NOT NULL
        );
    """),
    # 30: friends, profiles and what each person lets them see (nocturne_api/social.py)
    (30, """
        CREATE TABLE IF NOT EXISTS v1_profiles (
            user_id       TEXT PRIMARY KEY,
            bio           TEXT NOT NULL DEFAULT '',
            show_profile  INTEGER NOT NULL DEFAULT 0,   -- bio and published playlists
            show_now      INTEGER NOT NULL DEFAULT 0,   -- what is playing
            show_top      INTEGER NOT NULL DEFAULT 0,   -- most played, and how alike two tastes are
            show_activity INTEGER NOT NULL DEFAULT 0,   -- recent likes and published playlists
            invite        TEXT UNIQUE                   -- token of the "add me" link
        );
        CREATE TABLE IF NOT EXISTS v1_friendships (
            user_a       TEXT NOT NULL,                 -- user_a < user_b: one row for each pair
            user_b       TEXT NOT NULL,
            requested_by TEXT NOT NULL,
            created_at   TEXT NOT NULL,
            accepted_at  TEXT,                          -- NULL: still a request
            PRIMARY KEY (user_a, user_b)
        );
        CREATE INDEX IF NOT EXISTS idx_v1_friendships_b ON v1_friendships(user_b);
        -- What each person asked for, as they typed it, whether or not there was anybody by that name: this is
        -- what "sent requests" shows, so that it never tells which accounts exist or who said no.
        CREATE TABLE IF NOT EXISTS v1_friend_asks (
            id         TEXT PRIMARY KEY,
            user_id    TEXT NOT NULL,
            name       TEXT NOT NULL COLLATE NOCASE,
            target_id  TEXT,
            created_at TEXT NOT NULL,
            UNIQUE (user_id, name)
        );
        CREATE TABLE IF NOT EXISTS v1_blocks (
            user_id    TEXT NOT NULL,
            blocked_id TEXT NOT NULL,
            created_at TEXT NOT NULL,
            PRIMARY KEY (user_id, blocked_id)
        );
        CREATE TABLE IF NOT EXISTS v1_private_sessions (
            id         INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id    TEXT NOT NULL,
            started_at TEXT NOT NULL,
            ends_at    TEXT NOT NULL                    -- planned end, or the moment it was switched off
        );
        CREATE INDEX IF NOT EXISTS idx_v1_private_sessions_user ON v1_private_sessions(user_id, ends_at);
        CREATE TABLE IF NOT EXISTS v1_profile_playlists (
            playlist_id  TEXT PRIMARY KEY,
            owner_id     TEXT NOT NULL,
            published_at TEXT NOT NULL
        );
        CREATE INDEX IF NOT EXISTS idx_v1_profile_playlists_owner ON v1_profile_playlists(owner_id);
        CREATE TABLE IF NOT EXISTS v1_playlist_follows (
            user_id     TEXT NOT NULL,
            playlist_id TEXT NOT NULL,
            created_at  TEXT NOT NULL,
            PRIMARY KEY (user_id, playlist_id)
        );
        CREATE TABLE IF NOT EXISTS v1_song_messages (
            id         TEXT PRIMARY KEY,
            from_id    TEXT NOT NULL,
            to_id      TEXT NOT NULL,
            track_id   TEXT NOT NULL,
            note       TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL,
            read_at    TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_v1_song_messages_to ON v1_song_messages(to_id, created_at);
    """),
    # 31: whose library each song is in and who added it (nocturne_api/ownership.py); playlists open to every
    # account and playlists several people fill (nocturne_api/playlist_access.py)
    (31, """
        -- A song without a row here is in everybody's library, like all there were before.
        CREATE TABLE IF NOT EXISTS v1_song_scope (
            track_id TEXT PRIMARY KEY,
            shared   INTEGER NOT NULL DEFAULT 0,        -- 1: in everybody's library
            added_by TEXT,                              -- NULL: the account was deleted
            added_at TEXT NOT NULL,
            source   TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS v1_song_holders (
            user_id  TEXT NOT NULL,
            track_id TEXT NOT NULL,
            added_at TEXT NOT NULL,
            PRIMARY KEY (user_id, track_id)
        );
        CREATE INDEX IF NOT EXISTS idx_v1_song_holders_track ON v1_song_holders(track_id);
        CREATE TABLE IF NOT EXISTS v1_library_prefs (
            user_id   TEXT PRIMARY KEY,
            share_new INTEGER NOT NULL DEFAULT 0        -- what they add goes to everybody
        );
        CREATE TABLE IF NOT EXISTS v1_song_log (
            id       INTEGER PRIMARY KEY AUTOINCREMENT,
            at       TEXT NOT NULL,
            user_id  TEXT,
            action   TEXT NOT NULL,                     -- added, joined, shared, unshared, removed
            source   TEXT,
            track_id TEXT NOT NULL,
            title    TEXT NOT NULL DEFAULT '',          -- as it was then, for songs that are gone
            artist   TEXT NOT NULL DEFAULT ''
        );
        CREATE INDEX IF NOT EXISTS idx_v1_song_log_user ON v1_song_log(user_id, id);
        CREATE INDEX IF NOT EXISTS idx_v1_song_log_track ON v1_song_log(track_id, id);
        CREATE TABLE IF NOT EXISTS v1_open_playlists (
            playlist_id TEXT PRIMARY KEY,
            owner_id    TEXT NOT NULL,
            opened_at   TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS v1_playlist_editors (
            playlist_id TEXT NOT NULL,
            user_id     TEXT NOT NULL,
            added_at    TEXT NOT NULL,
            PRIMARY KEY (playlist_id, user_id)
        );
        CREATE INDEX IF NOT EXISTS idx_v1_playlist_editors_user ON v1_playlist_editors(user_id);
        CREATE TABLE IF NOT EXISTS v1_playlist_entry_by (
            entry_id TEXT PRIMARY KEY,
            user_id  TEXT NOT NULL
        );
        -- The service has a name of its own now.
        UPDATE v1_spotify_imports SET failures=replace(replace(failures, ' en YouTube', ' en STREAM'), '[youtube] ', '')
            WHERE failures LIKE '%youtube%';
    """),
    # 32: what each account uploads for itself (nocturne_api/uploads.py)
    (32, """
        -- Whose each one is comes from the path of its file, not from here; one without a row is private.
        CREATE TABLE IF NOT EXISTS v1_uploads (
            track_id    TEXT PRIMARY KEY,
            user_id     TEXT NOT NULL,
            bytes       INTEGER NOT NULL,
            status      TEXT NOT NULL DEFAULT 'private' CHECK(status IN ('private','pending','public')),
            created_at  TEXT NOT NULL,
            reviewed_at TEXT,                           -- when an administrator let it in, or did not
            reviewed_by TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_v1_uploads_user ON v1_uploads(user_id);
    """),
    # 33: the mailbox: suggestions and problems people write about, and the same crash told only once (diagnostics.py)
    (33, """
        ALTER TABLE v1_diagnostics ADD COLUMN message TEXT NOT NULL DEFAULT '';
        ALTER TABLE v1_diagnostics ADD COLUMN fingerprint TEXT;     -- of a crash; NULL for what a person sends
        ALTER TABLE v1_diagnostics ADD COLUMN count INTEGER NOT NULL DEFAULT 1;
        ALTER TABLE v1_diagnostics ADD COLUMN last_at TEXT;         -- the latest time, when it is more than one
        ALTER TABLE v1_diagnostics ADD COLUMN done_at TEXT;
        CREATE INDEX IF NOT EXISTS idx_v1_diagnostics_fingerprint ON v1_diagnostics(fingerprint);
    """),
    # 34: friends write to each other (nocturne_api/chat.py): a message is a row of v1_song_messages, with a song
    # (track_id) or without one (''); and what whoever got a song did with it (nocturne_api/sent_songs.py)
    (34, """
        ALTER TABLE v1_song_messages ADD COLUMN off_list INTEGER NOT NULL DEFAULT 0;   -- taken out of "songs received"
        ALTER TABLE v1_song_messages ADD COLUMN heard INTEGER NOT NULL DEFAULT 0;      -- that it happened, never when
        ALTER TABLE v1_song_messages ADD COLUMN kept INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE v1_song_messages ADD COLUMN forwarded INTEGER NOT NULL DEFAULT 0;
        CREATE INDEX IF NOT EXISTS idx_v1_song_messages_from ON v1_song_messages(from_id, to_id);
    """),
    # 35: where to tell a device about a message with the app closed (nocturne_api/push.py)
    (35, """
        CREATE TABLE IF NOT EXISTS v1_push_subscriptions (
            endpoint   TEXT PRIMARY KEY,
            user_id    TEXT NOT NULL,
            family_id  TEXT NOT NULL,                   -- the session it was made with: it ends with it
            p256dh     TEXT NOT NULL,
            auth       TEXT NOT NULL,
            created_at TEXT NOT NULL,
            seen_at    TEXT NOT NULL,
            failures   INTEGER NOT NULL DEFAULT 0       -- in a row
        );
        CREATE INDEX IF NOT EXISTS idx_v1_push_subscriptions_user ON v1_push_subscriptions(user_id, seen_at);
    """),
]

def migrate(path: str | None = None) -> None:
    """Run all pending additive migrations (on `path`: a copy being restored). Idempotent."""
    with _lock:
        conn = connect(path) if path else connect()
        try:
            conn.execute("""
                CREATE TABLE IF NOT EXISTS v1_schema_version (
                    version INTEGER PRIMARY KEY,
                    applied_at TEXT NOT NULL DEFAULT (datetime('now'))
                )
            """)
            conn.commit()

            applied = {r[0] for r in conn.execute("SELECT version FROM v1_schema_version")}

            for version, sql in _MIGRATIONS:
                if version in applied:
                    continue
                conn.executescript(sql)
                conn.execute(
                    "INSERT OR IGNORE INTO v1_schema_version(version) VALUES (?)",
                    (version,),
                )
                conn.commit()

            # Handle upgrade from an older schema that had is_admin
            cols = {r[1] for r in conn.execute("PRAGMA table_info(v1_accounts)")}
            if cols and "is_admin" in cols:
                if "role" not in cols:
                    conn.execute(
                        "ALTER TABLE v1_accounts ADD COLUMN role TEXT NOT NULL DEFAULT 'user'"
                    )
                if "last_login_at" not in cols:
                    conn.execute(
                        "ALTER TABLE v1_accounts ADD COLUMN last_login_at TEXT"
                    )
                conn.execute(
                    "UPDATE v1_accounts SET role='admin' WHERE is_admin=1 AND role='user'"
                )
                conn.commit()

            # Mandatory password change for admin-created users (default 0:
            # existing accounts are never forced).
            cols = {r[1] for r in conn.execute("PRAGMA table_info(v1_accounts)")}
            if cols and "must_change_password" not in cols:
                conn.execute(
                    "ALTER TABLE v1_accounts ADD COLUMN must_change_password INTEGER NOT NULL DEFAULT 0"
                )
            if cols and "password_changed_at" not in cols:
                conn.execute("ALTER TABLE v1_accounts ADD COLUMN password_changed_at TEXT")
            # Per-user permission to stream from YouTube (admins always can).
            if cols and "can_stream_youtube" not in cols:
                conn.execute("ALTER TABLE v1_accounts ADD COLUMN can_stream_youtube INTEGER NOT NULL DEFAULT 0")
            if cols and "avatar" not in cols:        # file name of the profile photo (avatars.py)
                conn.execute("ALTER TABLE v1_accounts ADD COLUMN avatar TEXT")
            img = {r[1] for r in conn.execute("PRAGMA table_info(v1_artist_images)")}
            if img and "source" not in img:         # spotify | deezer | error; NULL = look it up again
                conn.execute("ALTER TABLE v1_artist_images ADD COLUMN source TEXT")
            # Self-service sign-up: limited until trusted, waiting for approval, created by its owner.
            for col, default in (("trusted", 1), ("pending", 0), ("self_registered", 0)):
                if cols and col not in cols:
                    conn.execute(f"ALTER TABLE v1_accounts ADD COLUMN {col} INTEGER NOT NULL DEFAULT {default}")
            # Optional e-mail (welcome / password reset) and e-mail language.
            if cols and "email" not in cols:
                conn.execute("ALTER TABLE v1_accounts ADD COLUMN email TEXT")
            if cols and "language" not in cols:
                conn.execute("ALTER TABLE v1_accounts ADD COLUMN language TEXT")
            if cols:
                conn.execute(
                    "CREATE UNIQUE INDEX IF NOT EXISTS idx_v1_accounts_email "
                    "ON v1_accounts(lower(email)) WHERE email IS NOT NULL"
                )
            conn.commit()
        finally:
            conn.close()
