"""Uploading your own music: what gets in, how much, who decides, and what is left when it goes."""
from __future__ import annotations

import asyncio
import json
import os
import shutil
from collections import namedtuple
from pathlib import Path

import pytest

import database as nova_db
from nocturne_api import backups, cleanup, config, listenbrainz, ownership, routes_uploads, stems, together, uploads, youtube
from nocturne_api.auth import get_account_by_id
from nocturne_api.db import connect

from .test_social import befriend, listening, played
from .uploads_kit import ALBUM, ARTIST, TITLE, files, folder, four, nothing_outside, rest, send, shows_everything, wav  # noqa: F401 - fixtures


async def uploaded(person, **kw) -> str:
    return (await send(person, **kw))["track"]["id"]


# ── Getting in ───────────────────────────────────────────────────────────────

@pytest.mark.parametrize("who", ["ana", "carla", "admin"])
async def test_anybody_uploads_and_hears_it_everywhere(four, client, rest, who):  # noqa: F811 - the fixtures
    person = getattr(four, who)
    sent = await send(person)
    track = sent["track"]
    assert (track["title"], track["artists"][0]["name"], track["upload"]) == (TITLE, ARTIST, "private")
    assert (sent["status"], sent["bytes"], sent["rejected"]) == ("private", len(wav()), False)
    mine = await person("GET", "/library/uploads")
    assert [i["track"]["id"] for i in mine["items"]] == [track["id"]]
    assert (mine["usedBytes"], mine["limitBytes"], mine["enabled"]) == (len(wav()), 3 * 1024 ** 3, True)
    url = (await person("GET", f"/tracks/{track['id']}/stream"))["url"].split("/v1", 1)[1]
    assert (await client.get(url)).content == wav()
    assert (await client.get(url, headers={"Range": "bytes=0-3"})).content == b"RIFF"
    assert track["id"] in {t["id"] for t in (await person("GET", "/library/sync"))["tracks"]}
    assert (await rest(person, "stream", id=track["id"])).content == wav()
    found = (await rest(person, "search3", query=TITLE)).json()["subsonic-response"]["searchResult3"]
    assert [s["id"] for s in found["song"]] == [track["id"]]
    assert (await person("GET", f"/library/songs/{track['id']}/scope")) | {"addedAt": None, "addedBy": None} == {
        "upload": "private", "inLibrary": True, "scope": "private", "mine": True, "addedBy": None, "addedAt": None,
        "canShare": False, "canRemove": False}


async def test_nobody_without_an_account_uploads(four, client):  # noqa: F811
    r = await client.post("/library/uploads", params={"name": "a.wav"}, content=wav())
    assert r.status_code == 401 and not (Path(config.MUSIC_ROOT) / "uploads" / "users" / "None").exists()


@pytest.mark.parametrize("name, body, code", [
    ("a.exe", wav(), "unsupported_media_type"), ("a", wav(), "unsupported_media_type"),
    ("a.mp3", b"<html>not a song</html>" * 100, "unsupported_media_type"), ("a.flac", b"", "unsupported_media_type"),
    ("a.wav", wav(0), "unsupported_media_type"),
])
async def test_only_songs_get_in(four, name, body, code):  # noqa: F811
    assert (await send(four.ana, name, body, 415))["code"] == code
    assert files(four.ana) == [] and (await four.ana("GET", "/library/uploads"))["usedBytes"] == 0


@pytest.mark.parametrize("name", ["../../../etc/passwd.wav", "..\\..\\x.wav", "/abs/olute.wav", "a\x00b\nc.wav", "…" * 200 + ".wav",
                                  "漢" * 300 + ".wav", "🎵.wav", ".wav.wav", "../users/otra/x.wav", "%2e%2e%2fx.wav"])
async def test_a_wicked_name_stays_in_the_folder(four, name):  # noqa: F811
    await send(four.ana, name)
    [file] = files(four.ana)
    assert file.endswith(".wav") and len(file.encode()) <= 255 and "/" not in file
    with uploads.as_server():
        [row] = nova_db.get_uploaded_tracks()
    assert Path(row["file_path"]).resolve() == folder(four.ana).resolve() / file


