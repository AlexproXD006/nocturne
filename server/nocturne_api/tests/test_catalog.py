"""The catalogue: whole albums in order, artists, genres and the routes that serve them."""
from __future__ import annotations

import json
import random
import time

import pytest

import database as nova_db
from nocturne_api import autoplay, catalog, ids, names, routes_library
from nocturne_api.db import connect
from nocturne_api.ids import album_id, artist_id


def song(tid: str, title: str, artist: str, album: str, **extra) -> dict:
    return {"id": tid, "title": title, "artist": artist, "album": album, "duration": 100, "cover_path": None,
            "added_at": "2026-01-01T00:00:00+00:00", "play_count": 0, **extra}


def record(rid: int, artist: str, title: str, kind: str = "album", released: str = "2020-05-01",
           total: int = 10, genres: tuple = ()) -> dict:
    return {"id": rid, "artist": artist, "title": title, "type": kind, "released": released,
            "total_tracks": total, "genres": json.dumps(list(genres))}


def found(rid: int, position: int, disc: int = 1, released: str = "2020-05-01", genres: tuple = (),
          explicit=None) -> dict:
    return {"status": "found", "album_id": rid, "disc": disc, "position": position, "explicit": explicit,
            "released": released, "genres": json.dumps(list(genres))}


def build(rows, facts=None, albums=(), metas=None) -> catalog.Catalog:
    return catalog.build(rows, facts or {}, {a["id"]: a for a in albums}, metas or {})


# ── names ────────────────────────────────────────────────────────────────────

@pytest.mark.parametrize("title, base", [
    ("Disco (Deluxe Edition)", "disco"), ("Disco [Remastered 2011]", "disco"), ("Tema - Single", "tema"),
    ("Tema - EP", "tema"), ("Tema - 2011 Remaster", "tema"), ("Tema - Radio Edition", "tema"),
    ("Tema - Single Version", "tema"), ("Disco (Edición Aniversario)", "disco"),
    ("Tema (Remix)", "tema remix"), ("Tema - Live Version", "tema live version"),
    ("Tema (En Vivo)", "tema en vivo"), ("Tema (feat. Otra)", "tema feat otra"),
    ("(Deluxe)", "deluxe"),
])
def test_base_title(title, base):
    assert names.base_title(title) == base


# ── albums ───────────────────────────────────────────────────────────────────

def test_guests_do_not_split_an_album_and_songs_keep_its_order():
    rows = [song("c", "Alba", "Sol Norte, Invitada Tres", "Faro"),
            song("a", "Zumo", "Sol Norte, Invitado Uno", "Faro"),
            song("b", "Mar", "Invitado Dos, Sol Norte", "Faro")]
    facts = {"a": found(1, 1), "b": found(1, 2), "c": found(1, 3)}
    cat = build(rows, facts, [record(1, "Sol Norte", "Faro", total=3, genres=("Pop",))])
    (album,) = cat.albums.values()
    assert album.id == album_id("Faro", "Sol Norte") and album.artists == ("Sol Norte",)
    assert album.songs == ("a", "b", "c")
    assert (album.type, album.year, album.total, album.genres) == ("album", 2020, 3, ("Pop",))
    assert [cat.songs[t].number for t in album.songs] == [1, 2, 3]


def test_two_discs_and_a_song_without_position_goes_last():
    rows = [song("x", "Aaa", "Sol", "Doble"), song("d2", "Bbb", "Sol", "Doble"),
            song("d1b", "Ccc", "Sol", "Doble"), song("d1a", "Ddd", "Sol", "Doble")]
    facts = {"d2": found(1, 1, disc=2), "d1b": found(1, 2), "d1a": found(1, 1)}
    cat = build(rows, facts, [record(1, "Sol", "Doble", total=2)])
    (album,) = cat.albums.values()
    assert album.songs == ("d1a", "d1b", "d2", "x")
    assert album.total is None  # fewer than the songs we have


