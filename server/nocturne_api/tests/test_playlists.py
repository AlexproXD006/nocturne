"""Tests for the playlists read/write API (ownership, visibility, editing)."""
from __future__ import annotations

import pytest

pytestmark = pytest.mark.asyncio


async def _login(client, username: str, role: str = "user") -> dict:
    from nocturne_api.auth import create_account
    from nocturne_api.db import connect
    with connect() as conn:
        exists = conn.execute("SELECT id FROM v1_accounts WHERE username=?", (username,)).fetchone()
    if not exists:
        create_account(username, f"{username}-pass-12345", role=role)
    r = await client.post("/auth/login", json={"username": username, "password": f"{username}-pass-12345"})
    assert r.status_code == 200
    return {"Authorization": f"Bearer {r.json()['accessToken']}"}


async def _create(client, headers, **body):
    body.setdefault("name", "Mi lista")
    r = await client.post("/playlists", json=body, headers=headers)
    assert r.status_code == 201, r.text
    return r.json()


async def test_info_advertises_playlists(client):
    r = await client.get("/info")
    caps = r.json()["capabilities"]
    assert caps["playlists"] is True
    assert "spotifyImport" in caps


async def test_create_with_tracks_and_detail(client):
    h = await _login(client, "pl_alice")
    d = await _create(client, h, name="  Gym  ", description="Para entrenar",
                      trackIds=["track002", "nope", "track001", "track002"])
    assert d["name"] == "Gym"
    assert d["description"] == "Para entrenar"
    assert d["editable"] is True
    assert d["owner"]["name"] == "pl_alice"
    assert [t["id"] for t in d["tracks"]] == ["track002", "track001"]
    assert d["trackCount"] == 2
    assert isinstance(d["artwork"], list)

    r = await client.get(f"/playlists/{d['id']}", headers=h)
    assert r.status_code == 200
    assert [t["id"] for t in r.json()["tracks"]] == ["track002", "track001"]


async def test_validation(client):
    h = await _login(client, "pl_alice")
    for body in ({"name": ""}, {"name": "   "}, {"name": "x" * 101}, {},
                 {"name": "ok", "description": "d" * 301}, {"name": "ok", "trackIds": "track001"}):
        r = await client.post("/playlists", json=body, headers=h)
        assert r.status_code == 400, body
        assert r.json()["code"] == "bad_request"
    assert (await client.post("/playlists", json={"name": "x" * 100}, headers=h)).status_code == 201


async def test_private_playlists_hidden_from_others(client):
    alice = await _login(client, "pl_alice")
    bob = await _login(client, "pl_bob")
    admin = await _login(client, "pl_admin", role="admin")
    d = await _create(client, alice, name="Secreta")

    r = await client.get("/library/playlists?limit=200", headers=bob)
    assert d["id"] not in [p["id"] for p in r.json()["items"]]
    assert (await client.get(f"/playlists/{d['id']}", headers=bob)).status_code == 404
    assert (await client.patch(f"/playlists/{d['id']}", json={"name": "x"}, headers=bob)).status_code == 404
    assert (await client.delete(f"/playlists/{d['id']}", headers=bob)).status_code == 404

    # admins can open and edit it
    r = await client.get(f"/playlists/{d['id']}", headers=admin)
    assert r.status_code == 200 and r.json()["editable"] is True

    # owner sees it first in the library (newest first)
    newer = await _create(client, alice, name="Más nueva")
    items = (await client.get("/library/playlists?limit=200", headers=alice)).json()["items"]
    ids = [p["id"] for p in items]
    assert ids.index(newer["id"]) < ids.index(d["id"])
    assert all(p["editable"] for p in items if p.get("owner", {}).get("id"))


