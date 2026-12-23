"""Library cleanup: proposals, duplicates, manual edits and undo. Deezer and iTunes are
simulated, Spotify is never called and music files are never touched."""
from __future__ import annotations

import asyncio
import io
import json

import pytest

import cover_art as ca
import database as nova_db
from nocturne_api import cleanup, config, spotify
from nocturne_api import db as nocturne_db


def _jpeg() -> bytes:
    from PIL import Image
    out = io.BytesIO()
    Image.new("RGB", (600, 600), "red").save(out, format="JPEG")
    return out.getvalue()


class _Store:
    """What the simulated shops answer: every candidate whose title is in the query."""

    def __init__(self):
        self.candidates: list[ca.Candidate] = []

    def add(self, title, artists, album="Record", duration=200, source="deezer"):
        self.candidates.append(ca.Candidate(
            source=source, title=title, artists=artists, album=album, duration_s=duration,
            art_url_max=f"https://cdn-images.dzcdn.net/{len(self.candidates)}.jpg", art_px=1000))

    def search(self, query=None, *, track=None, **_kw):
        wanted = ca.norm(track or query)
        return [c for c in self.candidates if c.source == "deezer" and ca.norm(c.title) in wanted]


@pytest.fixture
def music(tmp_path, monkeypatch):
    """Own music folder and databases; no song file may change."""
    root = tmp_path / "music"
    (root / "album").mkdir(parents=True)
    monkeypatch.setattr(nova_db, "DB_PATH", str(root / "library.db"))
    monkeypatch.setattr(nova_db, "_BACKUPS_DIR", str(root / ".backups"))
    monkeypatch.setattr(nova_db, "_COVERS_DIR", str(root / ".covers"))
    monkeypatch.setattr(config, "DB_PATH", str(root / "nocturne.db"))
    monkeypatch.setattr(config, "MUSIC_ROOT", str(root))
    nova_db.init_db()
    nocturne_db.migrate()
    files: dict = {}
    yield root, files
    assert {p: p.read_bytes() for p in (root / "album").iterdir()} == files


@pytest.fixture
def store(monkeypatch):
    shop = _Store()
    monkeypatch.setattr(ca, "search_deezer", shop.search)
    monkeypatch.setattr(ca, "search_itunes", lambda *a, **k: [])
    monkeypatch.setattr(ca, "fetch_cover_bytes", lambda url, min_px=0: (_jpeg(), 600, 600, "image/jpeg"))

    def offline(*_a, **_k):
        raise AssertionError("no request may leave the server")

    monkeypatch.setattr(ca, "_http_get", offline)
    return shop


@pytest.fixture
def spotify_calls(monkeypatch):
    calls: list = []

    async def record(*args, **_kw):
        calls.append(args)
        raise AssertionError("Spotify must not be called")

    monkeypatch.setattr(spotify, "api_get", record)
    monkeypatch.setattr(spotify, "_token_request", record)
    return calls


def _add(music, track_id, title, artist="Band", album="Record", duration=200, ext="mp3", size=1000,
         official=True, added="2026-01-01", plays=0, last_played=None):
    root, files = music
    path = root / "album" / f"{track_id}.{ext}"
    path.write_bytes(b"x" * size)
    files[path] = path.read_bytes()
    cover = None
    if official:
        cover = ca.official_cover_path(track_id)
        ca.save_official_cover(track_id, _jpeg())
    with nova_db.connect() as lib:
        lib.execute(
            "INSERT INTO tracks(id, title, artist, album, duration, file_path, cover_path, added_at, play_count,"
            " last_played) VALUES (?,?,?,?,?,?,?,?,?,?)",
            (track_id, title, artist, album, duration, str(path), cover, added, plays, last_played))


def _spotify(track_id, name, artists, album="Record", isrc=None, image=None, sid=None):
    sid = sid or f"sp-{track_id}"
    with nocturne_db.connect() as conn:
        conn.execute("INSERT INTO v1_spotify_track_map VALUES (?,?,?,?)", (sid, track_id, "match", "2026-01-01"))
        conn.execute("INSERT INTO v1_spotify_track_meta VALUES (?,?,?,?,?,?,?,?)",
                     (sid, name, json.dumps(artists), album, None, image, isrc, "2026-01-01"))


