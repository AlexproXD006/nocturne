"""
A song file somebody sends, on its way into the library: its name, what it says it is, its cover and its lyrics.
Shared by what administrators upload for everybody (admin/routes.py) and what each account does (routes_uploads.py).
"""
from __future__ import annotations

import logging
import re
import time
import unicodedata
from pathlib import Path
from typing import Callable, Optional

import database as nova_db

logger = logging.getLogger(__name__)

CHUNK = 1024 * 1024
EXTENSIONS = {".mp3", ".flac", ".ogg", ".opus", ".m4a", ".aac", ".wav"}

_UPLOAD_STEM_MAX = 120
_UPLOAD_STEM_MAX_BYTES = 200
_UPLOAD_ALLOWED_PUNCT = set(" -_.,()[]&'!+#@")
_TS_PREFIX_RE = re.compile(r"^\s*\d{10,14}[_\-\s]+")
_TRACKNO_PREFIX_RE = re.compile(r"^\s*\d{1,3}\s*[.\-_)]\s+")


def sanitize_stem(filename: str) -> str:
    """
    Turn a client-supplied filename into a safe stem: no directories, no control
    characters, no '..', only Unicode letters/digits/spaces and basic punctuation,
    collapsed whitespace, at most 120 chars (and the 255 bytes a file name may have,
    with room for what is added to it). Never empty.
    """
    name = unicodedata.normalize("NFC", filename or "")
    name = name.replace("\\", "/").split("/")[-1]          # drop any directory part
    stem = name.rsplit(".", 1)[0] if "." in name.strip(".") else name
    out = []
    for ch in stem:
        # letters, digits (any script) and basic punctuation; everything else
        # (control chars, separators, symbols, quotes, <>:|?* ...) becomes a space
        ok = unicodedata.category(ch)[0] in "LN" or ch in _UPLOAD_ALLOWED_PUNCT
        out.append(ch if ok else " ")
    stem = "".join(out)
    stem = re.sub(r"\.{2,}", ".", stem)
    stem = re.sub(r"\s+", " ", stem).strip(" .-_")
    stem = stem[:_UPLOAD_STEM_MAX].encode()[:_UPLOAD_STEM_MAX_BYTES].decode(errors="ignore").strip(" .-_")
    return stem or "upload"


def unique_dest(uploads_dir: Path, filename: str, ext: str) -> Path:
    """uploads/<epoch_ms>_<sanitized original name><ext> (ext already validated)."""
    stem = sanitize_stem(filename)
    ms = int(time.time() * 1000)
    dest = uploads_dir / f"{ms}_{stem}{ext}"
    n = 1
    while dest.exists():
        dest = uploads_dir / f"{ms}_{stem} ({n}){ext}"
        n += 1
    return dest


def meta_from_filename(filename: str) -> tuple[str, Optional[str]]:
    """'1777975625411_Artist - Title.m4a' -> ('Title', 'Artist'); else (stem, None)."""
    stem = sanitize_stem(filename)
    stem = _TS_PREFIX_RE.sub("", stem)
    stem = _TRACKNO_PREFIX_RE.sub("", stem).strip() or stem
    parts = re.split(r"\s+[-–—]\s+", stem, maxsplit=1)
    if len(parts) == 2 and parts[0].strip() and parts[1].strip():
        return parts[1].strip(), parts[0].strip()
    return stem.strip(), None


def title_artist(tags: dict, dest: Path, original_filename: str) -> tuple[str, str]:
    tag_title = (tags.get("title") or "").strip()
    tag_artist = (tags.get("artist") or "").strip()
    if tag_title and tag_title != dest.stem:
        return tag_title, tag_artist
    title, artist = meta_from_filename(original_filename or dest.name)
    return title, tag_artist or (artist or "")


def store(dest: Path, original_filename: str, announce: Callable[[dict], None]) -> dict:
    """Puts the file at `dest` in the library and returns its row. `announce` is told right before."""
    # Module-level helpers (there is no `Downloader` class; the old import
    # raised ImportError, so every upload failed and the file was deleted).
    import downloader as nova_dl
    track_id = nova_dl._stable_id(str(dest))
    tags = nova_dl._read_tags(str(dest))
    cover_path = nova_dl._resolve_cover_path(str(dest))

    # _read_tags() defaults title to the saved file's stem; fall back to the
    # ORIGINAL filename ("Artist - Title.ext", timestamp prefixes stripped).
    title, artist = title_artist(tags, dest, original_filename)

    track = {
        "id": track_id,
        "title": title,
        "artist": artist,
        "album": tags.get("album", ""),
        "duration": tags.get("duration", 0),
        "file_path": str(dest),
        "cover_path": cover_path,
    }
    announce(track)
    nova_db.upsert_track(track)
    return nova_db.get_track(track_id) or track


def look_up(track: dict) -> None:
    """Its cover, if it brings none, and its synced lyrics (LRCLIB, stored in v1_lyrics_auto). In the background, and
    never a failure."""
    if not track.get("cover_path"):
        # No embedded/sidecar art: only auto-applied at the high-confidence threshold.
        try:
            import cover_art
            cover_art.auto_apply_cover_async(track)
        except Exception as exc:  # pragma: no cover - never fail the upload
            logger.warning("cover lookup not started: %s", exc)
    try:
        from . import lyrics_auto
        lyrics_auto.auto_fetch_async(track)
    except Exception as exc:  # pragma: no cover - never fail the upload
        logger.warning("lyrics lookup not started: %s", exc)
