"""
Undo of the official album-cover backfill (the apply step of the NOVA covers tool).

Used by nocturne_api/spotify_covers.py: `--apply --undo <undo-file>` puts back the cover_path
values that an apply changed. Old cover files are left in place, only cover_path changes.
"""

from __future__ import annotations

import json
import logging
import sqlite3
from pathlib import Path

log = logging.getLogger("backfill_covers")


def undo_changes(undo_path: str, db_path: str | None = None) -> int:
    undo = json.loads(Path(undo_path).read_text())
    db_path = db_path or undo["db_path"]
    n = 0
    conn = sqlite3.connect(db_path, timeout=30)
    try:
        with conn:
            for ch in undo["changes"]:
                # only revert rows still pointing at the cover we set
                cur = conn.execute("UPDATE tracks SET cover_path=? WHERE id=? AND cover_path=?",
                                   (ch["old_cover_path"], ch["track_id"], ch["new_cover_path"]))
                n += cur.rowcount
    finally:
        conn.close()
    log.info("reverted %d of %d cover_path values (official .jpg files left on disk)", n, len(undo["changes"]))
    return n
