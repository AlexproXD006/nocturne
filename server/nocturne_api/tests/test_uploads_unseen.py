"""Nobody finds out about a song that somebody uploaded for themselves.

Every route there is gets asked, by an account that is trusted, by a limited one, by an administrator and by nobody at
all: about Ana's song by its id, about its album and artist, about the playlist and the profile it is in, and for every
list. What they get must not have a word of it, and must be the same as for a song that has never existed.

The routes come from the app itself. A new one that takes something this file cannot give it makes the test fail: say
in PATH, QUERY or BODY what goes there (Ana's song, if it can), so that it is asked too.
"""
from __future__ import annotations

import asyncio
import contextlib
import json
import re

import httpx
import pytest

import database as nova_db
from nocturne_api import catalog, config, mixes, playlists as pl, ratelimit, settings_store, uploads
from nocturne_api.app import v1_app
from nocturne_api.db import connect
from nocturne_api.ids import album_id, artist_id
from nocturne_api.signing import sign_stream_url
from nocturne_api.subsonic.routes import HANDLERS

from .test_social import befriend, listening, played
from .uploads_kit import ALBUM, ARTIST, LYRICS, TITLE, folder, four, nothing_outside, rest, send, shows_everything  # noqa: F401 - fixtures

NEVER = "0123456789abcdef0123456789abcdef01234567"      # the id of a song that has never been
WORDS = [w.lower() for text in (TITLE, ARTIST, ALBUM, LYRICS) for w in text.split()]

# What goes in each place of a path. `song`, `playlist` and `ana` are filled in.
PATH = {
    "track_id": "{song}", "album_id": "{album}", "artist_id": "{artist}", "playlist_id": "{playlist}", "user_id": "{ana}",
    "entry_id": "{entry}", "mix_id": "daily-1", "token": "{token}", "code": "{room}", "name": "{song}", "model": "htdemucs",
    "version_id": "1", "report_id": "none", "job_id": "{job}", "backup_id": "none", "session_id": "{session}", "platform": "win",
    "import_id": "none", "preset_id": "none", "ask_id": "none", "message_id": "{message}", "video_id": "dQw4w9WgXcQ", "height": "360",
    "password_id": "none",
}
QUERY = {
    "q": TITLE, "name": "x.wav", "sig": "0" * 32, "exp": "99999999999", "to": "en", "link": "none", "seed": "{song}",
    "start": "0", "seconds": "1", "u": "{ana}",
}
BODY = {
    "trackId": "{song}", "trackIds": ["{song}"], "userId": "{ana}", "shared": True, "shareNew": False, "public": False, "on": False,
    "offsetMs": 0, "format": "plain", "content": "x", "versionId": 1, "reason": "other", "action": "dismissed", "items": [{"id": "none"}],
    "ids": ["none"], "url": "https://example.com/x", "username": "nobody-here", "password": "x", "login": "nobody-here", "token": "x",
    "currentPassword": "x", "newPassword": "x", "name": "x", "state": {"track": {"id": "{song}"}, "status": "playing", "position": 1},
    "kind": "playNext", "payload": {"trackIds": ["{song}"]}, "start": 0, "seconds": 1, "title": "x", "lines": [{"text": "x", "start": 0}],
    "playlist": "none", "rules": {"match": "all", "rules": [], "sort": "title", "order": "asc", "limit": None}, "entryIds": ["{entry}"],
    "endpoint": "https://example.com/x", "keys": {"p256dh": "x", "auth": "x"}, "playing": True, "positionMs": 1, "type": "idea", "message": "algo que decir", "done": True, "text": "",
}
# Bodies that are not made of the fields above.
WHOLE = {("PUT", "/me/avatar"): b"x", ("POST", "/diagnostics/crash"): b"{}", ("POST", "/admin/uploads"): b"x",
         ("POST", "/library/uploads"): b"not a song"}
# Fields that would make the request about something else.
NOT_SENT = {("POST", "/playlists"): {"rules"}, ("PUT", "/playlists/{playlist_id}/tracks"): {"entryIds"},
            ("POST", "/friends/requests"): {"invite"}, ("PATCH", "/playlists/{playlist_id}"): {"rules", "name"},
            ("PATCH", "/me"): {"language", "email", "currentPassword"}}