async def test_the_message_is_in_the_language_of_the_account(four):  # noqa: F811
    with connect() as conn:
        conn.execute("UPDATE v1_accounts SET language=NULL WHERE id=?", (four.ana.id,))
    spanish = await send(four.ana, "a.txt", status=415)
    with connect() as conn:
        conn.execute("UPDATE v1_accounts SET language='en' WHERE id=?", (four.ana.id,))
    english = await send(four.ana, "a.txt", status=415)
    assert spanish["message"] != english["message"] and "canción" in spanish["message"] and "song" in english["message"]


# ── How much ─────────────────────────────────────────────────────────────────

async def test_the_limit_is_exact(four, monkeypatch):  # noqa: F811
    size = len(wav())
    monkeypatch.setattr(config, "USER_UPLOAD_BYTES", 2 * size)
    first = await uploaded(four.ana)
    await uploaded(four.ana)
    assert (await four.ana("GET", "/library/uploads"))["usedBytes"] == 2 * size
    assert (await send(four.ana, status=413))["code"] == "quota_exceeded"
    await uploaded(four.bruno)      # each has their own
    await four.ana("DELETE", f"/library/uploads/{first}", 204)
    monkeypatch.setattr(config, "USER_UPLOAD_BYTES", 2 * size - 1)
    assert (await send(four.ana, status=413))["code"] == "quota_exceeded"
    monkeypatch.setattr(config, "USER_UPLOAD_BYTES", 2 * size)
    await uploaded(four.ana)
    assert len(files(four.ana)) == 2


async def test_a_size_that_is_not_told_is_found_out(four, monkeypatch):  # noqa: F811
    """Without content-length the file is given up as soon as it goes over."""
    monkeypatch.setattr(config, "UPLOAD_MAX_BYTES", 10_000)
    given = 0

    async def pieces():
        nonlocal given
        for _ in range(1000):
            given += 1000
            yield b"x" * 1000
    assert (await send(four.ana, body=pieces(), status=413))["code"] == "payload_too_large"
    assert files(four.ana) == []
    assert (await send(four.ana, body=wav(5), status=413))["code"] == "payload_too_large"


async def test_a_full_disk(four, monkeypatch):  # noqa: F811
    monkeypatch.setattr(config, "UPLOAD_MIN_FREE_BYTES", 5 * 1024 ** 3)
    Usage = namedtuple("Usage", "total used free")
    monkeypatch.setattr(shutil, "disk_usage", lambda p: Usage(10 ** 12, 0, 5 * 1024 ** 3 + len(wav()) - 1))
    assert (await send(four.ana, status=507))["code"] == "disk_full"
    monkeypatch.setattr(shutil, "disk_usage", lambda p: Usage(10 ** 12, 0, 5 * 1024 ** 3 + len(wav())))
    await uploaded(four.ana)


async def test_turned_off(four, client, monkeypatch):  # noqa: F811
    song = await uploaded(four.ana)
    assert (await client.get("/info")).json()["capabilities"]["userUploads"] is True
    monkeypatch.setattr(config, "USER_UPLOAD_BYTES", 0)
    assert (await client.get("/info")).json()["capabilities"]["userUploads"] is False
    assert (await send(four.ana, status=403))["code"] == "uploads_disabled"
    mine = await four.ana("GET", "/library/uploads")
    assert mine["enabled"] is False and len(mine["items"]) == 1, "what was there is still theirs"
    await four.ana("DELETE", f"/library/uploads/{song}", 204)


async def test_two_at_once_do_not_take_the_same_room(four, monkeypatch):  # noqa: F811
    size = len(wav())
    monkeypatch.setattr(config, "USER_UPLOAD_BYTES", size)
    go = asyncio.Event()

    async def slowly():
        yield wav()[:100]
        await go.wait()
        yield wav()[100:]
    first = asyncio.create_task(uploaded(four.ana, body=slowly()))
    while not files(four.ana):
        await asyncio.sleep(0.01)
    assert (await send(four.ana, status=409))["code"] == "upload_in_progress"
    monkeypatch.setattr(routes_uploads, "_uploading", {four.ana.id})
    await uploaded(four.bruno)      # somebody else's does not wait
    go.set()
    await first
    assert (await four.ana("GET", "/library/uploads"))["usedBytes"] == size