def _row(track_id):
    return nova_db.get_track(track_id)


def _playlist(playlist_id, *tracks):
    with nova_db.connect() as lib:
        lib.execute("INSERT INTO playlists(id, name) VALUES (?,?)", (playlist_id, playlist_id))
        for position, track in enumerate(tracks):
            lib.execute("INSERT INTO playlist_tracks VALUES (?,?,?,?,?)",
                        (f"{playlist_id}-{position}", playlist_id, track, position, "2026-01-01"))


def _list(playlist_id):
    return [t for _e, t in nova_db.get_playlist_entries(playlist_id)]


def _like(user, track):
    with nocturne_db.connect() as conn:
        conn.execute("INSERT INTO v1_likes VALUES (?,?,?)", (user, track, f"2026-02-01-{user}-{track}"))


def _likes():
    with nocturne_db.connect() as conn:
        return sorted((r[0], r[1]) for r in conn.execute("SELECT user_id, track_id FROM v1_likes"))


def _play(user, track):
    with nocturne_db.connect() as conn:
        conn.execute("INSERT INTO v1_plays(user_id, track_id, played_at, seconds) VALUES (?,?,?,?)",
                     (user, track, "2026-03-01", 100))


def _totals():
    with nova_db.connect() as lib, nocturne_db.connect() as conn:
        return (lib.execute("SELECT SUM(play_count) FROM tracks").fetchone()[0],
                conn.execute("SELECT COUNT(*) FROM v1_plays").fetchone()[0])


def _dump():
    out = {}
    for name, conn in (("library", nova_db.connect()), ("nocturne", nocturne_db.connect())):
        tables = [r[0] for r in conn.execute("SELECT name FROM sqlite_master WHERE type='table'")]
        for table in tables:
            if "_fts" in table or table.startswith("v1_cleanup"):
                continue
            where = " WHERE key != 'version'" if table == "library_state" else ""
            out[f"{name}.{table}"] = sorted(repr(tuple(r)) for r in conn.execute(f"SELECT * FROM {table}{where}"))
        conn.close()
    return out


@pytest.fixture
async def auth(client, music):
    from nocturne_api.auth import create_account
    create_account("cleaner", "secret-password-1", role="admin")
    r = await client.post("/auth/login", json={"username": "cleaner", "password": "secret-password-1"})
    assert r.status_code == 200
    return {"Authorization": f"Bearer {r.json()['accessToken']}"}


async def _scan(client, auth):
    r = await client.post("/admin/cleanup/scan", headers=auth)
    assert r.status_code == 202, r.text
    job_id = r.json()["jobId"]
    for _ in range(1000):
        job = (await client.get(f"/admin/jobs/{job_id}", headers=auth)).json()
        if job["status"] not in ("queued", "running"):
            assert job["status"] == "done", job
            break
        await asyncio.sleep(0.01)
    return (await client.get("/admin/cleanup", headers=auth)).json()


def _by_track(body, kind="data"):
    return {p["track"]["id"]: p for p in body["items"] if p["kind"] == kind}


async def _apply(client, auth, *items):
    r = await client.post("/admin/cleanup/apply", headers=auth, json={"items": list(items)})
    assert r.status_code == 200, r.text
    return r.json()


async def _undo(client, auth, **body):
    r = await client.post("/admin/cleanup/undo", headers=auth, json=body)
    assert r.status_code == 200, r.text
    return r.json()


async def _history(client, auth, **params):
    r = await client.get("/admin/cleanup/history", headers=auth, params=params)
    assert r.status_code == 200, r.text
    return r.json()


# ---------------------------------------------------------------------------
# Proposals
# ---------------------------------------------------------------------------