# Left out, and why.
SKIPPED = {
    ("DELETE", "/admin/users/{user_id}"): "Ana would be gone: test_uploads.py deletes an account",
    ("PATCH", "/admin/users/{user_id}"): "Ana could not sign in any more",
    ("POST", "/me/password"): "ends the sessions this test uses",
    ("POST", "/auth/logout"): "ends the sessions this test uses",
    ("PUT", "/admin/settings"): "changes the server for the other requests",
    ("POST", "/admin/sound/refresh"): "work of the server: answers with numbers",
    ("POST", "/admin/lyrics/retry-now"): "work of the server, that goes on after the test: answers that it has started",
    ("POST", "/admin/cleanup/scan"): "work of the server, that goes on after the test: test_uploads.py looks at what it finds",
    ("POST", "/admin/downloads"): "goes out to the internet, and on after the test",
    ("POST", "/admin/imports"): "goes out to the internet, and on after the test",
    ("DELETE", "/friends/{user_id}"): "they would not be friends for the other requests",
    ("PUT", "/friends/{user_id}/block"): "they would not be friends for the other requests",
}


def routes():
    order = {"GET": 0, "HEAD": 1, "POST": 2, "PUT": 3, "PATCH": 4, "DELETE": 5}
    found = [(m, r) for r in v1_app.routes if hasattr(r, "dependant") for m in r.methods if m != "HEAD"]
    return sorted(found, key=lambda x: (order[x[0]], x[1].path))


def fill(value, known: dict):
    if isinstance(value, str):
        return re.sub(r"\{(\w+)\}", lambda m: known[m[1]], value)
    if isinstance(value, list):
        return [fill(v, known) for v in value]
    if isinstance(value, dict):
        return {k: fill(v, known) for k, v in value.items()}
    return value


def request_for(method: str, route, known: dict) -> dict:
    """What to send to a route, or a failure that says what is missing here."""
    def of(table: dict, key: str, where: str):
        assert key in table, f"{method} {route.path}: say in {where} what goes in “{key}”"
        return fill(table[key], known)

    path = re.sub(r"\{(\w+)\}", lambda m: of(PATH, m[1], "PATH"), route.path)
    params = {p.alias: of(QUERY, p.alias, "QUERY") for p in route.dependant.query_params if p.required or p.alias in ("q", "seed")}
    out = {"url": path, "params": params}
    key = (method, route.path)
    if route.path == "/search/lyrics":
        params["q"] = LYRICS
    if key in WHOLE:
        out["content"] = WHOLE[key]
        return out
    for body in route.dependant.body_params:
        fields = getattr(body.type_, "model_fields", None)
        if fields is None:
            continue
        sent = {}
        for name, field in fields.items():
            if name not in NOT_SENT.get(key, ()) and (field.is_required() or name in BODY):
                sent[name] = of(BODY, name, "BODY")
        out["json"] = sent
    return out


def gives_away(response, known: dict, sent: dict) -> list[str]:
    """What of the song there is in an answer, apart from what the request itself said."""
    text = (response.text + json.dumps(dict(response.headers))).lower()
    said = json.dumps(sent, default=str).lower()
    return [w for w in [*WORDS, known["song"], known["album"], known["artist"], folder_name(known)] if w in text and w not in said]


def folder_name(known: dict) -> str:
    return f"uploads/users/{known['ana']}"


async def listen(url: str, person) -> httpx.Response:
    """What an event stream says at first: it would not end by itself."""
    status, body, headers = 200, b"", []

    async def send(message):
        nonlocal status, body, headers
        if message["type"] == "http.response.start":
            status, headers = message["status"], message["headers"]
        body += message.get("body", b"")

    async def receive():
        await asyncio.sleep(60)

    scope = {"type": "http", "method": "GET", "path": url, "raw_path": url.encode(), "query_string": b"", "root_path": "", "scheme": "http",
             "headers": [(k.lower().encode(), v.encode()) for k, v in (person.headers if person else {}).items()],
             "client": ("127.0.0.1", 1), "server": ("testserver", 80), "http_version": "1.1"}
    with contextlib.suppress(asyncio.TimeoutError):
        await asyncio.wait_for(v1_app(scope, receive, send), 0.4)
    return httpx.Response(status, headers=headers, content=body)