def test_same_title_by_different_artists_stays_two():
    cat = build([song("1", "Uno", "Ana Mar", "Éxitos"), song("2", "Dos", "Beto Río", "Éxitos")])
    assert sorted(a.artists for a in cat.albums.values()) == [("Ana Mar",), ("Beto Río",)]


@pytest.mark.parametrize("second, count", [("2000-01-01", 2), ("1990-07-01", 1)])
def test_same_title_and_artist_years_apart(second, count):
    rows = [song("1", "Uno", "Sol", "Rojo"), song("2", "Dos", "Sol", "Rojo"), song("3", "Tres", "Sol", "Rojo"),
            song("4", "Cuatro", "Sol", "Rojo")]
    facts = {"1": found(1, 1), "2": found(1, 2), "3": found(2, 1)}
    cat = build(rows, facts, [record(1, "Sol", "Rojo", released="1990-01-01"),
                              record(2, "Sol", "Rojo", released=second)])
    assert len(cat.albums) == count
    # The one with most songs keeps the id, and the unidentified ones.
    main = cat.albums[album_id("Rojo", "Sol")]
    assert "4" in main.songs
    if count == 2:
        assert main.songs == ("1", "2", "4")
        assert cat.albums[album_id("Rojo (2000)", "Sol")].songs == ("3",)


def test_editions_of_one_year_stay_together_when_records_years_apart_do_not():
    rows = [song(str(n), f"T{n}", "Sol", "Rojo") for n in range(1, 9)]
    facts = {"1": found(1, 1), "2": found(1, 2), "3": found(1, 3),   # 1990, the biggest
             "4": found(2, 4),                                       # its 1991 edition
             "5": found(3, 1), "6": found(3, 2),                     # 2010
             "7": found(4, 3)}                                       # 2011: an edition of that one
    years = {1: "1990-01-01", 2: "1991-01-01", 3: "2010-01-01", 4: "2011-01-01"}
    cat = build(rows, facts, [record(n, "Sol", "Rojo", released=day) for n, day in years.items()])
    assert {a: set(cat.albums[a].songs) for a in cat.albums} == {
        album_id("Rojo", "Sol"): {"1", "2", "3", "4", "8"},
        album_id("Rojo (2010)", "Sol"): {"5", "6", "7"}}


def test_titles_made_of_symbols_are_not_joined():
    cat = build([song("1", "Uno", "Sol", "÷"), song("2", "Dos", "Sol", "=")])
    assert len(cat.albums) == 2


def test_same_spotify_cover_joins_without_deezer():
    rows = [song("1", "Uno", "Ana", "Mezcla"), song("2", "Dos", "Beto", "Mezcla")]

    def metas(second_image: str, second_album: str = "Mezcla") -> dict:
        return {"1": {"artists": ["Ana"], "album": "Mezcla", "image": "https://i.example/abc123"},
                "2": {"artists": ["Beto"], "album": second_album, "image": second_image}}

    assert len(build(rows, metas=metas("https://i.example/abc123")).albums) == 1
    assert len(build(rows, metas=metas("https://i.example/zzz999")).albums) == 2
    assert len(build(rows, metas=metas("https://i.example/abc123", "Otro")).albums) == 2


def test_without_any_data_albums_are_as_before():
    cat = build([song("1", "Faro", "Sol, Invitado", "Faro"), song("2", "Uno", "Ana", "Disco"),
                 song("3", "Dos", "Ana", "Disco"), song("4", "Suelta", "Ana", "")])
    assert set(cat.albums) == {album_id("Faro", "Sol"), album_id("Disco", "Ana")}
    single = cat.albums[album_id("Faro", "Sol")]
    assert (single.type, single.year, single.total, single.genres) == ("single", None, None, ())
    assert cat.albums[album_id("Disco", "Ana")].type is None
    assert cat.songs["4"].album_id is None and cat.songs["1"].number is None