async def test_shared_legacy_playlist(client):
    import database as nova_db
    user = await _login(client, "pl_alice")
    admin = await _login(client, "pl_admin", role="admin")
    legacy = nova_db.create_playlist("Legacy shared")
    nova_db.add_track_to_playlist(legacy["id"], "track001")

    items = (await client.get("/library/playlists?limit=200", headers=user)).json()["items"]
    mine = [p for p in items if p["id"] == legacy["id"]]
    assert mine and mine[0]["editable"] is False and "owner" not in mine[0]
    assert mine[0]["trackCount"] == 1

    r = await client.patch(f"/playlists/{legacy['id']}", json={"name": "x"}, headers=user)
    assert r.status_code == 403 and r.json()["code"] == "forbidden"
    r = await client.post(f"/playlists/{legacy['id']}/tracks", json={"trackIds": ["track002"]}, headers=user)
    assert r.status_code == 403

    r = await client.patch(f"/playlists/{legacy['id']}", json={"description": "Para todos"}, headers=admin)
    assert r.status_code == 200
    assert r.json()["description"] == "Para todos" and r.json()["editable"] is True
    # still shared after the admin edit
    r = await client.get(f"/playlists/{legacy['id']}", headers=user)
    assert r.status_code == 200 and r.json()["editable"] is False


async def test_patch_rename_and_clear_description(client):
    h = await _login(client, "pl_alice")
    d = await _create(client, h, name="Antes", description="algo")
    r = await client.patch(f"/playlists/{d['id']}", json={"name": "Después"}, headers=h)
    assert r.status_code == 200
    assert r.json()["name"] == "Después" and r.json()["description"] == "algo"
    assert "tracks" not in r.json()
    r = await client.patch(f"/playlists/{d['id']}", json={"description": ""}, headers=h)
    assert "description" not in r.json()
    assert (await client.patch(f"/playlists/{d['id']}", json={"name": ""}, headers=h)).status_code == 400


async def test_add_remove_reorder(client):
    h = await _login(client, "pl_alice")
    d = await _create(client, h, name="Orden")
    r = await client.post(f"/playlists/{d['id']}/tracks",
                          json={"trackIds": ["track001", "ghost", "track001", "track002"]}, headers=h)
    assert r.status_code == 200
    body = r.json()
    assert body["added"] == ["track001", "track002"]
    assert body["skipped"] == ["ghost", "track001"]
    assert body["playlist"]["trackCount"] == 2

    r = await client.post(f"/playlists/{d['id']}/tracks", json={"trackIds": ["track002"]}, headers=h)
    assert r.json()["added"] == [] and r.json()["skipped"] == ["track002"]
    assert (await client.post(f"/playlists/{d['id']}/tracks", json={}, headers=h)).status_code == 400

    r = await client.put(f"/playlists/{d['id']}/tracks", json={"trackIds": ["track002", "track001"]}, headers=h)
    assert r.status_code == 200
    assert [t["id"] for t in r.json()["tracks"]] == ["track002", "track001"]
    for bad in (["track002"], ["track002", "track002"], ["track002", "ghost"],
                ["track002", "track001", "ghost"]):
        r = await client.put(f"/playlists/{d['id']}/tracks", json={"trackIds": bad}, headers=h)
        assert r.status_code == 400, bad

    r = await client.delete(f"/playlists/{d['id']}/tracks/track002", headers=h)
    assert r.status_code == 204
    r = await client.get(f"/playlists/{d['id']}", headers=h)
    assert [t["id"] for t in r.json()["tracks"]] == ["track001"]


async def test_delete_playlist(client):
    from nocturne_api.playlists import get_meta
    h = await _login(client, "pl_alice")
    d = await _create(client, h, name="Borrar", trackIds=["track001"])
    assert (await client.delete(f"/playlists/{d['id']}", headers=h)).status_code == 204
    assert (await client.get(f"/playlists/{d['id']}", headers=h)).status_code == 404
    assert get_meta(d["id"]) is None
    assert (await client.delete(f"/playlists/{d['id']}", headers=h)).status_code == 404


async def test_home_only_shows_visible_playlists(client):
    alice = await _login(client, "pl_alice")
    bob = await _login(client, "pl_bob")
    d = await _create(client, alice, name="Solo Alice", trackIds=["track001"])
    r = await client.get("/home", headers=bob)
    for s in r.json()["sections"]:
        if s["kind"] == "playlists":
            assert d["id"] not in [p["id"] for p in s["items"]]


async def test_requires_auth(client):
    assert (await client.post("/playlists", json={"name": "x"})).status_code == 401
    assert (await client.get("/library/playlists")).status_code == 401


# ── repeated tracks (entry ids) ─────────────────────────────────────────────

