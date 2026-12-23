"""The library version moves with the catalogue, and only with it."""
from __future__ import annotations

import database as nova_db


def _insert(tid: str) -> None:
    with nova_db.connect() as conn:
        conn.execute("INSERT INTO tracks(id, title, artist, album, duration) VALUES (?,?,?,?,?)",
                     (tid, "Song", "Artist", "Album", 100))


def _delete(tid: str) -> None:
    with nova_db.connect() as conn:
        conn.execute("DELETE FROM tracks WHERE id=?", (tid,))


def test_moves_when_songs_are_added_edited_and_removed():
    seen = [nova_db.library_version()]
    _insert("ver-1")
    seen.append(nova_db.library_version())
    with nova_db.connect() as conn:
        conn.execute("UPDATE tracks SET title='Other' WHERE id='ver-1'")
    seen.append(nova_db.library_version())
    _delete("ver-1")
    seen.append(nova_db.library_version())
    assert len(set(seen)) == 4


def test_does_not_move_with_plays():
    _insert("ver-2")
    before = nova_db.library_version()
    nova_db.update_track_play_count("ver-2")
    assert nova_db.library_version() == before
    _delete("ver-2")


def test_a_restored_backup_never_looks_current():
    before = nova_db.library_version()
    nova_db.new_library_epoch()
    after = nova_db.library_version()
    assert after != before and after.split(".")[1] == before.split(".")[1]


def test_init_twice_keeps_the_version():
    before = nova_db.library_version()
    nova_db.init_db()
    assert nova_db.library_version() == before


def test_get_tracks_by_ids():
    _insert("ver-3")
    try:
        rows = nova_db.get_tracks_by_ids(["ver-3", "nope", "track001", "ver-3"])
        assert set(rows) == {"ver-3", "track001"} and rows["ver-3"]["title"] == "Song"
        assert nova_db.get_tracks_by_ids([]) == {}
        many = nova_db.get_tracks_by_ids([f"x{i}" for i in range(1200)] + ["ver-3"])
        assert set(many) == {"ver-3"}
    finally:
        _delete("ver-3")