def test_a_group_deezer_does_not_know_joins_the_artist_who_sings_in_it():
    rows = [song("1", "Uno", "Sol", "Faro"), song("2", "Dos", "Otra, Sol", "Faro")]
    cat = build(rows, {"1": found(1, 1)}, [record(1, "Sol", "Faro")])
    (album,) = cat.albums.values()
    assert album.artists == ("Sol",) and album.songs == ("1", "2")


def test_compilations_of_various_artists():
    rows = [song("1", "Uno", "Ana", "Verano"), song("2", "Dos", "Beto", "Verano")]
    cat = build(rows, {"1": found(1, 1), "2": found(1, 2)},
                [record(1, "Various Artists", "Verano", kind="compilation")])
    (album,) = cat.albums.values()
    assert album.artists == ("Various Artists",) and album.type == "compilation"
    various = cat.artists[artist_id("Various Artists")]
    assert (various.songs, various.albums) == ((), (album.id,))


def test_old_ids_open_the_whole_album_and_the_whole_name():
    rows = [song("1", "Uno", "Sol", "Faro"), song("2", "Dos", "Invitado, Sol", "Faro"),
            song("3", "Tres", "Tyler, The Creator", "Flor")]
    metas = {"3": {"artists": ["Tyler, The Creator"], "album": "Flor", "image": None}}
    cat = build(rows, {"1": found(1, 1), "2": found(1, 2)}, [record(1, "Sol", "Faro")], metas)
    assert cat.album(album_id("Faro", "Invitado")).songs == ("1", "2")
    assert cat.artist(artist_id("Tyler")).name == "Tyler, The Creator"
    assert cat.artist(artist_id("The Creator")).songs == ("3",)
    assert cat.album(album_id("Flor", "Tyler")).id == album_id("Flor", "Tyler, The Creator")
    assert cat.album("al_nope") is None and cat.artist("ar_nope") is None
    # A chunk that is an artist of its own stays one.
    cat = build(rows + [song("4", "Cuatro", "Tyler", "")], metas=metas)
    assert cat.artist(artist_id("Tyler")).songs == ("4",)


def test_every_song_with_an_album_is_in_exactly_one():
    rng = random.Random(5)
    artists = ["Ana", "Beto", "Caro", "Dani"]
    rows = [song(f"{i:03d}", f"T{rng.randrange(30)}", ", ".join(rng.sample(artists, rng.choice([1, 2, 3]))),
                 rng.choice(["Uno", "uno", "Dos", "Tres", "", None])) for i in range(300)]
    facts = {r["id"]: found(rng.randrange(1, 5), rng.randrange(1, 9))
             for r in rows if rng.random() < 0.5}
    cat = build(rows, facts, [record(n, rng.choice(artists), "Uno", released=f"{1980 + n * 5}-01-01")
                              for n in range(1, 5)])
    placed = [t for album in cat.albums.values() for t in album.songs]
    assert sorted(placed) == sorted(r["id"] for r in rows if r["album"])
    for r in rows:
        key = cat.songs[r["id"]].album_id
        assert (r["id"] in cat.albums[key].songs) if r["album"] else key is None


def test_artists_their_albums_and_the_ones_they_appear_on():
    rows = [song("1", "B", "Sol", "Viejo", play_count=1), song("2", "A", "Sol", "Nuevo", play_count=1),
            song("3", "C", "Sol", "Sin año", play_count=9), song("4", "D", "Ana, Sol", "Ajeno")]
    facts = {"1": found(1, 1, released="2001-01-01"), "2": found(2, 1, released="2010-01-01")}
    cat = build(rows, facts, [record(1, "Sol", "Viejo", released="2001-01-01"),
                              record(2, "Sol", "Nuevo", released="2010-01-01")])
    sol = cat.artists[artist_id("Sol")]
    assert [cat.albums[a].title for a in sol.albums] == ["Nuevo", "Viejo", "Sin año"]
    assert [cat.albums[a].title for a in sol.appears_on] == ["Ajeno"]
    assert sol.songs == ("3", "2", "1", "4")


