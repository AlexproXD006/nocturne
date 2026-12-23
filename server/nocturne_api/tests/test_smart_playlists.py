"""Smart playlists (rules, random order, routes, speed) and the "Redescubre" mix."""
from __future__ import annotations

import json
import random
import secrets
import time
from collections import Counter
from datetime import datetime, timedelta, timezone

import pytest

import database as nova_db
from nocturne_api import ids, mixes as M, playlists as pl, smart_playlists as smart
from nocturne_api.auth import create_account
from nocturne_api.db import connect

NOW = datetime(2026, 11, 18, 12, tzinfo=timezone.utc)
ALBUM_FACTS = 990001


def _ago(days: float) -> str:
    return (NOW - timedelta(days=days)).isoformat()


def _add_songs(songs: list[tuple]) -> None:
    """(id, title, artist, album, duration, added_at[, cover_path])"""
    conn = nova_db.connect()
    with conn:
        conn.executemany("INSERT INTO tracks(id, title, artist, album, duration, added_at, cover_path)"
                         " VALUES (?,?,?,?,?,?,?)", [(*s, None)[:7] for s in songs])
    conn.close()


def _bump() -> None:
    with nova_db.connect() as conn:
        nova_db.bump_library_version(conn)


@pytest.fixture
def empty_library(app, monkeypatch):
    """Only the songs a test adds; the shared library is put back afterwards."""
    monkeypatch.setattr(smart, "_now", lambda: NOW)
    conn = nova_db.connect()
    saved = [tuple(r) for r in conn.execute("SELECT * FROM tracks")]
    with conn:
        conn.execute("DELETE FROM tracks")
    conn.close()
    with connect() as c:
        entities = {r[0] for r in c.execute("SELECT id FROM v1_entities")}
    try:
        yield
    finally:
        conn = nova_db.connect()
        with conn:
            conn.execute("DELETE FROM tracks")
            conn.executemany(f"INSERT INTO tracks VALUES ({','.join('?' * len(saved[0]))})", saved)
        conn.close()
        with connect() as c:
            for table in ("v1_track_facts", "v1_lyrics"):
                c.execute(f"DELETE FROM {table} WHERE track_id LIKE 'sl%'")
            c.execute("DELETE FROM v1_album_facts WHERE id=?", (ALBUM_FACTS,))
            c.execute("DELETE FROM v1_smart_playlists")
            c.executemany("DELETE FROM v1_entities WHERE id=?",
                          [(r[0],) for r in c.execute("SELECT id FROM v1_entities") if r[0] not in entities])
        ids.reset_cache()
        _bump()


async def _account(client, role: str = "user") -> tuple[str, dict]:
    name = "smart_" + secrets.token_hex(4)
    uid = create_account(name, f"{name}-pass-12345", role=role)
    r = await client.post("/auth/login", json={"username": name, "password": f"{name}-pass-12345"})
    return uid, {"Authorization": f"Bearer {r.json()['accessToken']}"}


def _play(uid: str, track: str, *days_ago: float) -> None:
    with connect() as c:
        c.executemany("INSERT INTO v1_plays(user_id, track_id, played_at, seconds) VALUES (?,?,?,30)",
                      [(uid, track, _ago(d)) for d in days_ago])


def _like(uid: str, *tracks: str) -> None:
    with connect() as c:
        c.executemany("INSERT INTO v1_likes(user_id, track_id, liked_at) VALUES (?,?,?)",
                      [(uid, t, _ago(1)) for t in tracks])


def _rules(*rules: tuple, match="all", sort="title", order="asc", limit=None) -> dict:
    return {"match": match, "rules": [{"field": f, "op": o, "value": v} for f, o, v in rules],
            "sort": sort, "order": order, "limit": limit}


async def _preview(client, headers, rules: dict, **body) -> dict:
    r = await client.post("/smart-playlists/preview", json={"rules": rules, **body}, headers=headers)
    assert r.status_code == 200, r.text
    return r.json()


async def _ids(client, headers, rules: dict, **body) -> list[str]:
    return [t["id"] for t in (await _preview(client, headers, rules, **body))["items"]]


