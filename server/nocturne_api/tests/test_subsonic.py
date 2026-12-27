"""Tests for the OpenSubsonic API at /rest, over a small library of its own."""
from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import re
import secrets
import time
import xml.etree.ElementTree as ET
from pathlib import Path

import pytest
from httpx import ASGITransport, AsyncClient

import database as nova_db
from nocturne_api import config, subsonic
from nocturne_api.db import connect
from nocturne_api.ids import album_id, artist_id
from nocturne_api.subsonic.routes import HANDLERS

pytestmark = pytest.mark.asyncio

SECRET_DIR = "private_music_location"
NS = "{http://subsonic.org/restapi}"
AUDIO = bytes(range(256)) * 40

OWLS, MARA, ELAN = "The Nightowls", "Mara Vell", "Élan Dor"
FIRST_LIGHT = album_id("First Light", OWLS)
LOOSE_MARA = "al_loose_" + artist_id(MARA).removeprefix("ar_")

# id, title, artist, album, has cover
SONGS = [
    ("sub01", "Alpha", f"{OWLS}, {MARA}", "First Light", True),
    ("sub02", "Beta", OWLS, "First Light", True),
    ("sub03", "Gamma", MARA, None, True),
    ("sub04", "Delta", ELAN, "Second Wind", False),
    ("sub05", "Epsilon", "99 Problems", "Numbers", False),
]


def _use_library(path: Path, monkeypatch) -> None:
    monkeypatch.setattr(nova_db, "DB_PATH", str(path))
    nova_db.init_db()


def _insert(rows: list[tuple]) -> None:
    with nova_db.connect() as conn:
        conn.executemany(
            "INSERT INTO tracks(id, title, artist, album, duration, file_path, cover_path, added_at, play_count)"
            " VALUES (?,?,?,?,?,?,?,?,0)", rows)


@pytest.fixture(scope="module")
def files() -> Path:
    from PIL import Image
    root = Path(config.MUSIC_ROOT) / SECRET_DIR
    root.mkdir(parents=True, exist_ok=True)
    Image.new("RGB", (640, 640), (20, 40, 60)).save(root / "cover.jpg", "JPEG")
    for song in SONGS:
        (root / f"{song[0]}.mp3").write_bytes(AUDIO)
    return root


@pytest.fixture(scope="module")
def library_path(tmp_path_factory) -> Path:
    return tmp_path_factory.mktemp("subsonic") / "library.db"


@pytest.fixture(autouse=True)
def library(app, files, library_path, monkeypatch):
    fresh = not library_path.exists()
    _use_library(library_path, monkeypatch)
    if not fresh:
        return
    with connect() as conn:
        conn.execute("INSERT OR REPLACE INTO v1_track_facts(track_id, basis, status, released, explicit, genres,"
                     " checked_at) VALUES ('sub01','x','no_album','2020-05-01',1,'[\"Rock\"]','now')")
        conn.execute("INSERT OR REPLACE INTO v1_lyrics(track_id, format, content, updated_at) VALUES"
                     " ('sub01','lrc',?,'now')", ("[00:01.00]first line\n[00:02.50]second line\n",))
        conn.execute("INSERT OR REPLACE INTO v1_lyrics(track_id, format, content, updated_at) VALUES"
                     " ('sub02','plain','only words','now')")
        conn.execute("INSERT OR REPLACE INTO v1_lyrics_offset(track_id, offset_ms, updated_at) VALUES"
                     " ('sub01', 400, 'now')")
    _insert([(i, title, artist, album, 100, str(files / f"{i}.mp3"),
              str(files / "cover.jpg") if cover else None, f"2026-02-0{n}T00:00:00+00:00")
             for n, (i, title, artist, album, cover) in enumerate(SONGS, 1)])


@pytest.fixture
async def rest():
    from fastapi import FastAPI
    main = FastAPI()
    subsonic.mount(main)
    async with AsyncClient(transport=ASGITransport(app=main), base_url="http://testserver") as c:
        yield c


class User:
    def __init__(self, user_id: str, name: str, headers: dict, password: str):
        self.id, self.name, self.headers, self.password = user_id, name, headers, password

    def auth(self, **extra) -> dict:
        return {"u": self.name, "p": self.password, "c": "tests", "v": "1.16.1", "f": "json", **extra}