async def test_data_proposals(client, auth, music, store, spotify_calls):
    _add(music, "video", "Night Drive (Video Oficial)", album=None, official=False)
    store.add("Night Drive", ["Band"], album="Roads")
    _add(music, "noartist", "Lonely Star", artist=None)
    store.add("Lonely Star", ["Nova"])
    _add(music, "spot", "old name", album="old name")
    _spotify("spot", "New Name", ["Band", "Guest"], album="Fresh")
    _add(music, "inalbum", "Hit", album="Record")
    _spotify("inalbum", "Hit", ["Band"], album="Hit")  # its single: the song stays in its album
    _add(music, "same", "Fine (Video)", artist="Band", album="Record")
    _spotify("same", "Fine (Video)", ["Band"])
    _add(music, "clean", "All Good")
    _add(music, "wrong", "Obscure Thing (Official Video)")
    store.add("Obscure Thing", ["Somebody Else"], duration=900)  # rejected by cover_art.decide
    _add(music, "remix", "Band - Waves (Remix) (Video Oficial)", album=None)
    store.add("Waves", ["Band"], album="Sea")
    _add(music, "lyrics", "Deep Blue prod. someone", album=None)
    with nocturne_db.connect() as conn:
        conn.execute("INSERT INTO v1_lyrics_lookup_meta VALUES (?,?,?,?,?,?,?,?)",
                     ("lyrics", "Deep Blue", "Band, Friend", "Ocean", None, "x", 0.95, "2026-01-01"))

    body = await _scan(client, auth)
    data = _by_track(body)
    assert set(data) == {"video", "noartist", "spot", "wrong", "remix", "lyrics"}
    assert data["video"]["source"] == "deezer"
    assert data["video"]["before"]["title"] == "Night Drive (Video Oficial)"
    assert data["video"]["after"] == {"title": "Night Drive", "artist": "Band", "album": "Roads",
                                      "coverUrl": store.candidates[0].art_url_max}
    assert data["noartist"]["after"]["artist"] == "Nova"
    assert (data["spot"]["source"], data["spot"]["confidence"]) == ("spotify", 1.0)
    assert data["spot"]["after"] == {"title": "New Name", "artist": "Band, Guest", "album": "Fresh"}
    assert (data["wrong"]["source"], data["wrong"]["confidence"]) == ("local", 0.4)
    assert data["wrong"]["after"]["title"] == "Obscure Thing"
    assert data["remix"]["after"]["title"] == "Waves (Remix)"
    assert data["lyrics"]["after"] == {"title": "Deep Blue", "artist": "Band, Friend", "album": "Ocean"}
    confidences = [p["confidence"] for p in body["items"]]
    assert confidences == sorted(confidences, reverse=True)
    assert body["scan"]["running"] is False and body["scan"]["finishedAt"]
    assert body["scan"]["done"] == body["scan"]["total"] == 9
    assert spotify_calls == []


async def test_a_match_takes_nobody_away_nor_the_song_out_of_its_album(client, auth, music, store):
    def add(track_id, title, artist, found, by, album=None):
        _add(music, track_id, title, artist=artist, album=album)
        store.add(found, by, album=f"{found} EP")

    # Deezer's search only gives the main artist; the title, or a list of artists, names the others.
    add("title", "BHAVI x DUKI x MILO J - Aerobico (Video Oficial)", "bhaviboi", "Aerobico", ["Bhavi"])
    add("feat", "Trap Capos, Noriel - Diablita (Cover Audio) ft. Anuel AA", "Noriel", "Diablita", ["Trap Capos"])
    add("list", "👹 YO SOY EL RMX 👹", "CALLEJERO FINO, DUKI", "YO SOY EL RMX", ["Callejero Fino"])
    add("second", "DUKI x Leby - No me Llores (Video)", "Duki", "No Me Llores", ["Leby", "Kcho beats"])
    # The title the other way round, and a channel as the artist: only the match knows who sings.
    add("turned", 'Te Dejas - Ozuna & Juanka "El Problematik" (Video)', "NazzaTV", "Te Dejas", ["Ozuna"])
    add("channel", "Fuente de los Deseos", "uploader9", "Fuente de los Deseos", ["Trueno"])
    add("album", "Band - Harbour (Official Video)", "Band", "Harbour", ["Band"], album="Coast")
    # The shop's name for an artist that the library already has.
    add("known", 'Marelito - "REPETIR" (Video Oficial)', None, "REPETIR", ["Marelito 22"])
    _add(music, "other", "Salon", artist="Marelito, Duki, Milo J")

    data = {i: (p["source"], *(p["after"][k] for k in ("title", "artist", "album")))
            for i, p in _by_track(await _scan(client, auth)).items()}
    assert data == {
        "title": ("deezer", "Aerobico", "Bhavi, Duki, Milo J", "Aerobico EP"),
        "feat": ("deezer", "Diablita", "Trap Capos, Noriel, Anuel AA", "Diablita EP"),
        "list": ("deezer", "YO SOY EL RMX", "Callejero Fino, Duki", "YO SOY EL RMX EP"),
        "second": ("deezer", "No Me Llores", "Duki, Leby, Kcho beats", "No Me Llores EP"),
        "turned": ("deezer", "Te Dejas", "Ozuna, Juanka El Problematik", "Te Dejas EP"),
        "channel": ("deezer", "Fuente de los Deseos", "Trueno", "Fuente de los Deseos EP"),
        "album": ("deezer", "Harbour", "Band", "Coast"),
        "known": ("deezer", "REPETIR", "Marelito", "REPETIR EP"),
    }