@pytest.fixture
async def three(client, empty_library):
    """sl1 and sl2 are known to the catalogue; nothing is known about sl3."""
    _add_songs([("sl1", "Canción Uno", "Álvaro Nube, Berta Sol", "Mañanas", 100, _ago(10)),
                ("sl2", "Dos", "Berta Sol", "Mañanas", 200, _ago(100)),
                ("sl3", "÷", "Cruz", "Noches", 300, _ago(400))])
    with connect() as c:
        c.execute("INSERT INTO v1_album_facts(id, title, artist, type, released, total_tracks, genres, tracks,"
                  " checked_at) VALUES (?, 'Mañanas', 'Berta Sol', 'album', '1999-01-01', 2, '[]', '[]', ?)",
                  (ALBUM_FACTS, _ago(1)))
        c.executemany(
            "INSERT INTO v1_track_facts(track_id, basis, status, album_id, disc, position, explicit, released,"
            " genres, checked_at) VALUES (?, '', 'found', ?, 1, ?, ?, ?, ?, ?)",
            [("sl1", ALBUM_FACTS, 2, 1, "1999-01-01", json.dumps(["Pop"]), _ago(1)),
             ("sl2", ALBUM_FACTS, 1, 0, "2010-01-01", json.dumps(["Rock"]), _ago(1))])
        c.executemany("INSERT INTO v1_lyrics(track_id, format, content, updated_at) VALUES (?,?,'x',?)",
                      [("sl1", "lrc", _ago(1)), ("sl2", "plain", _ago(1))])
    _bump()
    uid, headers = await _account(client)
    _play(uid, "sl1", 1, 2, 3)
    _play(uid, "sl2", 200)
    _like(uid, "sl2")
    return headers


CASES = [
    (("genre", "is", ["pop"]), [1]),
    (("genre", "is", ["POP", "rock"]), [1, 2]),
    (("genre", "isNot", ["Pop"]), [2, 3]),
    (("artist", "is", ["alvaro nube"]), [1]),
    (("artist", "is", ["BERTA SOL", "nadie"]), [1, 2]),
    (("artist", "isNot", ["Berta Sol"]), [3]),
    (("title", "contains", "cancion"), [1]),
    (("title", "contains", "÷"), [3]),
    (("title", "notContains", "o"), [3]),
    (("album", "contains", "MANANA"), [1, 2]),
    (("album", "notContains", "mañana"), [3]),
    (("year", "between", [1999, 1999]), [1]),
    (("year", "between", [2000, None]), [2]),
    (("year", "between", [None, 2020]), [1, 2]),
    (("duration", "between", [100, 200]), [1, 2]),
    (("duration", "between", [201, None]), [3]),
    (("plays", "between", [None, 0]), [3]),
    (("plays", "between", [1, 3]), [1, 2]),
    (("added", "inLast", 30), [1]),
    (("added", "notInLast", 30), [2, 3]),
    (("lastPlayed", "inLast", 30), [1]),
    (("lastPlayed", "notInLast", 30), [2, 3]),
    (("liked", "is", True), [2]),
    (("liked", "is", False), [1, 3]),
    (("explicit", "is", True), [1]),
    (("explicit", "is", False), [2, 3]),
    (("lyrics", "is", "synced"), [1]),
    (("lyrics", "is", "any"), [1, 2]),
    (("lyrics", "is", "none"), [3]),
]


async def test_every_field_and_operation(client, three):
    for rule, expected in CASES:
        assert await _ids(client, three, _rules(rule)) == [f"sl{n}" for n in expected], rule


async def test_all_any_and_no_rules(client, three):
    pair = (("genre", "is", ["Pop"]), ("liked", "is", True))
    assert await _ids(client, three, _rules(*pair)) == []
    assert await _ids(client, three, _rules(*pair, match="any")) == ["sl1", "sl2"]
    for match in ("all", "any"):
        assert await _ids(client, three, _rules(match=match)) == ["sl1", "sl2", "sl3"]
    found = await _preview(client, three, _rules(limit=2))
    assert (found["matching"], found["total"], len(found["items"])) == (3, 2, 2)


@pytest.mark.parametrize("sort, ascending, descending", [
    ("added", [3, 2, 1], [1, 2, 3]),
    ("title", [1, 2, 3], [3, 2, 1]),
    ("artist", [1, 2, 3], [3, 2, 1]),
    ("year", [1, 2, 3], [2, 1, 3]),        # no year: last both ways
    ("plays", [3, 2, 1], [1, 2, 3]),
    ("lastPlayed", [2, 1, 3], [1, 2, 3]),  # never played: last both ways
])
async def test_orders(client, three, sort, ascending, descending):
    for order, expected in (("asc", ascending), ("desc", descending)):
        assert await _ids(client, three, _rules(sort=sort, order=order)) == [f"sl{n}" for n in expected], order