async def _user(client, **account) -> User:
    from nocturne_api.auth import create_account
    name = f"sub_{secrets.token_hex(5)}"
    user_id = create_account(name, "account-pass-12345")
    r = await client.post("/auth/login", json={"username": name, "password": "account-pass-12345"})
    headers = {"Authorization": f"Bearer {r.json()['accessToken']}"}
    r = await client.post("/me/app-passwords", json={"name": "Test app"}, headers=headers)
    if account:
        with connect() as conn:
            conn.execute(f"UPDATE v1_accounts SET {', '.join(k + '=?' for k in account)} WHERE id=?",
                         (*account.values(), user_id))
    return User(user_id, name, headers, r.json()["password"])


@pytest.fixture
async def user(client) -> User:
    return await _user(client)


async def _call(rest, user: User, endpoint: str, **params) -> dict:
    r = await rest.get(f"/rest/{endpoint}", params=user.auth(**params))
    assert r.status_code == 200, r.text
    assert SECRET_DIR not in r.text
    return r.json()["subsonic-response"]


async def _ok(rest, user: User, endpoint: str, **params) -> dict:
    body = await _call(rest, user, endpoint, **params)
    assert body["status"] == "ok", body
    return body


async def _error(rest, params: dict, name: str = "ping") -> tuple[int, str]:
    r = await rest.get(f"/rest/{name}", params={"f": "json", **params})
    body = r.json()["subsonic-response"]
    assert body["status"] == "failed"
    return body["error"]["code"], body["error"]["message"]


def _token(password: str, salt: str = "s4lt") -> dict:
    return {"t": hashlib.md5((password + salt).encode()).hexdigest(), "s": salt}


# ── signing in ──────────────────────────────────────────────────────────────

async def test_the_three_ways_in_with_and_without_dashes(rest, user):
    for password in (user.password, user.password.replace("-", "")):
        for params in ({"u": user.name, "p": password},
                       {"u": user.name.upper(), "p": "enc:" + password.encode().hex()},
                       {"u": user.name, **_token(password)},
                       {"apiKey": password}):
            r = await rest.get("/rest/ping.view", params={"f": "json", "c": "tests", **params})
            body = r.json()["subsonic-response"]
            assert body == {"status": "ok", "version": "1.16.1", "type": "nocturne", "serverVersion": "1.0.0",
                            "openSubsonic": True}, params
    body = await _ok(rest, user, "tokenInfo")
    assert body["tokenInfo"] == {"username": user.name}


async def test_rejections(rest, client, user):
    wrong = "Use an app password: create it in Nocturne, under Settings › Other apps."
    for params, code in (
        ({}, 10), ({"u": user.name}, 10), ({"u": user.name, "t": "abc"}, 10), ({"p": user.password}, 10),
        ({"apiKey": user.password, "u": user.name}, 43), ({"apiKey": user.password, "s": "x"}, 43),
        ({"u": user.name, "p": "account-pass-12345"}, 40), ({"u": user.name, **_token("account-pass-12345")}, 40),
        ({"u": "nobody_here", "p": user.password}, 40), ({"u": user.name, "p": "enc:zz"}, 40),
        ({"u": user.name, "p": "ñandú"}, 40), ({"apiKey": "nope"}, 44),
    ):
        assert (await _error(rest, params))[0] == code, params
    # The message follows the app's language, not the account's: that would tell that it exists.
    with connect() as conn:
        conn.execute("UPDATE v1_accounts SET language='es' WHERE id=?", (user.id,))
    for name in (user.name, "nobody_here"):
        assert (await _error(rest, {"u": name, "p": "x"}))[1] == wrong
    r = await rest.get("/rest/ping", params={"f": "json", "u": user.name, "p": "x"}, headers={"Accept-Language": "es-ES,es;q=0.9"})
    assert "contraseña de aplicación" in r.json()["subsonic-response"]["error"]["message"]

    listed = (await client.get("/me/app-passwords", headers=user.headers)).json()["items"]
    await client.delete(f"/me/app-passwords/{listed[0]['id']}", headers=user.headers)
    assert (await _error(rest, {"u": user.name, "p": user.password}))[0] == 40
    assert (await _error(rest, {"apiKey": user.password}))[0] == 44


