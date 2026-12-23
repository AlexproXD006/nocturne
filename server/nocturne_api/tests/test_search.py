"""GET /v1/search: words in any order, accents and typos forgiven, best first."""
from __future__ import annotations

import json
import time
from pathlib import Path

import pytest

import database as nova_db
from nocturne_api import search_index
from nocturne_api.ids import album_id, artist_id
from nocturne_api.search_index import Doc, Index, fold

CASES = json.loads((Path(__file__).parent / "data" / "search_cases.json").read_text(encoding="utf-8"))


def _docs(tracks: list[dict]) -> list[Doc]:
    return [Doc("track", t["id"], t["title"], tuple(t["artists"]), t["album"]) for t in tracks]


@pytest.fixture(scope="module")
def shared_index() -> Index:
    return Index(_docs(CASES["tracks"]))


@pytest.mark.parametrize("case", CASES["cases"], ids=lambda c: c["q"])
def test_shared_cases(shared_index, case):
    found = [h.doc.id for h in shared_index.search(case["q"]) or shared_index.search(case["q"], allow_miss=True)]
    if case.get("none"):
        assert found == []
    elif "first" in case:
        assert found[:1] == [case["first"]], found[:5]
    else:
        assert case["top3"] in found[:3], found[:5]


def test_fold():
    assert fold("DeBÍ TiRAR MáS FOToS") == "debi tirar mas fotos"
    assert fold("A$AP") == "asap"
    assert fold("Don't  «stop» — now_!") == "dont stop now"
    assert fold("@b €uro Straße ´s") == "ab euro strasse s"
    assert fold(None) == ""


def test_an_artist_with_loose_letters_is_the_top_result():
    index = Index([Doc("track", "t1", "Dark Crow", ("Man",)), Doc("track", "t2", "Basura", ("C.R.O",)),
                   Doc("artist", "a1", "C.R.O"), Doc("artist", "a2", "YSY A"), Doc("track", "t3", "Mi Amor", ("Ana",))])
    assert [(h.doc.id, h.full_name) for h in index.search("cro")] == [("a1", True), ("t2", False), ("t1", False)]
    assert [(h.doc.id, h.full_name) for h in index.search("ysya")] == [("a2", True)]
    assert index.search("mia") == []  # two whole words are not one


def test_2500_songs_are_fast():
    docs = [Doc("track", f"p{i}", f"Canción número {i} de la noche {i * 7 % 997}",
                (f"Artista {i % 300}", f"Invitada {i % 41}"), f"Álbum {i % 250}") for i in range(2500)]
    started = time.perf_counter()
    index = Index(docs)
    built = (time.perf_counter() - started) * 1000
    worst = 0.0
    for query in ("cancion noche", "artista 12 numero", "cancoin nmuero", "cancionnumero", "a"):
        times = []
        for _ in range(5):
            started = time.perf_counter()
            assert index.search(query)
            times.append((time.perf_counter() - started) * 1000)
        worst = max(worst, min(times))
    print(f"\nindex built in {built:.1f} ms, slowest query {worst:.1f} ms (best of 5)")
    assert built < 300
    assert worst < 50


# ---------------------------------------------------------------------------
# Through the API
# ---------------------------------------------------------------------------

SONGS = [
    ("srch-1", "Marejada", "Ola Brava", "Costa Norte"),
    ("srch-2", "Marejada Nocturna", "Ola Brava, Vela Gris", "Costa Norte"),
    ("srch-3", "Faro Viejo", "Vela Gris", "Puerto Sur"),
]


def _insert(tid: str, title: str, artist: str, album: str) -> None:
    with nova_db.connect() as conn:
        conn.execute("INSERT INTO tracks(id, title, artist, album, duration) VALUES (?,?,?,?,?)",
                     (tid, title, artist, album, 100))


def _delete(*ids: str) -> None:
    with nova_db.connect() as conn:
        conn.executemany("DELETE FROM tracks WHERE id=?", [(i,) for i in ids])


@pytest.fixture
def songs():
    for song in SONGS:
        _insert(*song)
    yield
    _delete(*[s[0] for s in SONGS])


def _auth(token: str) -> dict:
    return {"Authorization": f"Bearer {token}"}


