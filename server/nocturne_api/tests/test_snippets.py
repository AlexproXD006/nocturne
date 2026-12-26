"""A piece of a song to share: the audio alone, or under the lyric video that the app has drawn."""
from __future__ import annotations

import json
import os
import shutil
import subprocess
import time

import pytest

from nocturne_api import config, routes_snippets as rs, settings_store, youtube as yt

from .test_download import H, _path, lib  # noqa: F401 (fixture)

pytestmark = pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="ffmpeg missing")


def _picture(tmp_path, codec="h264", seconds=1.0, size="108x192", extra=()) -> bytes:
    out = tmp_path / f"picture.{codec}"
    args = ["-c:v", "libx264", "-bf", "0", "-f", "h264"] if codec == "h264" else ["-c:v", "libvpx", "-f", "ivf"]
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", f"testsrc=s={size}:r=30:d={seconds}",
                    "-pix_fmt", "yuv420p", *args, *extra, str(out)], check=True)
    return out.read_bytes()


def _probe(data: bytes, tmp_path) -> dict:
    f = tmp_path / "result"
    f.write_bytes(data)
    out = json.loads(subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format=duration:format_tags=title,artist"
                                     ":stream=codec_name,codec_type,nb_frames,avg_frame_rate,duration,width,height:stream_disposition=attached_pic", "-of", "json", str(f)],
                                    capture_output=True, text=True, check=True).stdout)
    return {"streams": {s["codec_type"]: s for s in out["streams"]}, **out["format"]}


async def _make(client, tok, track="trkopus", body=None, **query):
    return await client.post(f"/tracks/{track}/snippets", params={"start": 0.5, "seconds": 1, **query},
                             content=body, headers=H(tok))


def _pic(info: dict) -> tuple:
    v = info["streams"]["video"]
    return v["codec_name"], v["disposition"]["attached_pic"], v["width"], v["height"]


async def test_the_audio_always_has_a_picture(client, user_token, lib, tmp_path, monkeypatch):  # noqa: F811
    async def made(track):
        r = await _make(client, user_token, track=track)
        return _probe((await client.get(_path(r.json()["url"]))).content, tmp_path)
    web = tmp_path / "web"
    web.mkdir()
    monkeypatch.setattr(config, "WEB_DIR", str(web))
    assert _pic(await made("trkopus")) == ("mjpeg", 1, 64, 64)                  # the cover of the song
    assert "video" not in (await made("trkmp3"))["streams"]                     # nothing anywhere: still an audio
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "color=c=blue:s=300x200", "-frames:v", "1",
                    str(web / "icon-512.png")], check=True)
    assert _pic(await made("trkmp3")) == ("mjpeg", 1, 200, 200)                 # Nocturne's, cut square
    inside = tmp_path / "inside.mp3"
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", str(lib / "a.mp3"), "-i", str(lib / "cover.jpg"), "-map", "0:a", "-map", "1:v",
                    "-c", "copy", "-disposition:v", "attached_pic", str(inside)], check=True)
    shutil.copy(inside, lib / "a.mp3")
    assert _pic(await made("trkmp3")) == ("mjpeg", 1, 64, 64)                   # the one inside the file
    (lib / "cover.jpg").write_bytes(b"not a picture")
    info = await made("trkopus")
    assert _pic(info) == ("mjpeg", 1, 200, 200) and abs(float(info["duration"]) - 1) < 0.1


async def test_the_audio_of_a_piece(client, user_token, lib, tmp_path):  # noqa: F811
    r = await _make(client, user_token)
    assert r.status_code == 201, r.text
    made = r.json()
    assert made["filename"] == "Cantante - Preso.mp3" and made["mimeType"] == "audio/mpeg"
    f = await client.get(_path(made["url"]))
    assert f.status_code == 200 and len(f.content) == made["sizeBytes"]
    assert "Cantante%20-%20Preso.mp3" in f.headers["content-disposition"]
    info = _probe(f.content, tmp_path)
    assert info["streams"]["audio"]["codec_name"] == "mp3" and abs(float(info["duration"]) - 1) < 0.1
    assert info["tags"] == {"title": "Preso", "artist": "Cantante, Otro"}


@pytest.mark.parametrize("codec", ["h264", "vp8"])
async def test_the_video_gets_the_song(client, user_token, lib, tmp_path, codec):  # noqa: F811
    r = await _make(client, user_token, body=_picture(tmp_path, codec), format="mp4", codec=codec)
    assert r.status_code == 201, r.text
    info = _probe((await client.get(_path(r.json()["url"]))).content, tmp_path)
    video, audio = info["streams"]["video"], info["streams"]["audio"]
    assert (video["codec_name"], video["nb_frames"], video["avg_frame_rate"]) == ("h264", "30", "30/1")
    assert audio["codec_name"] == "aac" and abs(float(info["duration"]) - 1) < 0.1
    assert [f.suffix for f in rs.snippets_dir().iterdir()] == [".mp4"]


