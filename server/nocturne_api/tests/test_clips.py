"""Music videos of library songs: ranking, sound alignment, lookup and what the app receives."""
from __future__ import annotations

import asyncio
import time

import pytest

np = pytest.importorskip("numpy")

from nocturne_api import clips, settings_store, youtube as yt
from nocturne_api.db import connect

SR = clips.SR
VID = "abcdefghijk"


def music(seconds, seed=1):
    """Noise with a changing envelope: like a real recording, no two moments sound the same."""
    rng = np.random.default_rng(seed)
    x = rng.normal(size=int(seconds * SR)).astype(np.float32)
    return x * (0.6 + 0.4 * np.sin(np.arange(len(x)) / SR * 1.7)).astype(np.float32)


def test_align_finds_an_intro_through_codec_noise():
    song = music(90)
    clip = np.concatenate([music(17.5, 9), song, music(8, 8)]) * 0.5
    sync, coverage = clips.align(song, clip + np.random.default_rng(3).normal(size=len(clip)).astype(np.float32) * 0.1)
    assert coverage == 1.0 and len(sync) == 1 and sync[0][0] == 0
    assert sync[0][1] == pytest.approx(17.5, abs=0.01)


def test_align_follows_a_scene_in_the_middle():
    song = music(96)
    clip = np.concatenate([song[:48 * SR], music(10, 7), song[48 * SR:]])
    sync, coverage = clips.align(song, clip)
    assert coverage > 0.9 and [round(o) for _, o in sync] == [0, 10] and sync[1][0] == pytest.approx(48, abs=clips.WINDOW_S)


def test_align_rejects_another_recording():
    sync, coverage = clips.align(music(60, 1), music(80, 2))
    assert sync == [] and coverage < clips.MIN_COVERAGE
    assert clips.align(music(3), music(60)) == ([], 0.0)


def r(i, title, channel, dur=200):
    return {"id": f"{i:0>11}", "title": title, "channel": channel, "duration": dur}


def test_rank_prefers_the_official_video_and_drops_the_rest():
    res = [r(1, "Rauw Alejandro - Enchule (Letra)", "Letras"), r(2, "Enchule", "Rauw Alejandro - Topic"),
           r(3, "Rauw Alejandro - Enchule (Official Video)", "Rauw Alejandro", 230), r(4, "Rauw Alejandro - Enchule (En Vivo)", "Rauw Alejandro"),
           r(5, "Enchule reaction", "Someone"), r(6, "Enchule Official Video", "Someone"), r(7, "Rauw Alejandro - Otra (Official Video)", "Rauw Alejandro"),
           r(8, "Rauw Alejandro - Enchule (Video Oficial) [hour loop]", "Rauw Alejandro", 3600), r(9, "Rauw Alejandro Enchule", "Fan uploads")]
    assert [x["id"][-1] for x in clips.rank_clips("Enchule", "Rauw Alejandro", 184, res)] == ["3"]
    live = [r(1, "Band - Song (Live) (Official Video)", "Band")]
    assert clips.rank_clips("Song (Live)", "Band", 190, live) and not clips.rank_clips("Song", "Band", 190, live)


def H(tok):
    return {"Authorization": f"Bearer {tok}"}


@pytest.fixture
def env(app, tmp_path, monkeypatch):
    f = tmp_path / "song.mp3"
    f.write_bytes(b"x")
    monkeypatch.setattr(clips.config, "MUSIC_ROOT", str(tmp_path))
    monkeypatch.setattr(clips.nova_db, "get_track", lambda i: {"id": i, "title": "T", "artist": "A", "file_path": str(f)} if i.startswith("trk") else None)
    settings_store.put_bool(settings_store.YOUTUBE_STREAMING, True)
    with connect() as c:
        c.execute("DELETE FROM v1_track_clips")
        c.execute("DELETE FROM v1_yt_usage")
    calls = []

    async def find(track):
        calls.append(track["id"])
        await asyncio.sleep(0.01)
        return {"videoId": VID, "sync": [[0.0, 12.5]], "coverage": 1.0} if track["id"] != "trkNone" else None
    monkeypatch.setattr(clips, "_find", find)
    monkeypatch.setattr(clips, "_sem", None)
    return calls


async def test_clip_is_found_once_and_remembered(client, env, admin_token, user_token):
    assert (await client.get("/tracks/trk1/clip")).status_code == 401
    assert (await client.get("/tracks/trk1/clip", headers=H(user_token))).status_code == 403     # YouTube not allowed
    a, b = await asyncio.gather(*(client.get("/tracks/trk1/clip", headers=H(admin_token)) for _ in range(2)))
    assert a.json() == b.json() == {"videoId": VID, "sync": [[0.0, 12.5]]}
    assert (await client.get("/tracks/trk1/clip", headers=H(admin_token))).status_code == 200 and env == ["trk1"]


async def test_no_clip_is_remembered_and_retried_later(client, env, admin_token):
    for _ in range(2):
        r_ = await client.get("/tracks/trkNone/clip", headers=H(admin_token))
        assert r_.status_code == 404 and r_.json()["code"] == "no_video"
    assert env == ["trkNone"]
    with connect() as c:
        c.execute("UPDATE v1_track_clips SET checked_at=?", (int(time.time()) - clips.RETRY_AFTER_S - 1,))
    await client.get("/tracks/trkNone/clip", headers=H(admin_token))
    assert env == ["trkNone", "trkNone"]
    assert (await client.get("/tracks/other/clip", headers=H(admin_token))).status_code == 404


async def test_slow_lookup_answers_searching_and_errors_are_not_remembered(client, env, admin_token, monkeypatch):
    gate = asyncio.Event()

    async def slow(track):
        await gate.wait()
        raise RuntimeError("youtube down")
    monkeypatch.setattr(clips, "_find", slow)
    monkeypatch.setattr(clips, "WAIT_S", 0.05)
    r_ = await client.get("/tracks/trk2/clip", headers=H(admin_token))
    assert r_.status_code == 202 and r_.json() == {"status": "searching"}
    gate.set()
    await asyncio.sleep(0.05)
    assert clips.stored("trk2") is None


async def test_video_of_a_library_track_carries_its_sync(client, env, admin_token, monkeypatch):
    clips.store("trk3", {"videoId": VID, "sync": [[0.0, 12.5]], "coverage": 1.0})
    rend = yt.VideoRendition("https://x", {}, 10, 360, 30, 400, time.time() + 9999)

    async def ok(v, force=False):
        return [rend]
    monkeypatch.setattr(yt, "resolve_video", ok)
    body = (await client.get("/tracks/trk3/video", headers=H(admin_token))).json()
    assert body["videoId"] == VID and body["sync"] == [[0.0, 12.5]]

    async def gone(v, force=False):
        raise yt.YoutubeError("unavailable", 502, "unresolvable")
    monkeypatch.setattr(yt, "resolve_video", gone)
    assert (await client.get("/tracks/trk3/video", headers=H(admin_token))).status_code == 502
    assert clips.stored("trk3") is None