async def test_artist_order_goes_by_album_and_number(client, three):
    # sl2 is number 1 of the album and sl1 number 2: with both led by one artist, that decides.
    assert await _ids(client, three, _rules(("artist", "is", ["Berta Sol"]), sort="artist")) == ["sl1", "sl2"]
    with nova_db.connect() as conn:
        conn.execute("UPDATE tracks SET artist='Berta Sol' WHERE id='sl1'")
    for order in ("asc", "desc"):  # from Z to A the songs of an album still go from the first to the last
        assert await _ids(client, three, _rules(("artist", "is", ["Berta Sol"]), sort="artist", order=order)) == [
            "sl2", "sl1"]


BAD_RULES = [
    None, "x", [], {},
    {**_rules(), "extra": 1},
    {**_rules(), "match": "some"},
    {**_rules(), "match": ["all"]},
    {**_rules(), "sort": "rating"},
    {**_rules(), "order": "up"},
    _rules(limit=0), _rules(limit=1001), _rules(limit=True), _rules(limit="5"),
    {**_rules(), "rules": {}},
    {**_rules(), "rules": ["x"]},
    {**_rules(), "rules": [{"field": "liked", "op": "is"}]},
    _rules(*[("liked", "is", True)] * 21),
    _rules(("path", "is", True)),
    _rules(("title; DROP TABLE tracks", "contains", "x")),
    _rules(("genre", "contains", ["Pop"])),
    _rules(("genre", "is", "Pop")),
    _rules(("genre", "is", [])),
    _rules(("artist", "is", ["a"] * 21)),
    _rules(("artist", "is", [3])),
    _rules(("artist", "is", [" "])),
    _rules(("artist", "is", ["x" * 301])),
    _rules(("title", "contains", "")),
    _rules(("album", "contains", "x" * 101)),
    _rules(("title", "contains", 5)),
    _rules(("year", "between", [None, None])),
    _rules(("year", "between", [1])),
    _rules(("year", "between", ["1", None])),
    _rules(("plays", "between", [True, None])),
    _rules(("added", "inLast", 0)),
    _rules(("added", "inLast", 3651)),
    _rules(("lastPlayed", "notInLast", 1.5)),
    _rules(("liked", "is", 1)),
    _rules(("explicit", "is", "true")),
    _rules(("lyrics", "is", "plain")),
    _rules(("lyrics", "is", ["any"])),
]


async def test_bad_rules_are_refused_everywhere(client, empty_library):
    _, headers = await _account(client)
    made = await client.post("/playlists", json={"name": "Buena", "rules": _rules()}, headers=headers)
    url = f"/playlists/{made.json()['id']}"
    for bad in BAD_RULES:
        answers = [await client.post("/smart-playlists/preview", json={"rules": bad}, headers=headers),
                   await client.patch(url, json={"rules": bad}, headers=headers)]
        if bad is not None:  # without rules it is a normal playlist
            answers.append(await client.post("/playlists", json={"name": "Mala", "rules": bad}, headers=headers))
        for r in answers:
            assert r.status_code == 400 and r.json()["code"] == "bad_rules", (bad, r.text)
            assert r.json()["message"]
    assert (await client.get(url, headers=headers)).json()["rules"] == _rules()


async def test_random_lasts_the_day_and_holds_when_a_song_leaves(client, empty_library, monkeypatch):
    _add_songs([(f"sl{i:02d}", f"Tema {i}", "Grupo", "Disco", 100, _ago(1)) for i in range(20)])
    uid, headers = await _account(client)
    rules = _rules(("plays", "between", [None, 0]), sort="random")
    first = await _ids(client, headers, rules)
    assert first != sorted(first) and sorted(first) == [f"sl{i:02d}" for i in range(20)]
    monkeypatch.setattr(smart, "_now", lambda: NOW + timedelta(hours=9))
    assert await _ids(client, headers, {**rules, "order": "desc"}) == first
    _play(uid, first[3], 0.1)
    assert await _ids(client, headers, rules) == first[:3] + first[4:]
    assert await _ids(client, headers, rules, id="sp_other") != first[:3] + first[4:]

    made = (await client.post("/playlists", json={"name": "Azar", "rules": rules}, headers=headers)).json()
    saved = [t["id"] for t in made["tracks"]]
    assert await _ids(client, headers, rules, id=made["id"]) == saved
    monkeypatch.setattr(smart, "_now", lambda: NOW + timedelta(days=1))
    detail = (await client.get(f"/playlists/{made['id']}", headers=headers)).json()
    assert [t["id"] for t in detail["tracks"]] != saved


