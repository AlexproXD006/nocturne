"""
Stable, deterministic IDs for entities that NOVA identifies only by name
(artists, albums). IDs are stored in v1_entities and are created on demand.
"""
from __future__ import annotations

import hashlib
import threading
import unicodedata
from contextlib import closing
from functools import lru_cache
from typing import Optional

from . import config
from .db import connect


def _normalise(name: str) -> str:
    return unicodedata.normalize("NFC", name.strip().casefold())


def _name_to_id(prefix: str, name: str) -> str:
    h = hashlib.sha256(_normalise(name).encode()).hexdigest()[:20]
    return f"{prefix}_{h}"


@lru_cache(maxsize=65536)
def artist_id(name: str) -> str:
    return _name_to_id("ar", name)


@lru_cache(maxsize=65536)
def album_id(title: str, artist: str) -> str:
    h = hashlib.sha256(f"{_normalise(title)}|{_normalise(artist)}".encode()).hexdigest()[:20]
    return f"al_{h}"


# An entity is (id, kind, name, artist_key): a row of v1_entities.
Entity = tuple[str, str, str, str]

# Ids already in v1_entities, per database path, so that listing songs only writes new ones.
_known: dict[str, set[str]] = {}
_lock = threading.Lock()


def artist_entity(name: str) -> Entity:
    return (artist_id(name), "artist", name.strip(), _normalise(name))


def album_entity(title: str, artist: str) -> Entity:
    return (album_id(title, artist), "album", title.strip(), _normalise(artist))


def _known_ids() -> set[str]:
    """The caller holds _lock."""
    known = _known.get(config.DB_PATH)
    if known is None:
        with closing(connect()) as conn:
            known = {r[0] for r in conn.execute("SELECT id FROM v1_entities")}
        _known[config.DB_PATH] = known
    return known


def ensure_many(items: list[Entity]) -> None:
    """Creates, in one transaction, the entity rows that don't exist yet."""
    with _lock:
        known = _known_ids()
        missing = [item for item in items if item[0] not in known]
    if not missing:
        return
    with closing(connect()) as conn:
        with conn:
            conn.executemany(
                "INSERT OR IGNORE INTO v1_entities(id, kind, name, artist_key) VALUES (?,?,?,?)",
                missing,
            )
    with _lock:
        known.update(item[0] for item in missing)


def reset_cache() -> None:
    """Forget which entities exist (after the database is restored from a backup)."""
    with _lock:
        _known.clear()


def ensure_artist(name: str) -> str:
    """Returns the canonical artist id, creating the entity row if needed."""
    entity = artist_entity(name)
    ensure_many([entity])
    return entity[0]


def lookup_entity(entity_id: str) -> Optional[dict]:
    with closing(connect()) as conn:
        row = conn.execute(
            "SELECT id, kind, name, artist_key FROM v1_entities WHERE id=?", (entity_id,)
        ).fetchone()
    return dict(row) if row else None