@pytest.mark.parametrize("state, reason", [
    ({"disabled": 1}, "disabled"), ({"pending": 1, "disabled": 1}, "approv"),
    ({"must_change_password": 1}, "change your password"),
])
async def test_accounts_that_may_not(rest, client, state, reason):
    someone = await _user(client, language="en", **state)
    code, message = await _error(rest, {"u": someone.name, "p": someone.password})
    assert code == 50 and reason in message.lower(), message


async def test_too_many_failures(rest, user):
    good = {"u": user.name, "p": user.password, "f": "json"}
    for _ in range(19):
        assert (await _error(rest, {"u": user.name, "p": "wrong"}))[0] == 40
    for _ in range(3):  # successes don't count
        assert (await rest.get("/rest/ping", params=good)).json()["subsonic-response"]["status"] == "ok"
    assert (await _error(rest, {"u": user.name, "p": "wrong"}))[0] == 40
    r = await rest.get("/rest/ping", params=good)
    assert r.status_code == 429 and 0 < int(r.headers["Retry-After"]) <= 301
    assert r.json()["subsonic-response"]["status"] == "failed"
    assert (await rest.get("/rest/getOpenSubsonicExtensions", params={"f": "json"})).status_code == 200


async def test_extensions_need_no_account(rest):
    r = await rest.get("/rest/getOpenSubsonicExtensions.view", params={"f": "json"})
    assert r.json()["subsonic-response"]["openSubsonicExtensions"] == [
        {"name": n, "versions": [1]} for n in ("apiKeyAuthentication", "formPost", "songLyrics")]


async def test_last_use_is_written_once_an_hour_or_for_another_app(rest, client, user):
    async def used() -> tuple:
        item = (await client.get("/me/app-passwords", headers=user.headers)).json()["items"][0]
        return item["lastUsedAt"], item["lastUsedBy"]

    await _ok(rest, user, "ping")
    first = await used()
    assert first[1] == "tests"
    await _ok(rest, user, "ping")
    assert await used() == first
    await _ok(rest, user, "ping", c="other-app")
    assert (await used())[1] == "other-app"


async def test_neither_the_access_log_nor_the_database_keep_the_password(client, user):
    """With a real server on a local port: its access log is what has to stay clean."""
    import sqlite3
    import uvicorn
    from fastapi import FastAPI

    lines: list[str] = []

    class Keep(logging.Handler):
        def emit(self, record: logging.LogRecord) -> None:
            lines.append(self.format(record))

    access = logging.getLogger("uvicorn.access")
    keep, level = Keep(), access.level
    access.addHandler(keep)
    access.setLevel(logging.INFO)
    main = FastAPI()
    subsonic.mount(main)
    server = uvicorn.Server(uvicorn.Config(main, host="127.0.0.1", port=0, log_config=None, lifespan="off"))
    server.install_signal_handlers = lambda: None
    task = asyncio.create_task(server.serve())
    try:
        while not server.started:
            assert not task.done()
            await asyncio.sleep(0.01)
        port = server.servers[0].sockets[0].getsockname()[1]
        token = _token(user.password)
        async with AsyncClient(base_url=f"http://127.0.0.1:{port}", trust_env=False) as c:
            for path, params in (("/rest/ping", {"u": user.name, "p": user.password}),
                                 ("/rest/ping.view", {"u": user.name, **token}),
                                 ("/rest/nothing", {"apiKey": user.password}),
                                 ("/rest", {"apiKey": user.password})):
                await c.get(path, params=params)
    finally:
        server.should_exit = True
        await task
        access.removeHandler(keep)
        access.setLevel(level)
    log = "\n".join(lines)
    assert len(lines) == 4, log
    for secret in (user.password, user.password.replace("-", ""), token["t"], "apiKey", "?"):
        assert secret not in log

    conn = sqlite3.connect(config.DB_PATH)
    try:
        dump = "\n".join(conn.iterdump())
    finally:
        conn.close()
    assert user.password not in dump and user.password.replace("-", "") not in dump


# ── formats ─────────────────────────────────────────────────────────────────