async def _search(client, token: str, q: str, **params) -> dict:
    resp = await client.get("/search", params={"q": q, **params}, headers=_auth(token))
    assert resp.status_code == 200, resp.text
    return resp.json()


async def test_groups_and_top(client, user_token, songs):
    body = await _search(client, user_token, "marejada")
    assert [t["id"] for t in body["tracks"]] == ["srch-1", "srch-2"]
    assert body["top"] == {"kind": "track", "id": "srch-1"}
    assert [a["name"] for a in body["artists"]] == ["Ola Brava", "Vela Gris"]

    body = await _search(client, user_token, "ola brava")
    assert body["top"] == {"kind": "artist", "id": artist_id("Ola Brava")}
    assert (await _search(client, user_token, "ola brvaa"))["top"]["kind"] == "artist"
    # Half a name does not put the artist above the songs.
    assert (await _search(client, user_token, "brava"))["top"]["kind"] == "track"

    body = await _search(client, user_token, "costa norte")
    assert body["top"] == {"kind": "album", "id": album_id("Costa Norte", "Ola Brava")}
    assert body["albums"][0]["title"] == "Costa Norte" and body["albums"][0]["trackCount"] == 2
    # Albums also come by their artist.
    assert "Puerto Sur" in [a["title"] for a in (await _search(client, user_token, "vela gris"))["albums"]]

    assert len((await _search(client, user_token, "marejada", limit=1))["tracks"]) == 1
    for limit in (0, 51):
        resp = await client.get("/search", params={"q": "a", "limit": limit}, headers=_auth(user_token))
        assert resp.status_code in (400, 422)


async def test_index_follows_the_catalogue(client, user_token, songs):
    assert (await _search(client, user_token, "amanecer lila"))["tracks"] == []
    before = search_index.library_index()
    assert search_index.library_index() is before
    _insert("srch-new", "Amanecer Lila", "Vela Gris", "Puerto Sur")
    try:
        assert [t["id"] for t in (await _search(client, user_token, "amanecer lila"))["tracks"]] == ["srch-new"]
    finally:
        _delete("srch-new")
    assert (await _search(client, user_token, "amanecer lila"))["tracks"] == []


async def test_each_account_has_its_own_plays(client, user_token, admin_token, songs):
    from nocturne_api.db import connect
    me = (await client.get("/me", headers=_auth(admin_token))).json()["id"]
    with connect() as conn:
        conn.executemany("INSERT INTO v1_plays(user_id, track_id, played_at) VALUES (?,?,?)",
                         [(me, "srch-2", f"2026-02-01T00:00:{i:02d}+00:00") for i in range(30)])
    try:
        assert [t["id"] for t in (await _search(client, admin_token, "mare"))["tracks"]] == ["srch-2", "srch-1"]
        assert [t["id"] for t in (await _search(client, user_token, "mare"))["tracks"]] == ["srch-1", "srch-2"]
    finally:
        with connect() as conn:
            conn.execute("DELETE FROM v1_plays WHERE user_id=? AND track_id LIKE 'srch-%'", (me,))


async def test_playlists_of_others_stay_hidden(client, user_token, admin_token):
    from nocturne_api import playlists
    admin = (await client.get("/me", headers=_auth(admin_token))).json()["id"]
    user = (await client.get("/me", headers=_auth(user_token))).json()["id"]
    mine = playlists.create("Verbena privada", user)
    theirs = playlists.create("Verbena ajena", admin)
    try:
        ids = [p if isinstance(p, str) else p["id"] for p in (mine, theirs)]
        body = await _search(client, user_token, "verbena")
        assert [p["id"] for p in body["playlists"]] == ids[:1]
        assert body["top"] == {"kind": "playlist", "id": ids[0]}
        assert body["playlists"][0]["editable"] is True
    finally:
        for p in (mine, theirs):
            playlists.delete(p if isinstance(p, str) else p["id"])


@pytest.mark.parametrize("q", ["!!!", "🎵🔥", "a" * 300, "%", "_", "___", "\"'", "' OR 1=1 --", "a " * 200])
async def test_odd_queries(client, user_token, songs, q):
    body = await _search(client, user_token, q)
    assert isinstance(body["tracks"], list)
    if not fold(q):
        assert body["tracks"] == [] and body["top"] is None