async def test_without_a_match_the_title_is_read_with_what_the_library_knows(client, auth, music, store):
    _add(music, "other", "Salon", artist="Marelito, Bhavi")
    for track_id, title, artist in (
            ("turned", "Buenas - Marelito (UNRELEASED)", None),
            ("channel", "BHAVI x Neo - OCASO (Video)", "bhaviboi"),
            ("alone", "Estrellas Fugaces (Audio)", "ROA")):
        _add(music, track_id, title, artist=artist, album=None)
    data = {i: (p["source"], p["after"]["title"], p["after"]["artist"])
            for i, p in _by_track(await _scan(client, auth)).items()}
    assert data == {"turned": ("local", "Buenas", "Marelito"), "channel": ("local", "OCASO", "Bhavi, Neo"),
                    "alone": ("local", "Estrellas Fugaces", "ROA")}


async def test_another_version_is_not_the_song(client, auth, music, store):
    _add(music, "judas", "Lady Gaga - Judas (Official Music Video)", artist="Lady Gaga", album=None, official=False)
    store.add("Judas (Chris Lake Remix)", ["Lady Gaga"], album="Judas (Remix) Pt. 2")
    proposal = _by_track(await _scan(client, auth))["judas"]
    assert proposal["source"] == "local"
    assert proposal["after"] == {"title": "Judas", "artist": "Lady Gaga", "album": None}


@pytest.mark.parametrize("new, old, expected", [
    ("Song", "Song (Official Live Video)", "Song (Live)"),
    ("Song", "Song - En Vivo", "Song (En Vivo)"),
    ("Song", "Song (Tiesto Remix) [Video]", "Song (Tiesto Remix)"),
    ("Song - Remix", "Song (Remix)", "Song - Remix"),
])
def test_keep_versions(new, old, expected):
    assert cleanup.keep_versions(new, old) == expected


async def test_cover_proposals(client, auth, music, store, spotify_calls):
    _add(music, "stored", "Stored", official=False)
    _spotify("stored", "Stored", ["Band"], image="https://i.scdn.co/image/abc")
    _add(music, "searched", "Searched", official=False)
    store.add("Searched", ["Band"])
    _add(music, "nothing", "Nothing", official=False)
    covers = _by_track(await _scan(client, auth), "cover")
    assert set(covers) == {"stored", "searched"}
    assert covers["stored"]["after"] == {"coverUrl": "https://i.scdn.co/image/abc"}
    assert "before" not in covers["stored"]

    result = await _apply(client, auth, {"id": covers["searched"]["id"]})
    assert result["applied"] == [covers["searched"]["id"]]
    assert _row("searched")["cover_path"] == ca.official_cover_path("searched")
    await _undo(client, auth, batchId=result["batchId"])
    assert _row("searched")["cover_path"] is None
    assert spotify_calls == []