# Valid parameters for every name; `{list}` is a playlist made for the call.
PARAMS: dict[str, dict] = {name: {} for name in HANDLERS}
PARAMS.update({
    "getMusicDirectory": {"id": FIRST_LIGHT}, "getArtist": {"id": artist_id(OWLS)}, "getAlbum": {"id": FIRST_LIGHT},
    "getSong": {"id": "sub01"}, "getArtistInfo": {"id": artist_id(OWLS)}, "getArtistInfo2": {"id": artist_id(OWLS)},
    "getAlbumInfo": {"id": FIRST_LIGHT}, "getAlbumInfo2": {"id": FIRST_LIGHT},
    "getAlbumList": {"type": "newest"}, "getAlbumList2": {"type": "alphabeticalByName"},
    "getRandomSongs": {"genre": "Rock"}, "getSongsByGenre": {"genre": "Rock"}, "getTopSongs": {"artist": OWLS},
    "getSimilarSongs": {"id": "sub01"}, "getSimilarSongs2": {"id": artist_id(OWLS)},
    "search2": {"query": "alpha"}, "search3": {"query": ""},
    "getPlaylist": {"id": "{list}"}, "createPlaylist": {"playlistId": "{list}", "songId": ["sub01", "sub02"]},
    "updatePlaylist": {"playlistId": "{list}", "comment": "hello"}, "deletePlaylist": {"id": "{list}"},
    "stream": {"id": "sub01"}, "download": {"id": "sub01"}, "getCoverArt": {"id": "sub01"},
    "getLyrics": {"title": "Alpha", "artist": OWLS}, "getLyricsBySongId": {"id": "sub01"},
    "scrobble": {"id": "sub01", "time": "1700000000000"}, "star": {"id": "sub01"}, "unstar": {"id": "sub01"},
    "savePlayQueue": {"id": ["sub01", "sub02"], "current": "sub02", "position": "1500"},
})
_BINARY = {"stream", "download", "getCoverArt", "getAvatar"}
_CHANGES = {"changed", "lastModified", "lastUsedAt", "played"}


def _same(element: ET.Element, value: dict, where: str) -> None:
    """The XML element says what the JSON object says."""
    attributes, children = dict(element.attrib), list(element)
    for key, item in value.items():
        here = f"{where}.{key}"
        if isinstance(item, list):
            found = [c for c in children if c.tag == NS + key]
            assert len(found) == len(item), here
            for child, one in zip(found, item):
                if isinstance(one, dict):
                    _same(child, one, here)
                else:
                    assert child.text == str(one), here
        elif isinstance(item, dict):
            _same(element.find(NS + key), item, here)
        elif key == "value":
            assert (element.text or "") == str(item), here
        else:
            expected = str(item).lower() if isinstance(item, bool) else str(item)
            got = attributes.pop(key)
            assert key in _CHANGES or got == expected, here
    assert not attributes, (where, attributes)


async def test_every_name_answers_in_xml_and_json(rest, client, user, monkeypatch):
    async def photo(name: str) -> str:
        return "https://images.example/a.jpg"

    monkeypatch.setattr("nocturne_api.subsonic.routes.get_artist_image", photo)

    async def a_list() -> str:
        r = await client.post("/playlists", json={"name": "Mine", "trackIds": ["sub01"]}, headers=user.headers)
        return r.json()["id"]

    kept = await a_list()
    assert set(PARAMS) == set(HANDLERS)
    for name, params in PARAMS.items():
        answers = []
        # A first, unread call so that both formats see the same state.
        for fmt in (None, "xml", "json"):
            target = await a_list() if name == "deletePlaylist" else kept
            given = {k: target if v == "{list}" else v for k, v in params.items()}
            answers.append(await rest.get(f"/rest/{name}.view", params=user.auth(f=fmt or "json", **given)))
        _, as_xml, as_json = answers
        for r in answers:
            assert SECRET_DIR.encode() not in r.content, name
        if name in _BINARY and name != "getAvatar":
            assert as_xml.status_code == 200 and as_xml.content, name
            continue
        assert as_xml.headers["content-type"].startswith("text/xml"), name
        root = ET.fromstring(as_xml.content)
        assert root.tag == NS + "subsonic-response", name
        body = as_json.json()["subsonic-response"]
        assert body["status"] == ("failed" if name == "getAvatar" else "ok"), (name, body)
        _same(root, body, name)