@pytest.mark.parametrize("extra", [(), ("-bf", "2")])
async def test_the_speed_written_by_the_encoder_does_not_count(client, user_token, lib, tmp_path, extra):  # noqa: F811
    body = _picture(tmp_path, extra=("-bsf:v", "h264_metadata=tick_rate=800", *extra))
    r = await _make(client, user_token, body=body, format="mp4")
    assert r.status_code == 201, r.text
    video = _probe((await client.get(_path(r.json()["url"]))).content, tmp_path)["streams"]["video"]
    assert video["nb_frames"] == "30" and abs(float(video["duration"]) - 1) < 0.02


async def test_frames_out_of_order_are_encoded_again(client, user_token, lib, tmp_path):  # noqa: F811
    body = _picture(tmp_path, extra=("-bf", "2"))
    r = await _make(client, user_token, body=body, format="mp4")
    info = _probe((await client.get(_path(r.json()["url"]))).content, tmp_path)
    assert info["streams"]["video"]["nb_frames"] == "30"


async def test_past_the_end_of_the_song_there_is_silence(client, user_token, lib, tmp_path):  # noqa: F811
    r = await _make(client, user_token, body=_picture(tmp_path), format="mp4", start=1.6)
    assert abs(float(_probe((await client.get(_path(r.json()["url"]))).content, tmp_path)["duration"]) - 1) < 0.1


async def test_what_is_not_accepted(client, user_token, lib, tmp_path, monkeypatch):  # noqa: F811
    async def status(**kw):
        return (await _make(client, user_token, **kw)).status_code
    assert await status(seconds=61) == 400 and await status(start=-1) == 400 and await status(start="nan") == 400
    assert await status(format="mp4") == 400
    assert await status(format="mp4", body=b"#EXTM3U\nfile:///etc/passwd\n" * 50) == 400
    picture = _picture(tmp_path)
    assert await status(format="mp4", body=picture, seconds=3) == 400          # shorter than it says
    assert await status(format="mp4", body=picture, codec="vp8") == 400
    assert await status(track="trkout") == 403 and await status(track="nope") == 404
    monkeypatch.setattr(rs, "MAX_VIDEO_BYTES", 100)
    assert await status(format="mp4", body=picture) == 413
    assert list(rs.snippets_dir().iterdir()) == []
    assert (await client.post("/tracks/trkopus/snippets?start=0&seconds=1")).status_code == 401


async def test_links_are_signed_and_files_do_not_stay(client, user_token, lib):  # noqa: F811
    url = _path((await _make(client, user_token)).json()["url"])
    assert (await client.get(url.replace("sig=", "sig=0"))).status_code == 403
    assert (await client.get("/media/snippet/..%2f..%2fa.mp3?sig=a&exp=1")).status_code in (403, 404)
    [old] = rs.snippets_dir().iterdir()
    os.utime(old, (time.time() - 4000,) * 2)
    await _make(client, user_token)
    assert not old.exists()
    assert (await client.get(url)).status_code == 404


async def test_a_song_of_youtube_comes_from_the_cache(client, admin_token, user_token, lib, tmp_path, monkeypatch):  # noqa: F811
    video = "ssssssssss1"
    monkeypatch.setattr(config, "YT_CACHE_DIR", str(tmp_path / "ytcache"))
    settings_store.put_bool(settings_store.YOUTUBE_STREAMING, True)
    monkeypatch.setitem(yt._meta, video, {"id": video, "title": "Clip", "artist": "Nobody", "durationMs": 2000})
    monkeypatch.setattr(yt, "start_cache_fill", lambda v, fmt: shutil.copy(lib / "b.opus", yt.cache_path(v, "opus")))
    monkeypatch.setattr(yt, "square_art", lambda v, size: lib / "cover.jpg")
    r = await _make(client, admin_token, track=f"yt:{video}")
    assert _pic(_probe((await client.get(_path(r.json()["url"]))).content, tmp_path)) == ("mjpeg", 1, 64, 64)
    assert r.status_code == 201 and r.json()["filename"] == "Nobody - Clip.mp3"
    settings_store.put_bool(settings_store.YOUTUBE_STREAMING, False)
    assert (await _make(client, admin_token, track=f"yt:{video}")).status_code == 403