def test_genres_of_songs_without_them_come_from_their_artist():
    rows = [song(str(i), f"T{i}", "Sol", "") for i in range(1, 6)] + [song("9", "Z", "Ana", "")]
    genre = lambda *g: {"status": "none", "genres": json.dumps(list(g))}  # noqa: E731
    cat = build(rows, {"1": genre("Pop", "Rock"), "2": genre("Pop"), "3": genre("Latin")})
    assert cat.songs["4"].genres == ("Pop",)
    assert cat.songs["3"].genres == ("Latin",)  # their own come first
    assert cat.songs["9"].genres == ()
    assert cat.genres == {"Pop": 4, "Rock": 1, "Latin": 1}


def test_scoring_uses_album_id_and_any_shared_genre():
    def row(tid: str, **extra) -> dict:
        return {"id": tid, "artist": tid, "artists": [tid], "album": "Faro", **extra}

    seed = row("s", album_id="al_1", genres=["Pop", "Latin"])
    same = autoplay.score_track(seed, row("c", album_id="al_1", genres=[]))
    namesake = autoplay.score_track(seed, row("c", album_id="al_2", genres=[]))
    assert same - namesake == pytest.approx(2.0)
    genre = autoplay.score_track(seed, row("c", album_id="al_2", genres=["latin", "Rap"]))
    assert genre - namesake == pytest.approx(2.0)
    assert autoplay.primary_artist({"artist": "Tyler, The Creator", "artists": ["Tyler, The Creator"]}) \
        == "tyler, the creator"


def test_building_a_big_catalogue_is_fast():
    rng = random.Random(3)
    rows = [song(f"{i:05d}", f"Canción {rng.randrange(100000)}", f"Grupo {i % 900}, Invitado {i % 50}",
                 f"Disco {i % 1200}") for i in range(2500)]
    facts = {r["id"]: found(i % 1200, i % 12, genres=("Pop",)) for i, r in enumerate(rows)}
    albums = [record(n, f"Grupo {n % 900}", f"Disco {n}") for n in range(1200)]
    times = []
    for _ in range(3):
        names.fold.cache_clear()
        names.base_title.cache_clear()
        start = time.perf_counter()
        cat = build(rows, facts, albums)
        times.append((time.perf_counter() - start) * 1000)
    print(f"\n{min(times):8.1f} ms (< 250)  catalogue of {len(rows)} songs")
    assert len(cat.songs) == 2500 and min(times) < 250


# ── routes ───────────────────────────────────────────────────────────────────

ROWS = [
    ("cat-1", "Zumo de luna", "Grupo Catálogo, Invitada Catálogo", "Catálogo Uno", "2026-05-03", 3),
    ("cat-2", "Alba catálogo", "Grupo Catálogo", "Catálogo Uno", "2026-05-01", 7),
    ("cat-3", "Ñu catálogo", "Grupo Catálogo", "Árbol catálogo", "2026-05-02", 1),
    ("cat-4", "Ola catálogo", "Otro Catálogo, Grupo Catálogo", "Zeta catálogo", "2026-04-01", 0),
]
MINE = [album_id("Catálogo Uno", "Grupo Catálogo"), album_id("Árbol catálogo", "Grupo Catálogo"),
        album_id("Zeta catálogo", "Otro Catálogo")]


def _bump() -> None:
    with nova_db.connect() as conn:
        nova_db.bump_library_version(conn)