async def test_duplicates_and_which_one_is_kept(client, auth, music, store):
    _add(music, "a1", "Twin", artist="Band", duration=200)
    _add(music, "a2", "Twin (Video Oficial)", artist="Band", duration=202, size=5000)
    _add(music, "far", "Twin", artist="Band", duration=222)
    _add(music, "remix", "Twin (Remix)", artist="Band", duration=200)
    _add(music, "i1", "One name", artist="X")
    _add(music, "i2", "Other name", artist="Y", ext="flac")
    _spotify("i1", "One name", ["X"], isrc="ES0000000001")
    _spotify("i2", "Other name", ["Y"], isrc="es0000000001")
    _add(music, "f1", "Format", size=9000)
    _add(music, "f2", "Format", ext="flac")
    _add(music, "p1", "Plays", added="2025-01-01")
    _add(music, "p2", "Plays", plays=3)
    _add(music, "o1", "Older")
    _add(music, "o2", "Older", added="2025-01-01")

    groups = [p for p in (await _scan(client, auth))["items"] if p["kind"] == "duplicate"]
    got = {p["keep"]: ([t["id"] for t in p["tracks"]], p["confidence"], p["source"]) for p in groups}
    assert got == {
        "a2": (["a2", "a1"], 0.8, "title"),          # more bytes per second
        "i2": (["i2", "i1"], 1.0, "isrc"),           # both on Spotify: the lossless one
        "f2": (["f2", "f1"], 0.8, "title"),          # lossless before bigger
        "p2": (["p2", "p1"], 0.8, "title"),          # more plays
        "o2": (["o2", "o1"], 0.8, "title"),          # the oldest
    }


# ---------------------------------------------------------------------------
# Merging and undoing
# ---------------------------------------------------------------------------

def _library_of_duplicates(music):
    _add(music, "keep", "Twin", size=5000, plays=2, last_played="2026-03-01")
    _add(music, "drop", "Twin", plays=5, last_played="2026-04-01")
    _add(music, "other", "Else")
    _playlist("only-keep", "keep", "other")
    _playlist("only-drop", "other", "drop", "other", "drop")
    _playlist("both", "drop", "keep", "other")
    _playlist("both-end", "keep", "other", "drop")
    _like("ann", "keep")
    _like("bob", "drop")
    _like("eve", "keep")
    _like("eve", "drop")
    for user, track in (("ann", "keep"), ("bob", "drop"), ("eve", "drop")):
        _play(user, track)
    _spotify("drop", "Twin", ["Band"])
    with nocturne_db.connect() as conn:
        conn.execute("INSERT INTO v1_yt_map VALUES ('vid', 'drop', '2026-01-01')")


async def _duplicate(client, auth):
    return next(p for p in (await _scan(client, auth))["items"] if p["kind"] == "duplicate")


async def test_merge_and_undo(client, auth, music, store):
    _library_of_duplicates(music)
    proposal = await _duplicate(client, auth)
    assert proposal["keep"] == "drop"  # it has the Spotify id
    assert {t["id"]: (t["likes"], t["playlists"]) for t in proposal["tracks"]} == {"keep": (2, 3), "drop": (2, 3)}
    before, totals = _dump(), _totals()

    result = await _apply(client, auth, {"id": proposal["id"], "keep": "keep"})
    assert result == {"batchId": result["batchId"], "applied": [proposal["id"]], "stale": [], "failed": []}
    assert _row("drop") is None and nova_db.get_hidden_track("drop")
    assert list((music[0] / ".backups").glob("auto-*"))
    assert (_row("keep")["play_count"], _row("keep")["last_played"]) == (7, "2026-04-01")
    assert _list("only-keep") == ["keep", "other"]
    assert _list("only-drop") == ["other", "keep", "other", "keep"]
    assert _list("both") == ["keep", "other"] and _list("both-end") == ["keep", "other"]
    assert _likes() == [("ann", "keep"), ("bob", "keep"), ("eve", "keep")]
    assert _totals() == totals
    with nocturne_db.connect() as conn:
        assert {r[0] for r in conn.execute("SELECT track_id FROM v1_plays")} == {"keep"}
        assert conn.execute("SELECT track_id FROM v1_yt_map").fetchone()[0] == "keep"
        assert conn.execute("SELECT track_id FROM v1_spotify_track_map").fetchone()[0] == "keep"

    change = (await _history(client, auth))["items"][0]
    assert change["kind"] == "duplicate" and change["state"] == "applied" and change["by"] == "cleaner"
    assert [t["id"] for t in change["tracks"]] == ["keep", "drop"]
    assert await _undo(client, auth, ids=[change["id"]]) == {"undone": [change["id"]], "failed": []}
    assert _dump() == before and _totals() == totals
    assert await _undo(client, auth, ids=[change["id"]]) == {"undone": [], "failed": []}
    assert _dump() == before