async def settle(client, person, method: str, route, known: dict):
    ratelimit._windows.clear()
    sent = request_for(method, route, known)
    url = sent.pop("url")
    if route.path.endswith("/events"):
        return await listen(url, person), {"url": url}
    response = await client.request(method, url, headers=person.headers if person else {}, **sent)
    return response, {"url": url, **{k: v for k, v in sent.items() if k != "content"}}


@pytest.fixture
async def world(four, client, monkeypatch):  # noqa: F811 - the fixture
    """Two songs of Ana's. One has always been private. The other was everybody's for a while, long enough for the rest
    to like it, listen to it, keep it, be sent it and have it in their mixes; and she has taken it back."""
    ana, bruno, carla, admin = four.ana, four.bruno, four.carla, four.admin
    monkeypatch.setattr(settings_store, "youtube_enabled", lambda: False)
    monkeypatch.setattr(mixes, "MIN_TRACKS", 1)
    with nova_db.connect() as lib:      # something for the lists to have
        lib.executemany("INSERT INTO tracks(id, title, artist, album, duration, file_path, added_at) VALUES (?,?,?,?,100,?,?)",
                        [(f"up-{n}", f"Corriente {n}", "Otra Gente", "Disco Normal", f"/tmp/up-{n}.mp3", f"2026-12-0{n}T00:00:00+00:00")
                         for n in range(1, 5)])
    await befriend(ana, bruno)      # Carla cannot: her account is limited
    await befriend(ana, admin)
    await shows_everything(ana, bruno, admin)
    songs = []
    for _ in range(2):
        song = (await send(ana))["track"]["id"]
        await ana("PATCH", f"/library/uploads/{song}", json={"album": ALBUM})
        await ana("PUT", f"/tracks/{song}/lyrics", json={"format": "plain", "content": f"{LYRICS}\n{LYRICS} otra vez"})
        songs.append(song)
    private, taken_back = songs

    playlist = (await ana("POST", "/playlists", 201, json={"name": "Lista de Ana", "trackIds": ["up-1", *songs, "up-2"]}))["id"]
    await ana("PUT", f"/playlists/{playlist}/profile", json={"on": True})
    await ana("PUT", f"/playlists/{playlist}/open", json={"on": True})
    token = (await ana("PUT", f"/playlists/{playlist}/share", json={"public": True}))["shareUrl"].rsplit("/", 1)[-1]
    await ana("PUT", f"/playlists/{playlist}/editors/{bruno.id}", 204)
    played(ana, private, 50)
    listening(ana, {"track": {"id": private, "title": TITLE}, "status": "playing"})
    await ana("PUT", f"/tracks/{private}/liked", 204)

    await ana("POST", f"/library/uploads/{taken_back}/publish")
    await admin("POST", f"/admin/uploads/{taken_back}/approve")
    message = (await ana("POST", f"/friends/{bruno.id}/songs", 201, json={"trackId": taken_back, "note": "toma"}))["id"]
    links = {}
    for person in (bruno, carla, admin):
        await person("PUT", f"/tracks/{taken_back}/liked", 204)
        await person("PUT", f"/library/songs/{taken_back}", 204)
        await person("POST", f"/tracks/{taken_back}/played", 204, json={"playedSeconds": 30})
        assert taken_back in json.dumps(await person("POST", "/mixes/refresh")) or mixes._cached(person.id)
        links[person.id] = (await person("GET", f"/tracks/{taken_back}/stream"))["url"]
    await admin("PATCH", f"/admin/tracks/{taken_back}", json={"title": f"{TITLE} (corregida)"})
    theirs = (await bruno("POST", "/playlists", 201, json={"name": "Lista de Bruno", "trackIds": [taken_back, "up-3"]}))["id"]
    room = (await ana("POST", "/together", 201, json={}))["code"]
    await bruno("POST", f"/together/{room}/join")
    await ana("PUT", f"/together/{room}/state", 204, json={"trackId": taken_back, "playing": True})
    await ana("POST", f"/library/uploads/{taken_back}/unpublish")

    with nova_db.connect() as lib:
        entry = {r["track_id"]: r["entry_id"] for r in lib.execute("SELECT * FROM playlist_tracks WHERE playlist_id=?", (playlist,))}
    with connect() as conn:
        conn.execute("INSERT INTO v1_jobs(id, kind, source, title, status, created_at, created_by, track_ids) VALUES (?,?,?,?,?,?,?,?)",
                     ("job_up", "stems", f"{private}:htdemucs", f"Stems: {ARTIST} - {TITLE}", "done", "2026-12-28", ana.id, json.dumps([private])))
        conn.execute("INSERT INTO v1_track_clips(track_id, video_id, sync, coverage, checked_at) VALUES (?,?,'[]',1,9999999999)", (private, "dQw4w9WgXcQ"))
        conn.execute("INSERT INTO v1_stems(track_id, model, size_bytes, created_at, last_used_at) VALUES (?,'htdemucs',1,'x','x')", (private,))
    common = {"album": album_id(ALBUM, ARTIST), "artist": artist_id(ARTIST), "playlist": playlist, "ana": ana.id, "token": token,
              "room": room, "job": "job_up", "session": f"s-{ana.id}", "message": message}
    yield {
        "people": four, "links": links, "songs": songs, "playlist": playlist, "theirs": theirs, "taken_back": taken_back, "private": private,
        "known": [{**common, "song": song, "entry": entry[song]} for song in songs],
        "never": {**common, "song": NEVER, "entry": "never", "job": "job_never", "album": "al_never", "artist": "ar_never"},
    }
    with connect() as conn:
        conn.execute("DELETE FROM v1_jobs WHERE id='job_up'")
        for table in ("v1_track_clips", "v1_stems"):
            conn.execute(f"DELETE FROM {table} WHERE track_id=?", (private,))