@pytest.fixture
def library(app, monkeypatch):
    async def no_photo(name):
        return None

    monkeypatch.setattr(routes_library, "get_artist_image", no_photo)
    with connect() as c:
        entities = {r[0] for r in c.execute("SELECT id FROM v1_entities")}
    with nova_db.connect() as conn:
        conn.executemany("INSERT INTO tracks(id, title, artist, album, added_at, play_count, duration)"
                         " VALUES (?,?,?,?,?,?,100)", ROWS)
    with connect() as c:
        c.executemany(
            "INSERT INTO v1_album_facts(id, title, artist, type, released, total_tracks, genres, checked_at)"
            " VALUES (?,?,?,?,?,?,?,'2026-05-01')",
            [(901, "Catálogo Uno", "Grupo Catálogo", "album", "2019-03-01", 12, '["Cumbia catálogo"]'),
             (902, "Árbol catálogo", "Grupo Catálogo", "ep", "2023-03-01", 4, '["Cumbia catálogo"]')])
        c.executemany(
            "INSERT INTO v1_track_facts(track_id, basis, status, album_id, disc, position, explicit, released,"
            " genres, checked_at) VALUES (?,'','found',?,1,?,?,?,?,'2026-05-01')",
            [("cat-1", 901, 1, 1, "2019-03-01", '["Cumbia catálogo"]'),
             ("cat-2", 901, 2, None, "2019-03-01", '["Cumbia catálogo"]'),
             ("cat-3", 902, 1, 0, "2023-03-01", '["Cumbia catálogo"]')])
    _bump()
    try:
        yield
    finally:
        with nova_db.connect() as conn:
            conn.execute("DELETE FROM tracks WHERE id LIKE 'cat-%'")
        with connect() as c:
            c.execute("DELETE FROM v1_album_facts WHERE id IN (901, 902)")
            c.execute("DELETE FROM v1_track_facts WHERE track_id LIKE 'cat-%'")
            new = [(r[0],) for r in c.execute("SELECT id FROM v1_entities") if r[0] not in entities]
            c.executemany("DELETE FROM v1_entities WHERE id=?", new)
        ids.reset_cache()
        _bump()


@pytest.fixture
def get(client, user_token):
    async def request(url: str, status: int = 200):
        response = await client.get(url, headers={"Authorization": f"Bearer {user_token}"})
        assert response.status_code == status, (url, response.text)
        return response.json()

    return request


async def test_album_lists_sort_filter_and_page(library, get):
    async def mine(query: str) -> list[str]:
        body = await get(f"/library/albums?limit=200&{query}")
        return [a["id"] for a in body["items"] if a["id"] in MINE]

    one, arbol, zeta = MINE
    assert await mine("") == [one, arbol, zeta]  # last added first
    assert await mine("sort=title") == [arbol, one, zeta]
    assert await mine("sort=artist") == [arbol, one, zeta]
    assert await mine("sort=year") == [arbol, one, zeta]
    assert await mine("type=ep") == [arbol]
    assert await mine("type=album") == [one, zeta]  # no type counts as album
    assert await mine("type=ep,single,compilation") == [arbol]
    await get("/library/albums?sort=plays", status=400)
    await get("/library/albums?type=album,disco", status=400)

    everything = await get("/library/albums?limit=200&sort=title")
    page = await get("/library/albums?sort=title&offset=1&limit=2")
    assert page["total"] == everything["total"] and page["items"] == everything["items"][1:3]


async def test_album_detail_is_in_order_and_opens_with_old_ids(library, get):
    body = await get(f"/albums/{MINE[0]}")
    assert [t["id"] for t in body["tracks"]] == ["cat-1", "cat-2"]
    assert (body["type"], body["year"], body["trackCount"], body["totalTracks"]) == ("album", 2019, 2, 12)
    assert body["genres"] == ["Cumbia catálogo"] and body["totalDuration"] == 200
    first, second = body["tracks"]
    assert (first["trackNumber"], first["discNumber"], first["year"], first["explicit"]) == (1, 1, 2019, True)
    assert "explicit" not in second and second["album"]["id"] == MINE[0]
    plain = await get("/library/tracks/cat-4")
    assert not {"trackNumber", "discNumber", "year", "explicit", "genres"} & set(plain)
    assert (await get(f"/library/albums/{MINE[0]}"))["id"] == MINE[0]
    await get("/albums/al_missing", status=404)


