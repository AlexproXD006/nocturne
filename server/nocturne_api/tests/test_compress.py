"""gzip for web files and JSON; audio, ranges and event streams go through untouched."""
from __future__ import annotations

import gzip
import json

import pytest
from fastapi import FastAPI
from fastapi.responses import JSONResponse, Response
from httpx import ASGITransport, AsyncClient

from nocturne_api import web
from nocturne_api.compress import CompressMiddleware

_JS = "const value = 1;\n" * 200
_CSS = ".row { margin: 0; }\n" * 200
_ITEMS = {"items": [{"title": f"Song {n}", "artist": "Somebody"} for n in range(3000)]}
_AUDIO = bytes(range(256)) * 20


def _build(tmp_path) -> FastAPI:
    (tmp_path / "assets").mkdir()
    (tmp_path / "assets" / "app.js").write_text(_JS)
    (tmp_path / "assets" / "app.css").write_text(_CSS)
    (tmp_path / "index.html").write_text("<html>SPA</html>")
    (tmp_path / "sw.js").write_text(_JS)
    (tmp_path / "manifest.json").write_text(json.dumps(_ITEMS))
    app = FastAPI()
    app.add_middleware(CompressMiddleware)

    @app.get("/v1/list")
    async def _list():
        return JSONResponse(_ITEMS, headers={"Vary": "Origin"})

    @app.get("/v1/auth/thing")
    async def _auth():
        return _ITEMS

    @app.get("/audio")
    async def _audio():
        return Response(_AUDIO, media_type="audio/mpeg")

    @app.get("/audio-range")
    async def _audio_range():
        return Response(_AUDIO[:2048], status_code=206, media_type="audio/mpeg",
                        headers={"Content-Range": f"bytes 0-2047/{len(_AUDIO)}"})

    @app.get("/cookie")
    async def _cookie():
        response = JSONResponse(_ITEMS)
        response.set_cookie("a", "b")
        return response

    @app.api_route("/small", methods=["GET", "HEAD"])
    async def _small():
        return {"ok": True}

    web.mount_spa(app, str(tmp_path))
    return app


@pytest.fixture
async def site(tmp_path, monkeypatch):
    monkeypatch.setattr(web, "_INDEX", web._INDEX)     # mount_spa moves it
    async with AsyncClient(transport=ASGITransport(app=_build(tmp_path)), base_url="http://t") as c:
        yield c


async def _raw(site, path: str, method: str = "GET", **headers):
    """The response and its body as sent (httpx would decompress it)."""
    async with site.stream(method, path, headers={"Accept-Encoding": "gzip", **headers}) as r:
        return r, b"".join([chunk async for chunk in r.aiter_raw()])


@pytest.mark.parametrize("path,expected", [
    ("/app/assets/app.js", _JS), ("/app/assets/app.css", _CSS), ("/v1/list", None),
])
async def test_compressed_and_identical(site, path, expected):
    for _ in range(2):      # the second answer of a web file comes from the cache
        r, body = await _raw(site, path)
        assert r.headers["content-encoding"] == "gzip"
        assert int(r.headers["content-length"]) == len(body)
        assert "accept-encoding" in r.headers["vary"].lower()
        plain = gzip.decompress(body)
        assert len(body) < len(plain)
        assert plain.decode() == expected if expected else json.loads(plain) == _ITEMS


async def test_vary_is_kept(site):
    r, _ = await _raw(site, "/v1/list")
    assert r.headers["vary"] == "Origin, Accept-Encoding"


@pytest.mark.parametrize("accept", ["identity", "br", "gzip;q=0"])
async def test_without_accept_encoding(site, accept):
    r, body = await _raw(site, "/app/assets/app.js", **{"Accept-Encoding": accept})
    assert "content-encoding" not in r.headers
    assert body.decode() == _JS


@pytest.mark.parametrize("path,body", [
    ("/audio", _AUDIO), ("/audio-range", _AUDIO[:2048]), ("/small", b'{"ok":true}'),
])
async def test_passed_through(site, path, body):
    r, got = await _raw(site, path, Range="bytes=0-2047")
    assert "content-encoding" not in r.headers
    assert got == body


@pytest.mark.parametrize("path", ["/v1/auth/thing", "/cookie"])
async def test_secrets_are_not_compressed(site, path):
    r, _ = await _raw(site, path)
    assert r.status_code == 200 and "content-encoding" not in r.headers


async def test_304(site):
    first, _ = await _raw(site, "/app/assets/app.js")
    r, body = await _raw(site, "/app/assets/app.js", **{"If-None-Match": first.headers["etag"]})
    assert r.status_code == 304 and body == b"" and "content-encoding" not in r.headers


async def test_head(site):
    r, body = await _raw(site, "/app/assets/app.js", method="HEAD")
    assert r.status_code == 200 and body == b"" and "content-encoding" not in r.headers
    assert int(r.headers["content-length"]) == len(_JS)


async def test_service_worker_and_manifest_are_revalidated(site):
    for path in ("/app/sw.js", "/app/manifest.json"):
        r, _ = await _raw(site, path)
        assert r.headers["cache-control"] == "no-cache"
    r, _ = await _raw(site, "/app/sw.js")
    assert r.headers["content-type"].startswith("text/javascript")


@pytest.mark.parametrize("content_type", ["text/event-stream", "audio/mpeg"])
async def test_stream_is_forwarded_at_once(content_type):
    sent: list[dict] = []
    seen_between: list[int] = []

    async def inner(scope, receive, send):
        await send({"type": "http.response.start", "status": 200,
                    "headers": [(b"content-type", content_type.encode())]})
        seen_between.append(len(sent))
        await send({"type": "http.response.body", "body": b"data: 1\n\n", "more_body": True})
        seen_between.append(len(sent))
        await send({"type": "http.response.body", "body": b"", "more_body": False})

    async def send(message):
        sent.append(message)

    scope = {"type": "http", "method": "GET", "path": "/events", "headers": [(b"accept-encoding", b"gzip")]}
    await CompressMiddleware(inner)(scope, None, send)
    assert seen_between == [1, 2]
    assert sent[1]["body"] == b"data: 1\n\n"


async def test_v1_standard_headers(client):
    r = await client.get("/me")
    assert r.headers["x-content-type-options"] == "nosniff"
    assert r.headers["referrer-policy"] == "no-referrer"
    assert r.headers["cache-control"] == "no-store"