async def test_cut_off_half_way_leaves_nothing(four, client):  # noqa: F811
    from starlette.requests import ClientDisconnect

    from nocturne_api.app import v1_app

    async def ask(messages):
        """The request as the server hands it over: here the connection can break."""
        out = []

        async def receive():
            if not messages:
                raise ClientDisconnect()
            return messages.pop(0)

        async def tell(message):
            out.append(message)
        scope = {"type": "http", "method": "POST", "path": "/library/uploads", "raw_path": b"/library/uploads", "query_string": b"name=a.wav",
                 "headers": [(b"authorization", four.ana.headers["Authorization"].encode()), (b"content-length", str(len(wav())).encode())],
                 "root_path": "", "scheme": "http", "client": ("127.0.0.1", 1), "server": ("testserver", 80), "http_version": "1.1"}
        await v1_app(scope, receive, tell)
        return out[0]["status"], json.loads(out[1]["body"])
    status, body = await ask([{"type": "http.request", "body": wav()[:500], "more_body": True}, {"type": "http.disconnect"}])
    assert (status, body["code"]) == (400, "upload_interrupted")
    status, body = await ask([{"type": "http.request", "body": wav()[:500], "more_body": False}])
    assert (status, body["code"]) == (400, "upload_interrupted"), "less than it said"
    assert files(four.ana) == [] and (await four.ana("GET", "/library/uploads"))["items"] == []
    await uploaded(four.ana)


async def test_a_phone_that_goes_quiet(four, monkeypatch):  # noqa: F811
    monkeypatch.setattr(routes_uploads, "QUIET_S", 0.05)

    async def quiet():
        yield wav()[:100]
        await asyncio.sleep(1)
        yield wav()[100:]
    assert (await send(four.ana, body=quiet(), status=408))["code"] == "upload_interrupted"
    assert files(four.ana) == []
    await uploaded(four.ana)


async def test_what_a_stop_of_the_server_left_goes_with_the_next_one(four):  # noqa: F811
    folder(four.ana).mkdir(parents=True)
    (folder(four.ana) / ".0123456789abcdef.part.wav").write_bytes(b"half a song")
    await uploaded(four.ana)
    assert len(files(four.ana)) == 1


async def test_one_that_cannot_be_stored_leaves_nothing(four, monkeypatch):  # noqa: F811
    def broken(track):
        raise RuntimeError("the database is locked")
    monkeypatch.setattr(nova_db, "upsert_track", broken)
    assert (await send(four.ana, status=500))["code"] == "server_error"
    assert files(four.ana) == []
    with connect() as conn:
        for table in ("v1_uploads", "v1_song_scope", "v1_song_holders"):
            assert not conn.execute(f"SELECT 1 FROM {table}").fetchone(), table


async def test_nobody_sees_it_while_it_gets_in(four, monkeypatch):  # noqa: F811
    seen = []
    store = nova_db.upsert_track

    def watched(track):
        store(track)
        for person in (four.bruno, four.admin):
            with uploads.viewing(get_account_by_id(person.id)):
                seen.append(nova_db.get_track(track["id"]))
                seen.extend(t for t in ownership.library(person.id).songs if t == track["id"])
    monkeypatch.setattr(nova_db, "upsert_track", watched)
    await uploaded(four.ana)
    assert seen == [None, None]


# ── From private to everybody's, and back ────────────────────────────────────

async def test_asking_approving_and_taking_back(four):  # noqa: F811
    ana, bruno, admin = four.ana, four.bruno, four.admin
    song = await uploaded(ana)
    await admin("GET", f"/library/tracks/{song}", 404)
    await admin("POST", f"/admin/uploads/{song}/approve", 404)
    await bruno("POST", f"/library/uploads/{song}/publish", 404)
    await bruno("POST", f"/admin/uploads/{song}/approve", 403)
    assert (await admin("GET", "/admin/uploads"))["items"] == []

    assert (await ana("POST", f"/library/uploads/{song}/publish"))["status"] == "pending"
    assert (await ana("POST", f"/library/uploads/{song}/publish"))["status"] == "pending"
    await bruno("GET", f"/library/tracks/{song}", 404)
    [waiting] = (await admin("GET", "/admin/uploads"))["items"]
    assert (waiting["track"]["title"], waiting["user"]["name"], waiting["status"]) == (TITLE, "Ana", "pending")
    assert (await admin("GET", f"/tracks/{song}/stream"))["url"], "an administrator listens to it first"
    assert song not in json.dumps(await admin("GET", "/library/songs")), "but it is not in their library"
    assert (await admin("GET", "/admin/song-log"))["items"] == []

    assert (await admin("POST", f"/admin/uploads/{song}/approve"))["status"] == "public"
    assert (await admin("POST", f"/admin/uploads/{song}/approve", 409))["code"] == "not_pending"
    for person in (ana, bruno, four.carla, admin):
        assert song in json.dumps(await person("GET", "/library/songs"))
        assert "upload" not in await person("GET", f"/library/tracks/{song}")
    assert (await ana("GET", "/library/uploads"))["items"][0]["status"] == "public"
    assert [i["action"] for i in (await admin("GET", "/admin/song-log"))["items"]] == ["shared"]

    assert (await ana("POST", f"/library/uploads/{song}/unpublish"))["status"] == "private"
    for person in (bruno, admin):
        await person("GET", f"/library/tracks/{song}", 404)
    assert (await admin("GET", "/admin/song-log"))["items"] == [], "nor its title in the log"
    await ana("GET", f"/library/tracks/{song}")