async def test_routes(client, three):
    headers = three
    normal = (await client.post("/playlists", json={"name": "Normal"}, headers=headers)).json()
    r = await client.post("/playlists", headers=headers, json={
        "name": "  Zafiro listo ", "description": " Sola ", "rules": _rules(("liked", "is", False))})
    assert r.status_code == 201, r.text
    made = r.json()
    pid = made["id"]
    assert pid.startswith("sp_") and made["name"] == "Zafiro listo" and made["description"] == "Sola"
    # what an app without smart lists sees: read only, every song with its entry id
    assert made["smart"] is True and made["editable"] is False and "public" not in made
    assert made["rules"] == _rules(("liked", "is", False))
    assert made["trackCount"] == 2 and made["owner"]["name"].startswith("smart_")
    assert [t["entryId"] for t in made["tracks"]] == [f"{pid}:sl1", f"{pid}:sl3"]
    assert all("addedAt" not in t for t in made["tracks"])
    for url in (f"/playlists/{pid}", f"/library/playlists/{pid}"):
        assert (await client.get(url, headers=headers)).json() == made

    listed = (await client.get("/library/playlists", headers=headers)).json()
    own = [p["id"] for p in listed["items"] if p["id"] in (pid, normal["id"])]
    assert own == [pid, normal["id"]]  # newest first, mixed with the normal ones
    summary = next(p for p in listed["items"] if p["id"] == pid)
    assert summary == {k: v for k, v in made.items() if k != "tracks"}
    assert listed["total"] == len(listed["items"])
    paged = (await client.get("/library/playlists?offset=1&limit=1", headers=headers)).json()
    assert [p["id"] for p in paged["items"]] == [normal["id"]] and paged["total"] == listed["total"]
    home = (await client.get("/home", headers=headers)).json()
    shelf = next(s for s in home["sections"] if s["id"] == "playlists")
    assert shelf["items"][0] == summary

    found = (await client.get("/search?q=zafiro", headers=headers)).json()
    assert found["playlists"] == [summary] and found["top"] == {"kind": "playlist", "id": pid}

    patched = await client.patch(f"/playlists/{pid}", json={"name": "Otra"}, headers=headers)
    assert patched.status_code == 200 and "tracks" not in patched.json()
    assert patched.json()["name"] == "Otra" and patched.json()["description"] == "Sola"
    patched = await client.patch(f"/playlists/{pid}", headers=headers,
                                 json={"description": "", "rules": _rules(("liked", "is", True))})
    assert "description" not in patched.json() and patched.json()["trackCount"] == 1
    assert patched.json()["name"] == "Otra"

    refused = [
        await client.post(f"/playlists/{pid}/tracks", json={"trackIds": ["sl1"]}, headers=headers),
        await client.delete(f"/playlists/{pid}/entries/{pid}:sl2", headers=headers),
        await client.delete(f"/playlists/{pid}/tracks/sl2", headers=headers),
        await client.put(f"/playlists/{pid}/tracks", json={"trackIds": ["sl2"]}, headers=headers),
        await client.put(f"/playlists/{pid}/share", json={"public": True}, headers=headers),
    ]
    for r in refused:
        assert r.status_code == 409 and r.json()["code"] == "smart_playlist", r.text

    both = await client.post("/playlists", headers=headers,
                             json={"name": "x", "rules": _rules(), "trackIds": []})
    assert both.status_code == 400 and both.json()["code"] == "bad_request"

    # nobody else, administrators included
    for role in ("user", "admin"):
        _, other = await _account(client, role)
        for r in [
            await client.get(f"/playlists/{pid}", headers=other),
            await client.patch(f"/playlists/{pid}", json={"name": "Mía"}, headers=other),
            await client.delete(f"/playlists/{pid}", headers=other),
            await client.post(f"/playlists/{pid}/tracks", json={"trackIds": ["sl1"]}, headers=other),
            await client.put(f"/playlists/{pid}/share", json={"public": True}, headers=other),
        ]:
            assert r.status_code == 404, (role, r.request.url, r.text)
        assert all(p["id"] != pid for p in (await client.get("/library/playlists", headers=other)).json()["items"])
        assert (await client.get("/search?q=otra", headers=other)).json()["playlists"] == []

    assert (await client.delete(f"/playlists/{pid}", headers=headers)).status_code == 204
    assert (await client.get(f"/playlists/{pid}", headers=headers)).status_code == 404
    assert (await client.delete(f"/playlists/{pid}", headers=headers)).status_code == 404
    await client.delete(f"/playlists/{normal['id']}", headers=headers)