async def test_undo_leaves_what_changed_since(client, auth, music, store):
    _library_of_duplicates(music)
    proposal = await _duplicate(client, auth)
    result = await _apply(client, auth, {"id": proposal["id"], "keep": "keep"})
    with nova_db.connect() as lib:
        lib.execute("DELETE FROM playlist_tracks WHERE entry_id='only-drop-1'")
        lib.execute("UPDATE tracks SET play_count=play_count+1, last_played='2026-05-01' WHERE id='keep'")
    with nocturne_db.connect() as conn:
        conn.execute("DELETE FROM v1_likes WHERE user_id='bob'")

    assert len((await _undo(client, auth, batchId=result["batchId"]))["undone"]) == 1
    assert _list("only-drop") == ["other", "other", "drop"]
    assert ("bob", "drop") not in _likes() and ("bob", "keep") not in _likes()
    assert (_row("keep")["play_count"], _row("keep")["last_played"]) == (3, "2026-05-01")
    assert _row("drop")["play_count"] == 5


async def test_failure_between_the_two_databases_changes_nothing(client, auth, music, store, monkeypatch):
    _library_of_duplicates(music)
    proposal = await _duplicate(client, auth)
    before = _dump()

    def boom(_journal):
        raise RuntimeError("disk full")

    monkeypatch.setattr(cleanup, "_merge_accounts", boom)
    result = await _apply(client, auth, {"id": proposal["id"]})
    assert result["applied"] == [] and result["failed"] == [{"id": proposal["id"], "message": "disk full"}]
    assert _dump() == before
    assert (await _history(client, auth))["total"] == 0


@pytest.mark.parametrize("half", [False, True])
async def test_interrupted_change_is_undone_at_start(client, auth, music, store, half):
    _library_of_duplicates(music)
    proposal = await _duplicate(client, auth)
    before = _dump()
    await _apply(client, auth, {"id": proposal["id"], "keep": "keep"})
    with nocturne_db.connect() as conn:
        journal = json.loads(conn.execute("SELECT journal FROM v1_cleanup_changes").fetchone()[0])
        conn.execute("UPDATE v1_cleanup_changes SET state='applying'")
    if half:  # cut short before the second database
        cleanup._unmerge_accounts(journal)
    assert cleanup.recover_interrupted() == 1
    assert _dump() == before
    assert (await _history(client, auth))["items"][0]["state"] == "undone"
    assert cleanup.recover_interrupted() == 0


async def test_a_failing_cover_rolls_the_data_back_and_the_rest_goes_on(client, auth, music, store, monkeypatch):
    _add(music, "bad", "Night Drive (Video Oficial)", official=False)
    store.add("Night Drive", ["Band"])
    _add(music, "good", "Sunrise (Video Oficial)")
    store.add("Sunrise", ["Band"])
    data = _by_track(await _scan(client, auth))

    def broken(url, min_px=0):
        raise ValueError("HTTP 404")

    monkeypatch.setattr(ca, "fetch_cover_bytes", broken)
    result = await _apply(client, auth, {"id": data["bad"]["id"]}, {"id": data["good"]["id"]})
    assert result["applied"] == [data["good"]["id"]]
    assert result["failed"] == [{"id": data["bad"]["id"], "message": "HTTP 404"}]
    assert _row("bad")["title"] == "Night Drive (Video Oficial)"
    assert _row("good")["title"] == "Sunrise"