async def test_not_approved(four):  # noqa: F811
    song = await uploaded(four.ana)
    await four.ana("POST", f"/library/uploads/{song}/publish")
    assert (await four.admin("POST", f"/admin/uploads/{song}/reject"))["status"] == "private"
    [mine] = (await four.ana("GET", "/library/uploads"))["items"]
    assert (mine["status"], mine["rejected"]) == ("private", True)
    await four.admin("GET", f"/library/tracks/{song}", 404)
    assert (await four.ana("POST", f"/library/uploads/{song}/publish"))["rejected"] is False, "it can be asked again"
    assert (await four.ana("POST", f"/library/uploads/{song}/unpublish"))["status"] == "private"
    await four.admin("POST", f"/admin/uploads/{song}/approve", 404)


async def test_an_administrator_needs_nobody(four):  # noqa: F811
    song = await uploaded(four.admin)
    await four.bruno("GET", f"/library/tracks/{song}", 404)
    assert (await four.admin("POST", f"/library/uploads/{song}/publish"))["status"] == "public"
    await four.bruno("GET", f"/library/tracks/{song}")


async def test_who_takes_it_down(four):  # noqa: F811
    """What an administrator deletes from the library goes back to whoever uploaded it."""
    song = await uploaded(four.ana)
    await four.admin("DELETE", f"/admin/tracks/{song}", 404)
    await four.ana("POST", f"/library/uploads/{song}/publish")
    await four.admin("POST", f"/admin/uploads/{song}/approve")
    await four.admin("DELETE", f"/admin/tracks/{song}", 204)
    await four.bruno("GET", f"/library/tracks/{song}", 404)
    assert (await four.ana("GET", "/library/uploads"))["items"][0]["status"] == "private"
    assert (await four.admin("GET", "/admin/library/hidden"))["total"] == 0


async def test_the_other_ways_of_sharing_do_not_skip_the_review(four, monkeypatch):  # noqa: F811
    ana, bruno = four.ana, four.bruno
    await ana("PATCH", "/me/library", json={"shareNew": True})
    song = await uploaded(ana)
    await bruno("GET", f"/library/tracks/{song}", 404)
    assert (await ana("PUT", f"/library/songs/{song}/scope", 409, json={"shared": True}))["code"] == "is_upload"
    assert (await ana("DELETE", f"/library/songs/{song}", 409))["code"] == "is_upload"
    assert (await ana("GET", "/library/added"))["items"] == [], "nor is it offered there"
    ownership.hold(bruno.id, [song])
    assert song not in ownership.library(bruno.id).songs and song in ownership.hidden_from(bruno.id)
    with connect() as conn:
        assert not conn.execute("SELECT 1 FROM v1_song_holders WHERE user_id=?", (bruno.id,)).fetchone()

    await befriend(ana, bruno)
    assert (await ana("POST", f"/friends/{bruno.id}/songs", 409, json={"trackId": song}))["code"] == "private_upload"
    assert (await ana("GET", f"/tracks/{song}/share-link", 409))["code"] == "private_upload"
    monkeypatch.setattr("nocturne_api.lyrics_publish.enabled", lambda: True)
    assert (await ana("POST", f"/tracks/{song}/lyrics/publish-lrclib", 409))["code"] == "private_upload"
    assert (await ana("POST", f"/tracks/{song}/lyrics/report", 409, json={"reason": "other"}))["code"] == "private_upload"