async def test_artist_page_and_all_their_songs(library, get):
    listed = (await get("/library/artists?limit=200"))["items"]
    assert artist_id("Grupo Catálogo") in [a["id"] for a in listed]
    body = await get(f"/artists/{artist_id('Grupo Catálogo')}")
    assert body["trackCount"] == 4
    assert [a["id"] for a in body["albums"]] == [MINE[1], MINE[0]]
    assert [a["id"] for a in body["appearsOn"]] == [MINE[2]]
    assert [t["id"] for t in body["topTracks"]] == ["cat-2", "cat-1", "cat-3", "cat-4"]
    page = await get(f"/artists/{artist_id('Grupo Catálogo')}/tracks?offset=1&limit=2")
    assert page["total"] == 4 and [t["id"] for t in page["items"]] == ["cat-1", "cat-3"]
    await get(f"/artists/{artist_id('Grupo Catálogo')}/tracks?limit=5001", status=400)
    await get("/artists/ar_missing", status=404)
    await get("/artists/ar_missing/tracks", status=404)


@pytest.fixture
def various(library):
    """A compilation signed by "Various Artists", who sings nothing."""
    with nova_db.connect() as conn:
        conn.executemany("INSERT INTO tracks(id, title, artist, album, duration) VALUES (?,?,?,?,100)",
                         [("cat-va1", "Uno variado", "Sol Catálogo", "Varios catálogo"),
                          ("cat-va2", "Dos variado", "Mar Catálogo", "Varios catálogo")])
    with connect() as c:
        c.execute("INSERT INTO v1_album_facts(id, title, artist, type, tracks, checked_at)"
                  " VALUES (903, 'Varios catálogo', 'Various Artists', 'compilation', '[]', '2026-05-01')")
        c.executemany("INSERT INTO v1_track_facts(track_id, basis, status, album_id, checked_at)"
                      " VALUES (?,'','found',903,'2026-05-01')", [("cat-va1",), ("cat-va2",)])
    _bump()
    try:
        yield artist_id("Various Artists")
    finally:
        with connect() as c:
            c.execute("DELETE FROM v1_album_facts WHERE id=903")


async def test_artists_who_only_sign_albums_have_a_page_and_are_not_listed(various, get, client, admin_token):
    body = await get(f"/artists/{various}")
    assert (body["name"], body["trackCount"], body["topTracks"]) == ("Various Artists", 0, [])
    assert [a["title"] for a in body["albums"]] == ["Varios catálogo"]
    assert various not in [a["id"] for a in (await get("/library/artists?limit=200"))["items"]]
    assert various not in [a["id"] for a in (await get("/search?q=Various%20Artists"))["artists"]]
    stats = (await client.get("/admin/stats", headers={"Authorization": f"Bearer {admin_token}"})).json()
    assert stats["artists"] == sum(1 for a in catalog.current().artists.values() if a.songs)


async def test_admin_stats_count_the_catalogue_albums(library, client, admin_token):
    with nova_db.connect() as conn:  # two records with one title
        conn.executemany("INSERT INTO tracks(id, title, artist, album) VALUES (?,?,?,'Éxitos catálogo')",
                         [("cat-ex1", "Uno", "Sol Catálogo"), ("cat-ex2", "Dos", "Mar Catálogo")])
        titles = conn.execute("SELECT COUNT(DISTINCT album) FROM tracks WHERE album != ''").fetchone()[0]
    _bump()
    stats = (await client.get("/admin/stats", headers={"Authorization": f"Bearer {admin_token}"})).json()
    assert stats["albums"] == len(catalog.current().albums) > titles