async def test_jsonp_unknown_names_head_and_form_post(rest, user):
    r = await rest.get("/rest/ping", params=user.auth(f="jsonp", callback="app.on_$1"))
    assert r.headers["content-type"].startswith("application/javascript")
    assert r.text.startswith("app.on_$1(") and json.loads(r.text[10:-2])["subsonic-response"]["status"] == "ok"
    for callback in ("alert(1)//", ""):
        r = await rest.get("/rest/ping", params=user.auth(f="jsonp", callback=callback))
        assert ET.fromstring(r.content).get("status") == "failed" and "alert" not in r.text

    for path in ("/rest/getVideos", "/rest/ping/extra", "/rest/"):
        r = await rest.get(path, params=user.auth())
        assert r.status_code == 404, path
        assert r.json()["subsonic-response"]["error"] == {"code": 0, "message": "Not implemented."}
    assert (await rest.head("/rest/ping", params=user.auth())).status_code == 200
    assert (await rest.put("/rest/ping", params=user.auth())).status_code == 405

    # Parameters of the address and of the body add up.
    r = await rest.post("/rest/savePlayQueue?id=sub01", data={**user.auth(), "id": ["sub02"]})
    assert r.json()["subsonic-response"]["status"] == "ok"
    queue = (await _ok(rest, user, "getPlayQueue"))["playQueue"]
    assert [s["id"] for s in queue["entry"]] == ["sub01", "sub02"]
    r = await rest.post("/rest/ping", data={"u": user.name, "p": "x" * (1024 * 1024 + 1)})
    assert r.status_code == 413


async def test_unexpected_failure(rest, user, monkeypatch, caplog):
    def broken(call):
        raise RuntimeError("boom")

    monkeypatch.setitem(HANDLERS, "ping", broken)
    body = await _call(rest, user, "ping")
    assert body["error"] == {"code": 0, "message": "Internal server error."}
    assert "Unhandled error in /rest/ping" in caplog.text and user.password not in caplog.text


# ── what an app does ────────────────────────────────────────────────────────