async def test_listening_together_stops_for_the_rest(four):  # noqa: F811
    ana, bruno = four.ana, four.bruno
    song = await uploaded(ana)
    code = (await ana("POST", "/together", 201, json={}))["code"]
    await bruno("POST", f"/together/{code}/join")
    await ana("PUT", f"/together/{code}/state", 204, json={"trackId": "track001", "playing": True})
    assert (await bruno("GET", "/together"))["room"]["state"]["trackId"] == "track001"
    refused = await ana("PUT", f"/together/{code}/state", 409, json={"trackId": song, "playing": True})
    assert refused["code"] == "private_upload" and "privada" in refused["message"]
    assert (await bruno("GET", "/together"))["room"]["state"] is None, "they are not left with the one before"
    assert (await ana("PUT", f"/together/{code}/suggest", 409, json={"trackId": song}))["code"] == "private_upload"
    assert (await bruno("PUT", f"/together/{code}/suggest", 404, json={"trackId": song}))["code"] == "track_not_found"

    await ana("POST", f"/library/uploads/{song}/publish")
    await four.admin("POST", f"/admin/uploads/{song}/approve")
    await ana("PUT", f"/together/{code}/state", 204, json={"trackId": song, "playing": True})
    assert (await bruno("GET", "/together"))["room"]["state"]["track"]["title"] == TITLE
    await ana("POST", f"/library/uploads/{song}/unpublish")
    assert (await bruno("GET", "/together"))["room"]["state"] is None
    assert together._rooms


async def test_friends_do_not_see_it(four):  # noqa: F811
    """Not even an administrator who is a friend, and who may hear it while it waits."""
    ana, admin = four.ana, four.admin
    await befriend(ana, admin)
    await shows_everything(ana, admin)
    song = await uploaded(ana)
    played(ana, song, 9)
    played(admin, "track001", 1)
    listening(ana, {"track": {"id": song, "title": TITLE}, "status": "playing"})
    await ana("PUT", f"/tracks/{song}/liked", 204)
    await ana("POST", f"/library/uploads/{song}/publish")
    assert [f["name"] for f in (await admin("GET", "/friends"))["friends"]] == ["Ana"]
    for path in ("/friends", "/friends/activity", f"/profiles/{ana.id}", f"/friends/{ana.id}/blend"):
        told = json.dumps(await admin("GET", path))
        assert song not in told and ARTIST not in told, path
    assert song not in json.dumps(await ana("GET", f"/profiles/{ana.id}")), "what she sees there is what they see"
    await admin("POST", f"/admin/uploads/{song}/approve")
    for path in ("/friends", "/friends/activity", f"/profiles/{ana.id}", f"/friends/{ana.id}/blend"):
        assert song in json.dumps(await admin("GET", path)), f"{path}: once it is everybody's, yes"


async def test_what_leaves_the_server(four, monkeypatch):  # noqa: F811
    told = []
    monkeypatch.setattr(listenbrainz, "enqueue_listen", lambda user, track, *a: told.append(track["id"]))

    async def now(user, track):
        told.append(track["id"])
    monkeypatch.setattr(listenbrainz, "send_now_playing", now)
    song = await uploaded(four.ana)
    for track in (song, "track001"):
        await four.ana("POST", f"/tracks/{track}/played", 204, json={"playedSeconds": 10})
        await four.ana("POST", "/listenbrainz/now-playing", 204, json={"trackId": track})
    assert told == ["track001", "track001"], "what is listened to there is public"
    assert (await four.ana("GET", f"/library/tracks/{song}")), "but it counts here"


# ── Nothing is taken for it ──────────────────────────────────────────────────

async def test_it_is_not_matched_with_songs_from_outside(four, monkeypatch):  # noqa: F811
    from nocturne_api import spotify_import
    song = await uploaded(four.ana)
    result = {"id": "dQw4w9WgXcQ", "artist": ARTIST, "title": TITLE, "durationMs": 1000}
    for account in (four.ana, four.bruno):
        with uploads.viewing(get_account_by_id(account.id)):
            assert youtube.find_in_library([result]) == {"dQw4w9WgXcQ": None}
            assert song not in {r["id"] for r in spotify_import._all_tracks()}
            youtube.reset_cache()
            assert youtube._norm(ARTIST) not in youtube.known_artists()
    youtube.reset_cache()