async def test_stale_ignore_and_history(client, auth, music, store):
    _add(music, "v", "Night Drive (Video Oficial)")
    store.add("Night Drive", ["Band"])
    proposal = _by_track(await _scan(client, auth))["v"]
    with nova_db.connect() as lib:
        lib.execute("UPDATE tracks SET album='Edited' WHERE id='v'")
    assert (await _apply(client, auth, {"id": proposal["id"]}))["stale"] == [proposal["id"]]
    assert _row("v")["title"] == "Night Drive (Video Oficial)"

    proposal = _by_track(await _scan(client, auth))["v"]
    r = await client.post("/admin/cleanup/ignore", headers=auth, json={"ids": [proposal["id"]]})
    assert r.status_code == 204
    assert (await _scan(client, auth))["items"] == []
    assert (await _apply(client, auth, {"id": proposal["id"]}))["failed"]
    with nova_db.connect() as lib:
        lib.execute("UPDATE tracks SET album='Another' WHERE id='v'")
    proposal = _by_track(await _scan(client, auth))["v"]

    result = await _apply(client, auth, {"id": proposal["id"], "after": {"title": " Mine ", "album": ""}})
    assert result["applied"] == [proposal["id"]]
    assert (_row("v")["title"], _row("v")["artist"], _row("v")["album"]) == ("Mine", "Band", None)
    assert (await client.get("/admin/cleanup", headers=auth)).json()["items"] == []
    first = (await _history(client, auth))["items"][0]
    assert first["before"] == {"title": "Night Drive (Video Oficial)", "artist": "Band", "album": "Another"}
    assert first["after"] == {"title": "Mine", "artist": "Band", "album": None}


async def test_changed_songs_drop_their_suggestion_and_gone_accounts_have_no_name(client, auth, music, store):
    _add(music, "v", "Night Drive (Video Oficial)")
    store.add("Night Drive", ["Band"])
    proposal = _by_track(await _scan(client, auth))["v"]
    with nova_db.connect() as lib:
        lib.execute("UPDATE tracks SET album='Edited' WHERE id='v'")
    assert (await client.get("/admin/cleanup", headers=auth)).json()["items"] == []
    assert (await _apply(client, auth, {"id": proposal["id"]}))["stale"] == [proposal["id"]]
    assert (await _apply(client, auth, {"id": proposal["id"]}))["failed"]  # deleted

    cleanup.edit("v", {"title": "Mine"}, "no-such-account")
    assert (await _history(client, auth))["items"][0]["by"] is None


def _copies(music):
    return len(list((music[0] / ".backups").glob("auto-*")))


async def test_one_batch_makes_one_backup(client, auth, music, store):
    from nocturne_api.auth import create_account
    for track in ("a", "b"):
        _add(music, track, f"{track.upper()} Drive (Video Oficial)")
        store.add(f"{track.upper()} Drive", ["Band"])
    found = _by_track(await _scan(client, auth))

    async def send(headers, item, **extra):
        return await client.post("/admin/cleanup/apply", headers=headers, json={"items": [item], **extra})

    nothing = (await send(auth, {"id": "gone"})).json()
    batch = nothing["batchId"]
    assert nothing["applied"] == [] and _copies(music) == 1
    for track in ("a", "b"):
        body = (await send(auth, {"id": found[track]["id"]}, batchId=batch)).json()
        assert (body["batchId"], body["applied"]) == (batch, [found[track]["id"]])
    assert _copies(music) == 1

    create_account("cleaner-two", "secret-password-3", role="admin")
    token = await client.post("/auth/login", json={"username": "cleaner-two", "password": "secret-password-3"})
    other = {"Authorization": f"Bearer {token.json()['accessToken']}"}
    owner, start = cleanup._batches[batch]
    for headers, value in ((other, batch), (auth, "cb_unknown"), (auth, "")):
        r = await send(headers, {"id": "x"}, batchId=value)
        assert r.status_code == 400 and r.json()["code"] == "bad_request", value
    cleanup._batches[batch] = (owner, start - cleanup._BATCH_OPEN_S)
    assert (await send(auth, {"id": "x"}, batchId=batch)).status_code == 400
    assert len((await _undo(client, auth, batchId=batch))["undone"]) == 2


async def test_manual_edits_share_the_periodic_backup(client, auth, music, store):
    _add(music, "m", "First")
    for title in ("Second", "Third"):
        assert (await client.patch("/admin/tracks/m", headers=auth, json={"title": title})).status_code == 200
    assert _copies(music) == 1
    assert (await _history(client, auth))["total"] == 2


# ---------------------------------------------------------------------------
# Manual edit
# ---------------------------------------------------------------------------