@pytest.mark.parametrize("who", ["bruno", "carla", "admin", "nobody"])
async def test_no_route_gives_it_away(world, client, who):
    person = getattr(world["people"], who, None)
    before = [t async for t in _what_ana_has(world)]
    failures = []
    for method, route in routes():
        if (method, route.path) in SKIPPED:
            continue
        if who == "admin" and (method, route.path) == ("DELETE", "/playlists/{playlist_id}"):
            continue        # they may, and Ana's would be gone
        about_a_song = any(p in route.path for p in ("{track_id}", "{album_id}", "{artist_id}", "{job_id}", "{entry_id}"))
        if about_a_song:
            expected, _ = await settle(client, person, method, route, world["never"])
        for known in world["known"]:
            got, sent = await settle(client, person, method, route, known)
            told = gives_away(got, known, sent)
            if told:
                failures.append(f"{method} {route.path} -> {got.status_code} gives away {told}: {got.text[:300]}")
            if about_a_song and (got.status_code, _code(got)) != (expected.status_code, _code(expected)):
                failures.append(f"{method} {route.path} -> {got.status_code} {_code(got)}, but {expected.status_code} {_code(expected)}"
                                " for a song that has never been")
            if got.status_code >= 500 and got.status_code not in (501, 502, 503):
                failures.append(f"{method} {route.path} -> {got.status_code}: {got.text[:300]}")
    assert not failures, "\n".join(failures)
    assert [t async for t in _what_ana_has(world)] == before, "and nothing of hers has changed"


def _code(response):
    try:
        body = response.json()
    except ValueError:
        return None
    return body.get("code") if isinstance(body, dict) else None


async def _what_ana_has(world):
    ana = world["people"].ana
    for song in world["songs"]:
        track = await ana("GET", f"/library/tracks/{song}")
        yield track["title"], track["album"]["title"], (await ana("GET", f"/tracks/{song}/lyrics"))["plain"]
    yield [t["id"] for t in (await ana("GET", f"/playlists/{world['playlist']}"))["tracks"] if t["id"] in world["songs"]]


async def test_the_words_of_this_test_would_be_noticed(world, client):
    """The same questions, asked by Ana: were they badly made, the test above would prove nothing."""
    ana, noticed = world["people"].ana, set()
    for method, route in routes():
        if method == "GET" and (method, route.path) not in SKIPPED:
            for known in world["known"]:
                got, sent = await settle(client, ana, method, route, known)
                if gives_away(got, known, sent):
                    noticed.add(route.path)
    assert {"/library/songs", "/library/tracks", "/library/liked", "/library/sync", "/library/albums", "/library/artists", "/library/genres",
            "/library/uploads", "/library/tracks/{track_id}", "/albums/{album_id}", "/artists/{artist_id}",
            "/artists/{artist_id}/tracks", "/artists/{artist_id}/image", "/tracks/{track_id}/lyrics", "/tracks/{track_id}/offline-manifest",
            "/tracks/{track_id}/download", "/tracks/{track_id}/stems", "/search", "/search/lyrics", "/home", "/stats/summary",
            "/playlists/{playlist_id}", "/mixes/{mix_id}"} - {"/library/genres", "/tracks/{track_id}/stems"} <= noticed