async def test_duplicates_entries_api(client):
    h = await _login(client, "pl_dups")
    d = await _create(client, h, name="Repes", trackIds=["track001", "track002"])
    assert all(isinstance(t["entryId"], str) and t["entryId"] for t in d["tracks"])

    # default: already-present ids are skipped (legacy behaviour)
    r = await client.post(f"/playlists/{d['id']}/tracks", json={"trackIds": ["track001"]}, headers=h)
    assert r.json()["added"] == [] and r.json()["skipped"] == ["track001"]
    # allowDuplicates: appended again (also when repeated inside the request); unknown ids skipped
    r = await client.post(f"/playlists/{d['id']}/tracks",
                          json={"trackIds": ["track001", "ghost", "track001"], "allowDuplicates": True}, headers=h)
    assert r.status_code == 200
    assert r.json()["added"] == ["track001", "track001"] and r.json()["skipped"] == ["ghost"]
    assert r.json()["playlist"]["trackCount"] == 4

    p = (await client.get(f"/playlists/{d['id']}", headers=h)).json()
    assert [t["id"] for t in p["tracks"]] == ["track001", "track002", "track001", "track001"]
    entries = [t["entryId"] for t in p["tracks"]]
    assert len(set(entries)) == 4

    # reorder by entry ids
    new = [entries[2], entries[1], entries[0], entries[3]]
    r = await client.put(f"/playlists/{d['id']}/tracks", json={"entryIds": new}, headers=h)
    assert r.status_code == 200
    assert [t["entryId"] for t in r.json()["tracks"]] == new
    for bad in (new[:3], new[:3] + [new[0]], new[:3] + ["nope"]):
        r = await client.put(f"/playlists/{d['id']}/tracks", json={"entryIds": bad}, headers=h)
        assert r.status_code == 400, bad

    # legacy trackIds reorder: must be a permutation of the multiset
    r = await client.put(f"/playlists/{d['id']}/tracks",
                         json={"trackIds": ["track002", "track001", "track001", "track001"]}, headers=h)
    assert r.status_code == 200
    reordered = r.json()
    assert [t["id"] for t in reordered["tracks"]] == ["track002", "track001", "track001", "track001"]
    for bad in (["track002", "track001"], ["track002", "track002", "track001", "track001"]):
        r = await client.put(f"/playlists/{d['id']}/tracks", json={"trackIds": bad}, headers=h)
        assert r.status_code == 400, bad

    # remove one occurrence
    one = reordered["tracks"][2]["entryId"]
    assert (await client.delete(f"/playlists/{d['id']}/entries/{one}", headers=h)).status_code == 204
    assert (await client.delete(f"/playlists/{d['id']}/entries/{one}", headers=h)).status_code == 404
    p = (await client.get(f"/playlists/{d['id']}", headers=h)).json()
    assert [t["id"] for t in p["tracks"]] == ["track002", "track001", "track001"]
    assert one not in {t["entryId"] for t in p["tracks"]}

    # other users can't delete entries
    h2 = await _login(client, "pl_dups_other")
    e = p["tracks"][0]["entryId"]
    assert (await client.delete(f"/playlists/{d['id']}/entries/{e}", headers=h2)).status_code == 404

    # DELETE /tracks/:trackId still removes every occurrence
    assert (await client.delete(f"/playlists/{d['id']}/tracks/track001", headers=h)).status_code == 204
    p = (await client.get(f"/playlists/{d['id']}", headers=h)).json()
    assert [t["id"] for t in p["tracks"]] == ["track002"] and p["trackCount"] == 1


async def test_sync_sequence_reuses_entries_and_keeps_manual_ones():
    from nocturne_api import playlists as pl
    row = pl.create("Sync", None)
    pid = row["id"]
    pl.append_tracks(pid, ["track002"])                 # added by hand
    res = pl.sync_sequence(pid, ["track001", None, "track001", "track002"])
    assert res["added"] == 2
    assert pl.playlist_track_ids(pid) == ["track001", "track001", "track002"]
    before = pl.playlist_entries(pid)
    res = pl.sync_sequence(pid, ["track001", "track001", "track002"])
    assert (res["added"], res["reordered"], res["removed"]) == (0, False, [])
    assert pl.playlist_entries(pid) == before           # stable entry ids
    pl.delete(pid)