async def test_maximum_and_account_removal(client, empty_library, admin_token):
    uid, headers = await _account(client)
    for i in range(smart.MAX_PER_ACCOUNT):
        assert smart.create(uid, f"Lista {i}", None, _rules())
    r = await client.post("/playlists", json={"name": "Una más", "rules": _rules()}, headers=headers)
    assert r.status_code == 409 and r.json()["code"] == "limit_reached"
    other, _ = await _account(client)
    smart.create(other, "Ajena", None, _rules())
    r = await client.delete(f"/admin/users/{uid}", headers={"Authorization": f"Bearer {admin_token}"})
    assert r.status_code == 204
    assert smart.rows(uid) == [] and len(smart.rows(other)) == 1


async def test_info_and_not_in_recommendations(client, empty_library):
    assert (await client.get("/info")).json()["capabilities"]["smartPlaylists"] is True
    uid, _ = await _account(client)
    pid = smart.create(uid, "Lista", None, _rules())["id"]
    assert all(row["id"] != pid for row, _ in pl.visible_rows({"id": uid}))


async def test_lists_are_fast(client, empty_library, tmp_path):
    cover = tmp_path / "c.jpg"
    cover.write_bytes(b"x")
    _add_songs([(f"sl{i:04d}", f"Tema {i}", f"Grupo {i % 200}, Voz {i % 7}", f"Disco {i % 250}", 200,
                 _ago(i % 500), str(cover)) for i in range(2500)])
    _bump()
    uid, _ = await _account(client)
    for i in range(0, 2500, 3):
        _play(uid, f"sl{i:04d}", i % 90)
    _like(uid, *[f"sl{i:04d}" for i in range(0, 2500, 11)])
    variants = [_rules(sort=s, order="desc") for s in smart.SORTS] + [
        _rules(("lyrics", "is", "none"), sort="random"),
        _rules(("title", "contains", "tema"), ("artist", "isNot", ["Voz 1"]), ("plays", "between", [0, 9]),
               sort="artist"),
    ]
    account = {"id": uid}
    smart.create(uid, "Azar", None, _rules(sort="random"))

    def best_of_five() -> float:
        times = []
        for _ in range(5):
            start = time.perf_counter()
            pl.list_wire(account)
            times.append((time.perf_counter() - start) * 1000)
        return min(times)

    pl.list_wire(account)  # the catalogue is built once per change of the library
    one = best_of_five()
    for i in range(19):
        smart.create(uid, f"Lista {i}", None, variants[i % len(variants)])
    pl.list_wire(account)
    twenty = best_of_five()
    print(f"one list {one:.0f} ms, twenty {twenty:.0f} ms")
    assert one < 50 and twenty < 150


# ---------------------------------------------------------------------------
# "Redescubre"
# ---------------------------------------------------------------------------

def _songs(artist: str, n: int, genre: str = "Pop", album: str = "") -> list[dict]:
    return [{"id": f"{artist}{i:02d}", "artist": artist, "artists": [artist], "genres": [genre],
             "album_id": album or f"al-{artist}"} for i in range(n)]


def _unplayed(rows, **kw) -> list[str]:
    args = {"plays": Counter(), "played": set(), "liked": set(), "previous": set(), "rng": random.Random(1)}
    return [r["id"] for r in M.build_unplayed(rows, **{**args, **kw})]


def _artist_of(track_id: str) -> str:
    return track_id[:-2]


def test_unplayed_skips_heard_and_liked_and_spreads_artists():
    rows = [t for n in range(30) for t in _songs(f"Grupo{n:02d}x", 5)]
    heard = {t["id"] for t in rows[:20]}
    liked = {t["id"] for t in rows[20:25]}
    out = _unplayed(rows, played=heard, liked=liked, plays=Counter(dict.fromkeys(heard, 3)))
    assert len(out) == len(set(out)) == M.LIST_MAX
    assert not set(out) & (heard | liked)
    assert max(Counter(map(_artist_of, out)).values()) == M.UNPLAYED_PER_ARTIST
    assert all(_artist_of(a) != _artist_of(b) for a, b in zip(out, out[1:]))