@pytest.mark.parametrize("who", ["bruno", "carla", "admin"])
async def test_nor_do_the_apps_that_speak_subsonic(world, rest, who):  # noqa: F811 - the fixture
    person, ana = getattr(world["people"], who), world["people"].ana
    failures, noticed = [], set()
    for name in HANDLERS:
        for known in world["known"]:
            def asked(k):
                return {"query": TITLE, "title": TITLE, "artist": ARTIST, "genre": "x", "type": "newest", "size": 0, "songId": k["song"],
                        "id": k["playlist"] if name in ("getPlaylist",) else k["song"], "submission": "false",
                        **({"name": "Nueva"} if name == "createPlaylist" else {}),
                        **({"playlistId": world["theirs"], "songIdToAdd": k["song"]} if name == "updatePlaylist" else {})}
            if name == "deletePlaylist":
                continue
            ratelimit._windows.clear()
            sent = asked(known)
            got = await rest(person, name, **sent)
            if name not in ("getPlaylist", "savePlayQueue") and (told := gives_away(got, known, sent)):
                failures.append(f"{name} gives away {told}: {got.text[:300]}")
            if name == "getPlaylist" and (told := gives_away(got, known, {})):
                failures.append(f"{name} gives away {told}: {got.text[:300]}")
            if name in ("getSong", "stream", "download", "getCoverArt", "getLyricsBySongId", "getMusicDirectory", "getAlbumInfo",
                        "getArtistInfo", "getSimilarSongs", "getSimilarSongs2", "scrobble", "star"):
                other = await rest(person, name, **asked(world["never"]))
                if (got.status_code, got.text) != (other.status_code, other.text):
                    failures.append(f"{name} is not the same as for a song that has never been: {got.text[:200]} / {other.text[:200]}")
            for wanted in ("album", "artist"):
                got = await rest(person, name, id=known[wanted], type="alphabeticalByName", query=ARTIST, artist=ARTIST, submission="false")
                if told := gives_away(got, known, {"id": known[wanted], "artist": ARTIST}):
                    failures.append(f"{name} of the {wanted} gives away {told}: {got.text[:300]}")
            if gives_away(await rest(ana, name, **sent), known, sent):
                noticed.add(name)
    assert not failures, "\n".join(failures)
    assert {"getSong", "getAlbumList", "getRandomSongs", "search3", "getStarred", "getPlaylist", "getLyrics"} - {"getRandomSongs", "search3",
            "getAlbumList"} <= noticed


async def test_the_links_somebody_had_stop_working(world, client):
    for person_id, url in world["links"].items():
        assert (await client.get(url.split("/v1", 1)[1])).status_code == 404, "it was everybody's when the link was made"
    ana, song = world["people"].ana, world["taken_back"]
    hers = (await ana("GET", f"/tracks/{song}/stream"))["url"].split("/v1", 1)[1]
    assert (await client.get(hers)).status_code == 200
    bruno = world["people"].bruno.id
    assert (await client.get(hers.replace(f"&u={ana.id}", ""))).status_code == 403
    assert (await client.get(hers.replace(f"&u={ana.id}", f"&u={bruno}"))).status_code == 403
    with uploads.viewing({"id": bruno, "role": "user"}):
        forged = sign_stream_url(song)[0].split("/v1", 1)[1]
    assert (await client.get(forged)).status_code == 404, "signed for somebody who may not have it"