async def test_nova_legacy_helpers_with_repeats():
    import database as nova_db
    from nocturne_api import playlists as pl
    pid = nova_db.create_playlist("Legacy")["id"]
    assert nova_db.add_track_to_playlist(pid, "track001")
    assert nova_db.add_track_to_playlist(pid, "track001") is None           # legacy: no repeat
    assert nova_db.add_track_to_playlist(pid, "track002")
    assert nova_db.add_track_to_playlist(pid, "track001", allow_duplicates=True)
    rows = nova_db.get_playlist_tracks(pid)
    assert [r["id"] for r in rows] == ["track001", "track002", "track001"]
    assert all(r["entry_id"] for r in rows)
    nova_db.reorder_playlist_tracks(pid, ["track002", "track001", "track001"])
    assert pl.playlist_track_ids(pid) == ["track002", "track001", "track001"]
    assert nova_db.remove_playlist_entry(pid, rows[0]["entry_id"]) is True
    assert nova_db.remove_playlist_entry(pid, "nope") is False
    nova_db.remove_track_from_playlist(pid, "track001")
    assert pl.playlist_track_ids(pid) == ["track002"]
    nova_db.delete_playlist(pid)


async def test_playlist_entries_migration(tmp_path, monkeypatch):
    """Legacy PK(playlist_id, track_id) table -> entry ids, order kept, idempotent, backed up."""
    import sqlite3
    import database as nova_db
    db = tmp_path / "library.db"
    conn = sqlite3.connect(db)
    conn.executescript("""
        CREATE TABLE tracks (id TEXT PRIMARY KEY, title TEXT);
        CREATE TABLE playlists (id TEXT PRIMARY KEY, name TEXT NOT NULL, created_at TEXT);
        CREATE TABLE playlist_tracks (
            playlist_id TEXT NOT NULL, track_id TEXT NOT NULL, position INTEGER DEFAULT 0,
            PRIMARY KEY (playlist_id, track_id),
            FOREIGN KEY (playlist_id) REFERENCES playlists(id) ON DELETE CASCADE,
            FOREIGN KEY (track_id) REFERENCES tracks(id) ON DELETE CASCADE);
        INSERT INTO tracks VALUES ('a','A'),('b','B'),('c','C');
        INSERT INTO playlists VALUES ('p1','One',NULL),('p2','Two',NULL);
        INSERT INTO playlist_tracks VALUES ('p1','c',0),('p1','a',5),('p1','b',5),('p2','a',3);
    """)
    conn.commit()
    conn.close()
    monkeypatch.setattr(nova_db, "DB_PATH", str(db))
    monkeypatch.setattr(nova_db, "_BACKUPS_DIR", str(tmp_path / "backups"))
    backup = nova_db.migrate_playlist_entries()
    assert backup and (tmp_path / "backups").exists()
    bconn = sqlite3.connect(backup)
    assert bconn.execute("SELECT COUNT(*) FROM playlist_tracks").fetchone()[0] == 4
    assert "entry_id" not in {r[1] for r in bconn.execute("PRAGMA table_info(playlist_tracks)")}
    bconn.close()
    assert nova_db.get_playlist_entries("p1") and [t for _, t in nova_db.get_playlist_entries("p1")] == ["c", "a", "b"]
    assert [t for _, t in nova_db.get_playlist_entries("p2")] == ["a"]
    assert nova_db.migrate_playlist_entries() is None                    # idempotent
    conn = sqlite3.connect(db)
    idx = {r[1] for r in conn.execute("PRAGMA index_list(playlist_tracks)")}
    assert "idx_playlist_tracks_pos" in idx
    fks = {(r[2], r[6]) for r in conn.execute("PRAGMA foreign_key_list(playlist_tracks)")}
    assert ("playlists", "CASCADE") in fks and ("tracks", "CASCADE") in fks
    conn.execute("PRAGMA foreign_keys=ON")
    conn.execute("INSERT INTO playlist_tracks(entry_id, playlist_id, track_id, position) VALUES ('x','p1','a',9)")
    conn.execute("DELETE FROM tracks WHERE id='a'")                       # cascades every occurrence
    assert conn.execute("SELECT COUNT(*) FROM playlist_tracks WHERE track_id='a'").fetchone()[0] == 0
    conn.close()


def _e(n, t, at):
    return (n, t, at)