async def test_the_cleanup_leaves_uploads_alone(four, monkeypatch):  # noqa: F811
    """Also the public ones: merged into another, the day their owner takes them back they would take it with them."""
    monkeypatch.setattr(cleanup, "_finder", lambda row: lambda: None)
    song = await uploaded(four.ana)
    twin = {"id": "up-twin", "title": TITLE, "artist": ARTIST, "album": ALBUM, "duration": 1, "file_path": "/tmp/up-twin.mp3", "cover_path": None}
    nova_db.upsert_track(twin)
    await four.ana("POST", f"/library/uploads/{song}/publish")
    await four.admin("POST", f"/admin/uploads/{song}/approve")
    cleanup.scan(lambda done, total: None)
    assert song not in json.dumps([dict(p) for p in cleanup.open_proposals()], default=str)


# ── Changing and deleting ────────────────────────────────────────────────────

async def test_editing(four):  # noqa: F811
    song = await uploaded(four.ana)
    edited = await four.ana("PATCH", f"/library/uploads/{song}", json={"title": " Otro nombre ", "artist": "Ella", "album": "Suyo"})
    assert (edited["track"]["title"], edited["track"]["artists"][0]["name"], edited["track"]["album"]["title"]) == ("Otro nombre", "Ella", "Suyo")
    assert (await four.ana("PATCH", f"/library/uploads/{song}", json={"album": ""}))["track"]["album"] is None
    for wrong in ({"title": ""}, {"title": None}, {"title": "x" * 301}):
        await four.ana("PATCH", f"/library/uploads/{song}", 400, json=wrong)
    await four.bruno("PATCH", f"/library/uploads/{song}", 404, json={"title": "x"})
    await four.admin("PATCH", f"/library/uploads/{song}", 404, json={"title": "x"})
    await four.ana("PATCH", "/library/uploads/track001", 404, json={"title": "x"})
    assert (await four.ana("GET", "/search", params={"q": "Otro nombre"}))["tracks"]


async def test_deleting_leaves_nothing(four, client):  # noqa: F811
    ana = four.ana
    song = await uploaded(ana)
    with uploads.as_server():
        row = nova_db.get_track(song)
    audio = Path(row["file_path"])
    audio.with_suffix(".lrc").write_text("[00:00.10]x")
    cover = audio.with_suffix(".cover.jpg")
    from PIL import Image
    Image.new("RGB", (400, 400), (200, 30, 30)).save(cover, "JPEG")
    with nova_db.connect() as lib:
        lib.execute("UPDATE tracks SET cover_path=? WHERE id=?", (str(cover), song))
    art = (await ana("GET", f"/library/tracks/{song}"))["artwork"][0]["url"].split("/v1", 1)[1]
    served = await client.get(art)
    assert served.status_code == 200 and served.headers["cache-control"].startswith("private")
    from nocturne_api import thumbs
    assert (made := thumbs.made_from(str(cover)))
    separated = stems.sep_dir(song, "htdemucs")
    separated.mkdir(parents=True)
    (separated / "vocals.flac").write_bytes(b"x")
    playlist = (await ana("POST", "/playlists", 201, json={"name": "Una", "trackIds": [song, "track001"]}))["id"]
    await ana("PUT", f"/tracks/{song}/liked", 204)
    await ana("PUT", f"/tracks/{song}/lyrics", json={"format": "plain", "content": "una letra"})
    played(ana, song)
    with connect() as conn:
        conn.execute("INSERT INTO v1_stems(track_id, model, size_bytes, created_at, last_used_at) VALUES (?,'htdemucs',1,'x','x')", (song,))
        tables = uploads._tables_about_songs(conn)
    assert {"v1_uploads", "v1_likes", "v1_plays", "v1_lyrics", "v1_lyrics_fts", "v1_song_scope", "v1_song_holders", "v1_stems"} <= set(tables)

    await four.bruno("DELETE", f"/library/uploads/{song}", 404)
    await four.admin("DELETE", f"/library/uploads/{song}", 404)
    assert audio.is_file()
    await ana("DELETE", f"/library/uploads/{song}", 204)
    await ana("DELETE", f"/library/uploads/{song}", 404)
    assert files(ana) == [] and not separated.exists() and not any(p.exists() for p in made)
    with connect() as conn:
        assert not [t for t in tables if conn.execute(f'SELECT 1 FROM "{t}" WHERE track_id=?', (song,)).fetchone()]
    assert (await ana("GET", "/library/uploads"))["usedBytes"] == 0
    assert [t["id"] for t in (await ana("GET", f"/playlists/{playlist}"))["tracks"]] == ["track001"]
    assert (await client.get(art)).status_code == 404