async def test_manual_edit_names_its_change_so_it_can_be_undone(client, auth, music, store):
    _add(music, "m", "First", album="Record")
    edited = (await client.patch("/admin/tracks/m", headers=auth, json={"title": "Second", "album": "Other"})).json()
    unchanged = (await client.patch("/admin/tracks/m", headers=auth, json={"title": "Second"})).json()
    assert unchanged["changeId"] is None and edited["changeId"]

    assert (await _undo(client, auth, ids=[edited["changeId"]]))["undone"] == [edited["changeId"]]
    assert (_row("m")["title"], _row("m")["artist"], _row("m")["album"]) == ("First", "Band", "Record")
    history = (await _history(client, auth))["items"]
    assert [(c["id"], c["state"]) for c in history] == [(edited["changeId"], "undone")]


async def test_manual_edit_and_undo_order(client, auth, music, store):
    _add(music, "m", "First", album="Record")
    r = await client.patch("/admin/tracks/m", headers=auth, json={"title": "Second", "artist": "", "album": " "})
    assert r.status_code == 200, r.text
    assert r.json()["title"] == "Second" and r.json()["album"] is None and "lyricsStatus" in r.json()
    assert (_row("m")["artist"], _row("m")["album"]) == (None, None)
    await client.patch("/admin/tracks/m", headers=auth, json={"title": "Third"})
    await client.patch("/admin/tracks/m", headers=auth, json={"title": "Third"})  # nothing new

    page = await _history(client, auth, limit=1, offset=1)
    assert page["total"] == 2 and page["items"][0]["after"]["title"] == "Second"
    newest, oldest = [c["id"] for c in (await _history(client, auth))["items"]]
    failed = await _undo(client, auth, ids=[oldest])
    assert failed["undone"] == [] and failed["failed"][0]["id"] == oldest
    assert _row("m")["title"] == "Third"
    assert (await _undo(client, auth, ids=[oldest, newest, "nope"]))["undone"] == [newest, oldest]
    assert (_row("m")["title"], _row("m")["artist"], _row("m")["album"]) == ("First", "Band", "Record")


async def test_limits_permissions_and_conflicts(client, auth, music, store):
    from nocturne_api import backups
    from nocturne_api.auth import create_account
    _add(music, "m", "Song")
    for body in ({"title": ""}, {"title": "  "}, {"title": None}, {"title": "x" * 301}, {"artist": "x" * 301}):
        assert (await client.patch("/admin/tracks/m", headers=auth, json=body)).status_code == 400, body
    assert (await client.patch("/admin/tracks/none", headers=auth, json={"title": "a"})).status_code == 404
    for items in ([], [{"id": "x"}] * 51):
        r = await client.post("/admin/cleanup/apply", headers=auth, json={"items": items})
        assert r.status_code == 400
    assert (await client.post("/admin/cleanup/undo", headers=auth, json={})).status_code == 400

    create_account("listener", "secret-password-2", role="user")
    token = (await client.post("/auth/login", json={"username": "listener", "password": "secret-password-2"}))
    user = {"Authorization": f"Bearer {token.json()['accessToken']}"}
    calls = [("post", "/admin/cleanup/scan", None), ("get", "/admin/cleanup", None),
             ("post", "/admin/cleanup/apply", {"items": [{"id": "x"}]}),
             ("post", "/admin/cleanup/ignore", {"ids": []}), ("get", "/admin/cleanup/history", None),
             ("post", "/admin/cleanup/undo", {"ids": ["x"]}), ("patch", "/admin/tracks/m", {"title": "a"})]
    for method, url, body in calls:
        r = await client.request(method, url, headers=user, json=body)
        assert r.status_code == 403, url

    assert cleanup.begin_scan()
    try:
        r = await client.post("/admin/cleanup/scan", headers=auth)
        assert r.status_code == 409 and r.json()["code"] == "conflict"
        assert (await client.get("/admin/cleanup", headers=auth)).json()["scan"]["running"] is True
    finally:
        cleanup.end_scan()

    assert backups.begin_restore()
    try:
        for method, url, body in (calls[2], calls[5], calls[6]):
            assert (await client.request(method, url, headers=auth, json=body)).status_code == 409, url
    finally:
        backups.end_restore()
    assert (await client.get("/info")).json()["capabilities"]["cleanup"] is True
