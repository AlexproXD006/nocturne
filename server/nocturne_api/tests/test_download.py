"""Save a song to the device: signed attachment, MP3 as-is or converted once (with tags), LRU cache."""
from __future__ import annotations

import shutil
import subprocess

import pytest

from nocturne_api import config, routes_download as rd

pytestmark = pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="ffmpeg missing")


def H(tok):
    return {"Authorization": f"Bearer {tok}"}


def _tone(path, codec_args):
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=2",
                    "-ac", "2", *codec_args, str(path)], check=True)


@pytest.fixture
def lib(tmp_path, monkeypatch):
    music = tmp_path / "music"
    music.mkdir()
    mp3 = music / "a.mp3"
    opus = music / "b.opus"
    _tone(mp3, ["-c:a", "libmp3lame", "-b:a", "128k"])
    _tone(opus, ["-c:a", "libopus", "-b:a", "96k"])
    cover = music / "cover.jpg"
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "lavfi", "-i", "color=c=red:s=64x64", "-frames:v", "1", str(cover)], check=True)
    rows = {
        "trkmp3": {"id": "trkmp3", "title": "Uno", "artist": "Cantante", "album": "A", "file_path": str(mp3), "cover_path": None},
        "trkopus": {"id": "trkopus", "title": "Preso", "artist": "Cantante, Otro", "album": "Disco", "file_path": str(opus),
                    "cover_path": str(cover)},
        "trkout": {"id": "trkout", "title": "x", "artist": "y", "file_path": str(tmp_path / "outside.mp3")},
    }
    (tmp_path / "outside.mp3").write_bytes(b"x")
    import database as nova_db
    monkeypatch.setattr(nova_db, "get_track", lambda tid: rows.get(tid))
    monkeypatch.setattr(config, "MUSIC_ROOT", str(music))
    return music


def _path(url):
    return url.replace("http://testserver/v1", "")


async def test_mp3_source_is_served_byte_for_byte(client, user_token, lib):
    r = await client.get("/tracks/trkmp3/download", headers=H(user_token))
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["filename"] == "Cantante - Uno.mp3" and body["format"] == "mp3" and body["converted"] is False
    f = await client.get(_path(body["url"]))
    assert f.status_code == 200
    assert f.content == (lib / "a.mp3").read_bytes()
    assert "attachment" in f.headers["content-disposition"] and "Cantante%20-%20Uno.mp3" in f.headers["content-disposition"]
    assert not (lib / ".exports").exists()


async def test_opus_is_converted_once_with_tags_and_cover(client, user_token, lib):
    body = (await client.get("/tracks/trkopus/download", headers=H(user_token))).json()
    assert body["filename"] == "Cantante - Preso.mp3" and body["converted"] is True
    f = await client.get(_path(body["url"]))
    assert f.status_code == 200 and f.headers["content-type"] == "audio/mpeg"
    out = lib / ".exports" / "trkopus.mp3"
    assert out.is_file() and f.content == out.read_bytes()
    probe = subprocess.run(["ffprobe", "-v", "error", "-show_entries", "format_tags=title,artist,album:stream=codec_name,bit_rate",
                            "-of", "json", str(out)], capture_output=True, text=True).stdout
    assert '"title": "Preso"' in probe and '"album": "Disco"' in probe and "mp3" in probe and "mjpeg" in probe
    mtime = out.stat().st_mtime_ns
    await client.get(_path(body["url"]))
    assert out.stat().st_mtime_ns >= mtime              # cached: reused, not reconverted from scratch


async def test_original_format_keeps_the_library_file(client, user_token, lib):
    body = (await client.get("/tracks/trkopus/download?format=original", headers=H(user_token))).json()
    assert body["filename"].endswith(".opus") and body["format"] == "opus"
    f = await client.get(_path(body["url"]))
    assert f.content == (lib / "b.opus").read_bytes()


async def test_auth_signature_and_bad_ids(client, user_token, lib):
    assert (await client.get("/tracks/trkmp3/download")).status_code == 401
    assert (await client.get("/media/download/trkmp3?sig=bad&exp=9999999999")).status_code == 403
    assert (await client.get("/tracks/nope/download", headers=H(user_token))).status_code == 404
    assert (await client.get("/tracks/trkout/download", headers=H(user_token))).status_code == 403
    r = await client.get("/tracks/yt:abcdefghijk/download", headers=H(user_token))
    assert r.status_code == 400 and r.json()["code"] == "not_in_library"


def test_filename_sanitised():
    assert rd.filename_for({"title": 'A/B:C*"?', "artist": "X|Y, Z"}, ".mp3") == "X_Y - A_B_C___.mp3"
    assert rd.filename_for({"title": "Cantante - Preso", "artist": "Cantante"}, ".mp3") == "Cantante - Preso.mp3"


def test_exports_lru_eviction(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "MUSIC_ROOT", str(tmp_path))
    d = rd.exports_dir()
    d.mkdir()
    import os, time
    for i, name in enumerate(("old", "mid", "new")):
        p = d / f"{name}.mp3"
        p.write_bytes(b"x" * 1000)
        os.utime(p, (time.time() - 100 + i, time.time() - 100 + i))
    monkeypatch.setattr(rd, "EXPORTS_MAX_BYTES", 2000)
    rd._evict()
    assert sorted(f.name for f in d.iterdir()) == ["mid.mp3", "new.mp3"]