async def test_what_the_server_works_out_once_is_not_shared(world):
    """Whoever asks first after a change, the rest don't get what that one sees."""
    people = world["people"]
    seen = {}
    for first, second in ((people.ana, people.bruno), (people.bruno, people.ana), (people.admin, people.ana), (people.ana, people.admin)):
        with nova_db.connect() as lib:
            nova_db.bump_library_version(lib)
        for person in (first, second):
            seen[person.id] = json.dumps([await person("GET", "/search", params={"q": TITLE}), (await person("GET", "/library/sync")),
                                          await person("GET", "/library/artists"), await person("GET", "/home"),
                                          await person("GET", "/search", params={"q": LYRICS})])
        for person in (people.bruno, people.admin):
            assert ARTIST not in seen.get(person.id, "") and TITLE not in seen.get(person.id, "")
        assert TITLE in seen[people.ana.id]
    assert not [a for a in catalog.current().artists.values() if a.name == ARTIST] or uploads.seen() is None


async def test_a_playlist_with_songs_somebody_does_not_know_of(world):
    """Bruno fills Ana's playlist: he moves, takes out and adds what he sees, and what he doesn't stays in its place."""
    ana, bruno, playlist = world["people"].ana, world["people"].bruno, world["playlist"]

    async def order(person):
        return [t["id"] for t in (await person("GET", f"/playlists/{playlist}"))["tracks"]]

    private, taken_back = world["songs"]
    assert await order(ana) == ["up-1", private, taken_back, "up-2"] and await order(bruno) == ["up-1", "up-2"]
    seen = await bruno("GET", f"/playlists/{playlist}")
    assert seen["trackCount"] == 2
    entries = [t["entryId"] for t in seen["tracks"]]
    await bruno("PUT", f"/playlists/{playlist}/tracks", json={"entryIds": entries[::-1]})
    assert await order(ana) == ["up-2", private, taken_back, "up-1"] and await order(bruno) == ["up-2", "up-1"]
    await bruno("PUT", f"/playlists/{playlist}/tracks", json={"trackIds": ["up-1", "up-2"]})
    assert await order(ana) == ["up-1", private, taken_back, "up-2"]
    hidden = next(t["entryId"] for t in (await ana("GET", f"/playlists/{playlist}"))["tracks"] if t["id"] == private)
    await bruno("DELETE", f"/playlists/{playlist}/entries/{hidden}", 404)
    await bruno("DELETE", f"/playlists/{playlist}/tracks/{private}", 204)       # as for any song that is not there
    added = await bruno("POST", f"/playlists/{playlist}/tracks", json={"trackIds": [private, "up-3", NEVER]})
    assert added["added"] == ["up-3"] and added["skipped"] == [private, NEVER]
    assert await order(ana) == ["up-1", private, taken_back, "up-2", "up-3"]
    pl_songs = (await ana("GET", f"/playlists/{playlist}"))["tracks"]
    with uploads.viewing({"id": bruno.id, "role": "user"}):
        pl.replace_tracks(playlist, ["up-4", "up-1"], by=bruno.id)          # what an app that speaks Subsonic does
    assert await order(ana) == ["up-4", private, taken_back, "up-1"], pl_songs


async def test_the_lock_holds_without_its_table(world, client):
    """An older copy of one database is put back, or the table is lost: they are still only hers."""
    people = world["people"]
    await people.ana("POST", f"/library/uploads/{world['private']}/publish")
    await people.admin("POST", f"/admin/uploads/{world['private']}/approve")
    await people.bruno("GET", f"/library/tracks/{world['private']}")
    with connect() as conn:
        conn.execute("ALTER TABLE v1_uploads RENAME TO v1_uploads_away")
        conn.execute("DELETE FROM v1_song_scope")
    uploads.restored()
    try:
        for song in world["songs"]:
            for person in (people.bruno, people.carla, people.admin):
                await person("GET", f"/library/tracks/{song}", 404)
                assert song not in json.dumps(await person("GET", "/library/songs", params={"limit": 5000}))
            await people.ana("GET", f"/library/tracks/{song}")
    finally:
        with connect() as conn:
            conn.execute("ALTER TABLE v1_uploads_away RENAME TO v1_uploads")
        uploads.restored()


async def test_a_file_left_in_the_folder_of_an_account_is_not_everybodys(world):
    import downloader
    from .uploads_kit import wav
    left = folder(world["people"].ana) / "dejado.wav"
    left.write_bytes(wav())
    added = downloader.scan_and_upsert(config.MUSIC_ROOT)
    assert not [t for t in added if "/uploads/users/" in t["file_path"]]