def test_unplayed_raises_the_cap_only_as_needed():
    rows = [t for artist in ("Uno", "Dos", "Tres") for t in _songs(artist, 30)]
    out = _unplayed(rows)
    assert len(out) == M.LIST_MAX
    assert sorted(Counter(map(_artist_of, out)).values()) == [16, 17, 17]
    assert all(_artist_of(a) != _artist_of(b) for a, b in zip(out, out[1:]))
    assert len(_unplayed(_songs("Solo", 3))) == 3
    assert _unplayed([]) == []


def test_unplayed_leaves_out_the_previous_selection_while_it_can():
    rows = [t for n in range(60) for t in _songs(f"Grupo{n:02d}x", 2)]
    first = _unplayed(rows)
    second = _unplayed(rows, previous=set(first))
    assert len(second) == M.LIST_MAX and not set(first) & set(second)
    few = rows[:60]
    before = set(_unplayed(few))
    again = _unplayed(few, previous=before)
    assert len(again) == M.LIST_MAX and {t["id"] for t in few} - before <= set(again)


def test_unplayed_prefers_what_is_close_to_the_listening():
    rows = ([t for n in range(40) for t in _songs(f"Otro{n:02d}x", 2, "Jazz")]
            + _songs("Fan", 3, "Rock") + _songs("Querido", 3, "Folk")
            + [t for n in range(3) for t in _songs(f"Vecino{n}x", 1, "Rock")]
            + _songs("Disco", 2, "Blues", album="al-puesto") + _songs("Puesto", 1, "Soul", album="al-puesto"))
    out = _unplayed(rows, plays=Counter({"Fan00": 20}), played={"Fan00", "Puesto00"}, liked={"Querido00"})
    assert {"Fan01", "Fan02", "Querido01", "Querido02", "Vecino0x00", "Disco00"} <= set(out[:11])


async def test_unplayed_mix_and_home(client, empty_library):
    _add_songs([(f"sl{i:02d}", f"Tema {i:02d}", f"Grupo {i % 15}", "Disco", 200, _ago(1)) for i in range(60)])
    _bump()
    uid, headers = await _account(client)
    _play(uid, "sl00", *range(12))
    for i in range(1, 12):
        _play(uid, f"sl{i:02d}", 70 + i)
    _like(uid, "sl12")

    mixes = (await client.get("/mixes", headers=headers)).json()["items"]
    order = [m["id"] for m in mixes]
    assert order[-2:] == ["unplayed", "rediscover"] and all(i.startswith("daily-") for i in order[:-2])
    names = {m["id"]: m["name"] for m in mixes}
    assert names["unplayed"] == "Redescubre" and names["rediscover"] == "Hace tiempo que no suenan"
    first = [t["id"] for t in (await client.get("/mixes/unplayed", headers=headers)).json()["tracks"]]
    assert len(first) == 47 and not set(first) & {f"sl{i:02d}" for i in range(13)}

    async def never_played() -> list[str]:
        sections = (await client.get("/home", headers=headers)).json()["sections"]
        return next(s for s in sections if s["id"] == "unplayed")["items"]

    _play(uid, first[0], 0)  # heard since the mix was made
    assert [t["id"] for t in await never_played()] == first[1:21]

    # without the mix: by title, what is left unheard
    with connect() as c:
        c.execute("UPDATE v1_mixes SET mix_id='x' WHERE user_id=? AND mix_id='unplayed'", (uid,))
    by_title = [f"sl{i:02d}" for i in range(12, 60) if f"sl{i:02d}" != first[0]]
    assert [t["id"] for t in await never_played()] == by_title[:20]


async def test_refresh_does_not_repeat_the_unplayed_selection(client, empty_library):
    _add_songs([(f"sl{i:03d}", f"Tema {i}", f"Grupo {i}", "Disco", 200, _ago(1)) for i in range(120)])
    _bump()
    uid, headers = await _account(client)
    seen = []
    for url in ("/mixes", "/mixes/refresh"):
        r = await (client.get if url == "/mixes" else client.post)(url, headers=headers)
        assert r.status_code == 200
        tracks = (await client.get("/mixes/unplayed", headers=headers)).json()["tracks"]
        seen.append({t["id"] for t in tracks})
    assert len(seen[0]) == len(seen[1]) == M.LIST_MAX and not seen[0] & seen[1]