async def test_merge_order_manual_entries_keep_their_anchor():
    from nocturne_api import playlists as pl
    # old import: a b c d; user added m1 after d (at t5) and m2 after b (t6);
    # later Spotify gained x,y (added t9, inserted before the manual ones)
    cur = [_e("a", "A", "t1"), _e("b", "B", "t1"), _e("m2", "M2", "t6"), _e("c", "C", "t1"),
           _e("d", "D", "t1"), _e("x", "X", "t9"), _e("y", "Y", "t9"), _e("m1", "M1", "t5")]
    # Spotify now: a b x c d y  (x,y interleaved)
    ordered, extras = pl.merge_order(cur, ["A", "B", "X", "C", "D", "Y"])
    assert extras == ["m2", "m1"]
    assert ordered == ["a", "b", "m2", "x", "c", "d", "m1", "y"]
    # idempotent: re-running on the result changes nothing
    again = {e: (e, t, at) for e, t, at in cur}
    cur2 = [again[e] for e in ordered]
    assert pl.merge_order(cur2, ["A", "B", "X", "C", "D", "Y"])[0] == ordered


async def test_merge_order_anchor_removed_and_head_and_duplicates():
    from nocturne_api import playlists as pl
    # anchor c removed from Spotify (c becomes an extra too); manual m after c -> after nearest survivor b
    cur = [_e("a", "A", "t1"), _e("b", "B", "t1"), _e("c", "C", "t1"), _e("m", "M", "t5"),
           _e("d", "D", "t1")]
    ordered, extras = pl.merge_order(cur, ["A", "B", "D"])
    assert extras == ["c", "m"] and ordered == ["a", "b", "c", "m", "d"]
    # extra before every matched entry stays at the start
    cur = [_e("m", "M", "t1"), _e("a", "A", "t1")]
    assert pl.merge_order(cur, ["A"])[0] == ["m", "a"]
    # duplicates: n-th occurrence takes the n-th entry; the unmatched 3rd copy is a kept extra
    cur = [_e("a1", "A", "t1"), _e("b", "B", "t1"), _e("a2", "A", "t1"), _e("a3", "A", "t6")]
    ordered, extras = pl.merge_order(cur, ["B", "A", "A"])
    assert ordered == ["b", "a1", "a2", "a3"] and extras == ["a3"]


async def test_sync_sequence_reimport_ids_preserved_and_remove_missing():
    from nocturne_api import playlists as pl
    import database as nova_db
    conn = nova_db.connect()
    with conn:
        for n in (3, 4):
            conn.execute("INSERT OR REPLACE INTO tracks(id,title,artist,album,duration,file_path,cover_path,"
                         "added_at,play_count) VALUES (?,?,?,?,?,?,?,?,0)",
                         (f"track00{n}", f"T{n}", "A", None, 100, f"/tmp/t{n}.mp3", None, "2026-11-01T00:00:00+00:00"))
    conn.close()
    row = pl.create("Reimport", None)
    pid = row["id"]
    pl.append_tracks(pid, ["track001", "track002", "track003"])
    first = dict((t, e) for e, t in pl.playlist_entries(pid))
    pl.append_tracks(pid, ["track004"])                 # user's manual song at the end
    ents = pl.playlist_entries_full(pid)
    manual = ents[-1][0]
    # Spotify gained track005 (does not exist -> skipped) ; track002 left Spotify
    res = pl.sync_sequence(pid, ["track003", "track001"], origin_tracks={"track002"})
    assert res["gone"] == [(first["track002"], "track002")] and res["removed"] == []
    after = pl.playlist_entries(pid)
    # track004 (manual) followed track003; track002 (gone from Spotify) followed track001
    assert [t for _, t in after] == ["track003", "track004", "track001", "track002"]
    assert {e for e, _ in after} == {e for e, _, _a in ents}      # no entry recreated
    assert dict((t, e) for e, t in after)["track004"] == manual
    # removeMissing: only the Spotify-sourced missing entry goes
    res = pl.sync_sequence(pid, ["track003", "track001"], origin_tracks={"track002"}, remove_missing=True)
    assert res["removed"] == [(first["track002"], "track002")]
    ids = pl.playlist_track_ids(pid)
    assert "track002" not in ids and "track004" in ids and ids == ["track003", "track004", "track001"]
    pl.delete(pid)


async def test_detail_says_when_each_song_was_added(client):
    from datetime import datetime
    h = await _login(client, "pl_added")
    d = await _create(client, h, trackIds=["track001", "track002"])
    assert all(datetime.fromisoformat(t["addedAt"]).year >= 2026 for t in d["tracks"])