async def test_a_walk_through_like_an_app(rest, client, user):
    await _ok(rest, user, "ping")
    index = (await _ok(rest, user, "getArtists"))["artists"]["index"]
    by_letter = {i["name"]: [a["name"] for a in i["artist"]] for i in index}
    assert by_letter == {"E": [ELAN], "M": [MARA], "N": [OWLS], "#": ["99 Problems"]}

    artist = (await _ok(rest, user, "getArtist", id=artist_id(OWLS)))["artist"]
    assert artist["albumCount"] == 1 and artist["roles"] == ["albumartist", "artist"]
    album = (await _ok(rest, user, "getAlbum", id=artist["album"][0]["id"]))["album"]
    assert album["id"] == FIRST_LIGHT and album["songCount"] == 2 and album["duration"] == 200
    assert [s["title"] for s in album["song"]] == ["Alpha", "Beta"]

    song = (await _ok(rest, user, "getSong", id="sub01"))["song"]
    assert song["path"] == f"{OWLS}/First Light/Alpha.mp3"
    assert (song["albumId"], song["artistId"], song["parent"]) == (FIRST_LIGHT, artist_id(OWLS), FIRST_LIGHT)
    assert (song["size"], song["suffix"], song["contentType"], song["bitRate"]) == (len(AUDIO), "mp3", "audio/mpeg", 1)
    assert (song["year"], song["genre"], song["explicitStatus"]) == (2020, "Rock", "explicit")
    assert song["displayArtist"] == f"{OWLS}, {MARA}" and song["displayAlbumArtist"] == OWLS
    assert "starred" not in song and "played" not in song and song["playCount"] == 0

    r = await rest.get("/rest/getCoverArt", params=user.auth(id=song["coverArt"], size=300))
    assert r.status_code == 200 and r.headers["content-type"].startswith("image/")
    assert "immutable" in r.headers["cache-control"]
    for wanted in (FIRST_LIGHT, artist_id(OWLS), "sub01"):
        r = await rest.get("/rest/getCoverArt", params=user.auth(id=wanted))
        assert r.status_code == 200 and "immutable" not in r.headers["cache-control"], wanted
    r = await rest.get("/rest/getCoverArt", params=user.auth(id="sub04"))
    assert r.json()["subsonic-response"]["error"]["code"] == 70

    r = await rest.get("/rest/stream", params=user.auth(id="sub01", maxBitRate=128, format="mp3"),
                       headers={"Range": "bytes=10-19"})
    assert r.status_code == 206 and r.content == AUDIO[10:20]
    assert r.headers["content-range"] == f"bytes 10-19/{len(AUDIO)}"
    r = await rest.get("/rest/download", params=user.auth(id="sub01"))
    assert r.content == AUDIO and r.headers["content-disposition"].endswith("Alpha.mp3")

    await _ok(rest, user, "star", id="sub01")
    assert [s["id"] for s in (await _ok(rest, user, "getStarred2"))["starred2"]["song"]] == ["sub01"]
    assert (await client.get("/library/liked", headers=user.headers)).json()["items"][0]["id"] == "sub01"
    for params in ({"albumId": FIRST_LIGHT}, {"artistId": artist_id(OWLS)}, {"id": FIRST_LIGHT}):
        assert (await _call(rest, user, "star", **params))["error"]["code"] == 0
    assert (await _call(rest, user, "star", id="nope"))["error"]["code"] == 70
    await _ok(rest, user, "unstar", id="sub01")
    assert (await _ok(rest, user, "getStarred"))["starred"]["song"] == []

    for _ in range(2):  # streaming is not a play, and the same scrobble counts once
        await _ok(rest, user, "scrobble", id=["sub01", "sub02"], time=["1700000000000", "1700000100000"])
    await _ok(rest, user, "scrobble", id="sub03", submission="false")
    with connect() as conn:
        plays = conn.execute("SELECT track_id, played_at, seconds FROM v1_plays WHERE user_id=? ORDER BY played_at",
                             (user.id,)).fetchall()
    assert [tuple(p) for p in plays] == [("sub01", "2023-11-14T22:13:20+00:00", 100),
                                         ("sub02", "2023-11-14T22:15:00+00:00", 100)]
    song = (await _ok(rest, user, "getSong", id="sub01"))["song"]
    assert song["playCount"] == 1 and song["played"] == "2023-11-14T22:13:20+00:00"
    for kind in ("frequent", "recent"):
        found = (await _ok(rest, user, "getAlbumList2", type=kind))["albumList2"]["album"]
        assert [a["id"] for a in found] == [FIRST_LIGHT]

    made = (await _ok(rest, user, "createPlaylist", name="Road", songId=["sub01", "sub02"]))["playlist"]
    assert made["owner"] == user.name and made["public"] is False and made["readonly"] is False
    assert made["songCount"] == 2 and made["duration"] == 200 and made["coverArt"].startswith("sub01~")
    pid = made["id"]
    await _ok(rest, user, "updatePlaylist", playlistId=pid, songIndexToRemove="0", songIdToAdd="sub03",
              name="Trip", public="true")
    got = (await _ok(rest, user, "getPlaylist", id=pid))["playlist"]
    assert [s["id"] for s in got["entry"]] == ["sub02", "sub03"] and got["name"] == "Trip" and not got["public"]
    replaced = (await _ok(rest, user, "createPlaylist", playlistId=pid, songId=["sub04"]))["playlist"]
    assert [s["id"] for s in replaced["entry"]] == ["sub04"] and replaced["name"] == "Trip"
    await _ok(rest, user, "deletePlaylist", id=pid)
    assert (await _call(rest, user, "getPlaylist", id=pid))["error"]["code"] == 70


async def test_lyrics(rest, user):
    timed = (await _ok(rest, user, "getLyricsBySongId", id="sub01"))["lyricsList"]["structuredLyrics"][0]
    assert timed["synced"] is True and timed["lang"] == "und" and timed["offset"] == -400
    assert timed["line"] == [{"start": 1000, "value": "first line"}, {"start": 2500, "value": "second line"}]
    plain = (await _ok(rest, user, "getLyricsBySongId", id="sub02"))["lyricsList"]["structuredLyrics"][0]
    assert plain["synced"] is False and plain["line"] == [{"value": "only words"}]
    old = (await _ok(rest, user, "getLyrics", title="alpha", artist=MARA))["lyrics"]
    assert old["value"] == "first line\nsecond line" and old["title"] == "Alpha"
    assert (await _ok(rest, user, "getLyrics", title="Nothing"))["lyrics"] == {}
    assert (await _call(rest, user, "getLyricsBySongId", id="nope"))["error"]["code"] == 70