async def test_a_file_that_cannot_be_deleted_changes_nothing(four, monkeypatch):  # noqa: F811
    song = await uploaded(four.ana)
    unlink = Path.unlink

    def refuse(self, missing_ok=False):
        if self.suffix == ".wav":
            raise PermissionError("no")
        unlink(self, missing_ok)
    monkeypatch.setattr(Path, "unlink", refuse)
    with pytest.raises(PermissionError):
        await four.ana("DELETE", f"/library/uploads/{song}", 500)
    monkeypatch.undo()
    await four.ana("GET", f"/library/tracks/{song}")
    await four.ana("DELETE", f"/library/uploads/{song}", 204)


async def test_deleting_an_account(four):  # noqa: F811
    """What was hers alone goes with her, files included; what everybody had stays."""
    private, public, waiting = [await uploaded(four.ana) for _ in range(3)]
    await four.ana("POST", f"/library/uploads/{public}/publish")
    await four.admin("POST", f"/admin/uploads/{public}/approve")
    await four.ana("POST", f"/library/uploads/{waiting}/publish")
    assert (await four.admin("GET", "/admin/uploads"))["usage"][0]["count"] == 3
    await four.admin("DELETE", f"/admin/users/{four.ana.id}", 204)
    assert len(files(four.ana)) == 1
    with uploads.as_server():
        assert [r["id"] for r in nova_db.get_uploaded_tracks()] == [public]
    await four.bruno("GET", f"/library/tracks/{public}")
    told = await four.admin("GET", "/admin/uploads")
    assert told["items"] == [] and [(u["user"], u["count"]) for u in told["usage"]] == [(None, 1)]
    await four.admin("DELETE", f"/admin/tracks/{public}", 204)
    assert files(four.ana) == [], "there is nobody to give it back to"


async def test_what_administrators_are_told(four):  # noqa: F811
    await uploaded(four.ana)
    await uploaded(four.ana)
    await uploaded(four.bruno)
    told = await four.admin("GET", "/admin/uploads")
    assert [(u["user"]["name"], u["count"], u["bytes"]) for u in told["usage"]] == [("Ana", 2, 2 * len(wav())), ("Bruno", 1, len(wav()))]
    assert TITLE not in json.dumps(told)
    await four.bruno("GET", "/admin/uploads", 403)


async def test_the_one_of_the_administrator_is_as_it_was(four, client):  # noqa: F811
    r = await client.post("/admin/uploads", headers=four.admin.headers, files={"file": ("Alguien - Algo.wav", wav(), "audio/wav")})
    assert r.status_code == 201
    song = r.json()["id"]
    try:
        with uploads.as_server():
            row = nova_db.get_track(song)
        assert Path(row["file_path"]).parent == Path(config.MUSIC_ROOT) / "uploads"
        await four.bruno("GET", f"/library/tracks/{song}")      # by its id, as ever: that is not a lock
        assert (await four.admin("GET", "/library/uploads"))["items"] == []
    finally:
        with uploads.as_server():
            nova_db.delete_track(song)
        os.unlink(row["file_path"])


async def test_an_older_copy_of_the_databases(four, tmp_path, monkeypatch):  # noqa: F811
    """The songs come back in the library, but not that one was private or public: they are only hers."""
    before = backups.create("manual")
    song = await uploaded(four.ana)
    await four.ana("POST", f"/library/uploads/{song}/publish")
    await four.admin("POST", f"/admin/uploads/{song}/approve")
    await four.bruno("GET", f"/library/tracks/{song}")
    backups.restore(before, ["nocturne"])
    assert uploads.status_of(song) == "private"
    await four.bruno("GET", f"/library/tracks/{song}", 404)
    assert (await four.ana("GET", "/library/uploads"))["items"][0]["track"]["id"] == song
    assert (await four.ana("POST", f"/library/uploads/{song}/publish"))["status"] == "pending", "and it can be asked again"
    backups.delete(before)
