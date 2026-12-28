"""The lyric video drawn by the server: the browser is a script here, that does what the page would do."""
from __future__ import annotations

import os
import shutil
import sys

import pytest

from nocturne_api import clip_render as cr, config, stems

from .test_download import H, _path, lib  # noqa: F401 (fixture)
from .test_snippets import _picture, _probe

pytestmark = pytest.mark.skipif(shutil.which("ffmpeg") is None, reason="ffmpeg missing")

BODY = {"start": 0.5, "seconds": 1, "title": "Song", "artist": "Band", "lines": [{"text": "hola", "start": 0.4}]}

FAKE = """#!{python}
import json, os, sys, time, urllib.error, urllib.request
base, key = sys.argv[-1].split("#")
root = base.split("/app/")[0]
get = lambda p: urllib.request.urlopen(root + p, timeout=5).read()
mode = {mode!r}
if mode == "dies":
    sys.exit(1)
if mode == "hangs":
    time.sleep(60)
def post(what, data):
    urllib.request.urlopen(urllib.request.Request(root + "/" + key + "/" + what, data=data, method="POST"), timeout=5)
if mode == "no card":
    post("failed", b"Error: no graphics card")
    time.sleep(60)
def missing(p):
    try:
        get(p)
    except urllib.error.HTTPError as e:
        return e.code == 404
seen = {{"page": get("/app/clip.html").decode(), "job": json.loads(get("/" + key + "/job")), "cover": len(get("/" + key + "/cover")),
        "closed": [missing("/" + "0" * 32 + "/job"), missing("/app/../secret.txt"), missing("/app/%2e%2e/secret.txt")],
        "env": sorted(os.environ)}}
open({seen!r}, "w").write(json.dumps(seen))
post("done?codec=h264&fps=30", open({picture!r}, "rb").read())
time.sleep(60)
"""


@pytest.fixture
def browser(tmp_path, monkeypatch):
    web = tmp_path / "web"
    web.mkdir()
    (web / "clip.html").write_text("the page")
    (tmp_path / "secret.txt").write_text("no")
    picture = tmp_path / "drawn.h264"
    picture.write_bytes(_picture(tmp_path))
    exe = tmp_path / "browser"

    def use(mode="works"):
        exe.write_text(FAKE.format(python=sys.executable, mode=mode, seen=str(tmp_path / "seen.json"), picture=str(picture)))
        exe.chmod(0o755)
        return tmp_path / "seen.json"
    monkeypatch.setattr(config, "WEB_DIR", str(web))
    monkeypatch.setattr(config, "CLIP_BROWSER", str(exe))
    monkeypatch.setattr(stems, "gpu_available", lambda: True)
    monkeypatch.setattr(cr, "_rest_until", 0.0)
    use()
    return use


async def _ask(client, tok, body=BODY, track="trkopus"):
    return await client.post(f"/tracks/{track}/snippets/video", json=body, headers=H(tok))


async def test_the_server_draws_it_and_adds_the_song(client, user_token, lib, tmp_path, browser, monkeypatch):  # noqa: F811
    import json
    monkeypatch.setenv("NOCTURNE_SOMETHING_SECRET", "x")
    assert (await client.get("/info")).json()["capabilities"]["clipRender"] is True
    r = await _ask(client, user_token)
    assert r.status_code == 201, r.text
    info = _probe((await client.get(_path(r.json()["url"]))).content, tmp_path)
    assert info["streams"]["video"]["avg_frame_rate"] == "30/1" and "audio" in info["streams"]
    seen = json.loads((tmp_path / "seen.json").read_text())
    assert seen["page"] == "the page" and seen["cover"] > 0 and all(seen["closed"])
    assert seen["job"]["lines"] == [{"text": "hola", "start": 0.4, "right": False}] and seen["job"]["title"] == "Song"
    assert not [k for k in seen["env"] if "NOCTURNE" in k or "SECRET" in k]
    folder = config.MUSIC_ROOT + "/.exports/snippets"
    assert not [f for f in os.listdir(folder) if f.startswith(".")]


@pytest.mark.parametrize("mode", ["dies", "hangs", "no card"])
async def test_says_so_when_it_cannot(client, user_token, lib, browser, monkeypatch, mode):  # noqa: F811
    browser(mode)
    monkeypatch.setattr(cr, "TIMEOUT_S", 1.0)
    r = await _ask(client, user_token)
    assert (r.status_code, r.json()["code"]) == (503, "render_unavailable")
    # Without a card there is no point in asking again for a while.
    assert cr.available() is (mode != "no card")
    assert cr._one.acquire(blocking=False)
    cr._one.release()


async def test_needs_an_account_a_browser_and_sensible_lines(client, user_token, lib, browser, monkeypatch):  # noqa: F811
    assert (await client.post("/tracks/trkopus/snippets/video", json=BODY)).status_code == 401
    for bad in ({"seconds": 61}, {"lines": []}, {"lines": [{"text": "x" * 501, "start": 0}]}):
        assert (await _ask(client, user_token, {**BODY, **bad})).status_code == 400
    monkeypatch.setattr(config, "CLIP_BROWSER", "/nowhere/chrome")
    assert (await client.get("/info")).json()["capabilities"]["clipRender"] is False
    assert (await _ask(client, user_token)).status_code == 503


def test_one_at_a_time(tmp_path, browser, monkeypatch):
    monkeypatch.setattr(cr, "WAIT_S", 0.05)
    with cr._one:
        with pytest.raises(cr.Unavailable, match="busy"):
            cr.render({"seconds": 1}, None, tmp_path / "x")