async def test_songs_without_an_album_are_reachable(rest, user):
    with connect() as conn:
        conn.execute("UPDATE v1_accounts SET language='en' WHERE id=?", (user.id,))
    artist = (await _ok(rest, user, "getArtist", id=artist_id(MARA)))["artist"]
    assert [a["name"] for a in artist["album"]] == ["Loose songs", "First Light"]
    assert artist["albumCount"] == 2
    loose = (await _ok(rest, user, "getAlbum", id=LOOSE_MARA))["album"]
    assert [s["id"] for s in loose["song"]] == ["sub03"] and loose["song"][0]["albumId"] == LOOSE_MARA
    folder = (await _ok(rest, user, "getMusicDirectory", id=artist_id(MARA)))["directory"]
    assert folder["child"][0]["id"] == LOOSE_MARA and folder["child"][0]["isDir"] is True
    root = (await _ok(rest, user, "getMusicDirectory", id="1"))["directory"]
    assert len(root["child"]) == 4
    with connect() as conn:
        conn.execute("UPDATE v1_accounts SET language='es' WHERE id=?", (user.id,))
    assert (await _ok(rest, user, "getAlbum", id=LOOSE_MARA))["album"]["name"] == "Canciones sueltas"


async def test_album_lists_by_year_and_genre(rest, user):
    async def ids(**params) -> list[str]:
        return [a["id"] for a in (await _ok(rest, user, "getAlbumList2", **params))["albumList2"]["album"]]

    assert await ids(type="byGenre", genre="rock") == [FIRST_LIGHT]
    assert await ids(type="starred") == [] == await ids(type="highest")
    assert len(await ids(type="random", size=2)) == 2
    assert len(await ids(type="newest", size=10, offset=3)) == 1
    assert (await _call(rest, user, "getAlbumList2", type="byYear"))["error"]["code"] == 10
    assert await ids(type="byYear", fromYear=2030, toYear=1990) == []


async def test_one_account_sees_nothing_of_another(rest, client, user):
    other = await _user(client)
    await _ok(rest, user, "star", id="sub01")
    await _ok(rest, user, "scrobble", id="sub01")
    await _ok(rest, user, "savePlayQueue", id="sub01")
    pid = (await _ok(rest, user, "createPlaylist", name="Private", songId="sub01"))["playlist"]["id"]

    assert (await _ok(rest, other, "getStarred2"))["starred2"]["song"] == []
    song = (await _ok(rest, other, "getSong", id="sub01"))["song"]
    assert song["playCount"] == 0 and "starred" not in song and "played" not in song
    assert pid not in json.dumps(await _ok(rest, other, "getPlaylists"))
    for name, params in (("getPlaylist", {"id": pid}), ("updatePlaylist", {"playlistId": pid, "name": "x"}),
                         ("createPlaylist", {"playlistId": pid}), ("deletePlaylist", {"id": pid}),
                         ("getCoverArt", {"id": pid})):
        assert (await _call(rest, other, name, **params))["error"]["code"] == 70, name
    assert "playQueue" not in await _ok(rest, other, "getPlayQueue")
    for name in ("getUser", "getAvatar", "getPlaylists"):
        assert (await _call(rest, other, name, username=user.name))["error"]["code"] == 50


async def test_shared_playlists_are_read_only(rest, user):
    legacy = nova_db.create_playlist("For everyone")
    wire = (await _ok(rest, user, "getPlaylist", id=legacy["id"]))["playlist"]
    assert wire["readonly"] is True and "owner" not in wire
    assert (await _call(rest, user, "deletePlaylist", id=legacy["id"]))["error"]["code"] == 50
    nova_db.delete_playlist(legacy["id"])