async def test_each_genre_takes_the_cover_of_its_most_played_free_song(library, get, tmp_path):
    cover = tmp_path / "cover.jpg"
    cover.write_bytes(b"x")
    with nova_db.connect() as conn:
        conn.executemany("INSERT INTO tracks(id, title, artist, album, cover_path, added_at, play_count)"
                         " VALUES (?,?,'Sol Catálogo','',?,?,?)",
                         [("cat-g1", "Sin portada", None, "2026-01-01", 90),
                          ("cat-g2", "Archivo perdido", str(tmp_path / "gone.jpg"), "2026-01-01", 80),
                          ("cat-g3", "Nueva", str(cover), "2026-03-01", 50),
                          ("cat-g4", "Antigua", str(cover), "2026-02-01", 50)])
    with connect() as c:
        c.executemany("INSERT INTO v1_track_facts(track_id, basis, status, genres, checked_at)"
                      " VALUES (?,'','no_album',?,'2026-05-01')",
                      [(t, '["Uno catálogo", "Dos catálogo", "Tres catálogo"]') for t in ("cat-g3", "cat-g4")]
                      + [(t, '["Uno catálogo"]') for t in ("cat-g1", "cat-g2")])
    _bump()
    art = {g["name"]: g["artwork"] for g in (await get("/library/genres"))["items"]}
    assert art["Uno catálogo"] == (await get("/library/tracks/cat-g4"))["artwork"]  # same plays, added before
    # By count: "Uno" first, then "Dos" and "Tres" (tied, by name: "Dos" first).
    taken = [art[n][0]["url"].split("?")[0] if art[n] else None
             for n in ("Uno catálogo", "Dos catálogo", "Tres catálogo")]
    assert "cat-g4" in taken[0] and "cat-g3" in taken[1] and taken[2] is None


async def test_top_tracks_follow_plays_without_a_rebuild(library, get):
    url = f"/artists/{artist_id('Grupo Catálogo')}"
    await get(url)
    with nova_db.connect() as conn:
        conn.execute("UPDATE tracks SET play_count=99 WHERE id='cat-4'")
    assert (await get(url))["topTracks"][0]["id"] == "cat-4"


async def test_genres_and_songs_by_genre(library, get):
    genres = (await get("/library/genres"))["items"]
    assert {"name": "Cumbia catálogo", "trackCount": 3, "artwork": []} in genres
    body = await get("/library/songs?genre=CUMBIA%20CAT%C3%81LOGO&limit=2")
    assert body["total"] == 3 and [t["id"] for t in body["items"]] == ["cat-2", "cat-1"]  # by title, as ever
    assert (await get("/library/songs?genre=nada"))["total"] == 0


async def test_search_finds_the_catalogue_albums(library, get):
    body = await get("/search?q=Cat%C3%A1logo%20Uno")
    album = next(a for a in body["albums"] if a["id"] == MINE[0])
    assert album["trackCount"] == 2 and album["year"] == 2019


async def test_info_announces_the_catalogue(client):
    assert (await client.get("/info")).json()["capabilities"]["catalog"] is True


async def test_admin_catalog_is_for_admins(library, client, user_token, admin_token):
    user = {"Authorization": f"Bearer {user_token}"}
    admin = {"Authorization": f"Bearer {admin_token}"}
    for method, url in (("GET", "/admin/catalog"), ("POST", "/admin/catalog/refresh")):
        assert (await client.request(method, url)).status_code == 401
        assert (await client.request(method, url, headers=user)).status_code == 403
    body = (await client.get("/admin/catalog", headers=admin)).json()
    assert set(body) == {"tracks", "identified", "withoutAlbum", "pending", "running", "updatedAt"}
    assert body["identified"] >= 3 and body["pending"] >= 1 and body["running"] is False
    with connect() as c:
        c.execute("UPDATE v1_track_facts SET status='no_album' WHERE track_id='cat-3'")
    assert (await client.post("/admin/catalog/refresh", headers=admin)).status_code == 202
    with connect() as c:
        left = {r[0] for r in c.execute("SELECT track_id FROM v1_track_facts WHERE track_id LIKE 'cat-%'")}
    assert left == {"cat-1", "cat-2"}
    from nocturne_api import catalog_sync
    catalog_sync._wake.clear()