async def test_smart_playlists_can_be_heard_but_not_edited(rest, client, user):
    rules = {"match": "all", "rules": [{"field": "artist", "op": "is", "value": [OWLS]}], "sort": "title",
             "order": "desc", "limit": None}
    made = (await client.post("/playlists", json={"name": "Owls only", "rules": rules}, headers=user.headers)).json()
    listed = (await _ok(rest, user, "getPlaylists"))["playlists"]["playlist"]
    wire = next(p for p in listed if p["id"] == made["id"])
    assert (wire["name"], wire["songCount"], wire["duration"], wire["readonly"], wire["public"], wire["owner"]) == (
        "Owls only", 2, 200, True, False, user.name)
    full = (await _ok(rest, user, "getPlaylist", id=made["id"]))["playlist"]
    assert [e["id"] for e in full["entry"]] == ["sub02", "sub01"]
    # Apps only ask again for the lists that say they changed, and this one may have at any time.
    assert full["changed"] > wire["changed"] > full["created"]
    r = await rest.get("/rest/getCoverArt", params=user.auth(id=made["id"], size=100))
    assert r.status_code == 200 and r.headers["content-type"].startswith("image/")
    for name, params in (("updatePlaylist", {"playlistId": made["id"], "songIdToAdd": "sub03"}),
                         ("createPlaylist", {"playlistId": made["id"], "songId": "sub03"}),
                         ("deletePlaylist", {"id": made["id"]})):
        assert (await _call(rest, user, name, **params))["error"]["code"] == 0, name
    other = await _user(client)
    assert made["id"] not in json.dumps(await _ok(rest, other, "getPlaylists"))
    for name in ("getPlaylist", "getCoverArt"):
        assert (await _call(rest, other, name, id=made["id"]))["error"]["code"] == 70, name


async def test_replacing_a_playlist_keeps_repeats_and_never_leaves_it_half_done(rest, user):
    from nocturne_api import playlists as pl
    pid = (await _ok(rest, user, "createPlaylist", name="Mine", songId=["sub01", "sub01"]))["playlist"]["id"]
    assert pl.playlist_track_ids(pid) == ["sub01", "sub01"]
    with pytest.raises(Exception):
        pl._insert_entries(pid, ["sub02", None], replace=True)  # fails half way through
    assert pl.playlist_track_ids(pid) == ["sub01", "sub01"]
    wire = (await _ok(rest, user, "createPlaylist", playlistId=pid, songId=["sub03", "gone", "sub02"]))["playlist"]
    assert [e["id"] for e in wire["entry"]] == ["sub03", "sub02"]
    assert (await _ok(rest, user, "createPlaylist", playlistId=pid))["playlist"]["songCount"] == 0


async def test_empty_search_pages_through_2500_songs(rest, user, tmp_path, monkeypatch):
    _use_library(tmp_path / "big.db", monkeypatch)
    _insert([(f"big{n:04d}", f"Song {n % 900}", f"Band {n % 120}", f"Record {n % 250}" if n % 10 else None,
              180, f"/nowhere/{n}.mp3", None, "2026-01-01T00:00:00+00:00") for n in range(2500)])
    await _ok(rest, user, "search3", query="", songCount=1)  # builds the catalogue
    seen: list[str] = []
    for offset in range(0, 3000, 500):
        started = time.perf_counter()
        found = (await _ok(rest, user, "search3", query='""', songCount=500, songOffset=offset,
                           artistCount=0, albumCount=0))["searchResult3"]
        assert time.perf_counter() - started < 0.25, offset
        seen += [s["id"] for s in found["song"]]
    assert len(seen) == 2500 and len(set(seen)) == 2500


async def test_login_name_is_only_for_its_owner(client, rest, user):
    """A friend's playlist says the name they show, never what they sign in with."""
    from nocturne_api import social
    other = await _user(client)
    pid = (await _ok(rest, user, "createPlaylist", name="Shown", songId=["sub01"]))["playlist"]["id"]
    social.save_settings(user.id, None, {})
    a, b = sorted((user.id, other.id))
    with connect() as conn:
        conn.execute("UPDATE v1_accounts SET display_name='Ana' WHERE id=?", (user.id,))
        conn.execute("UPDATE v1_profiles SET show_profile=1 WHERE user_id=?", (user.id,))
        conn.execute("INSERT INTO v1_friendships(user_a, user_b, requested_by, created_at, accepted_at) VALUES (?,?,?,'now','now')", (a, b, a))
        conn.execute("INSERT INTO v1_profile_playlists(playlist_id, owner_id, published_at) VALUES (?,?,'now')", (pid, user.id))
    assert (await _ok(rest, user, "getPlaylist", id=pid))["playlist"]["owner"] == user.name
    assert (await _ok(rest, other, "getPlaylist", id=pid))["playlist"]["owner"] == "Ana"
