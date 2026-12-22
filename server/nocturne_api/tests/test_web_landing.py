"""Landing at /, web player under /app, old root URLs redirected."""
import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient

from nocturne_api.web import mount_downloads, mount_landing, mount_spa

pytestmark = pytest.mark.asyncio


@pytest.fixture(autouse=True)
def _legacy_hosts(monkeypatch):
    from nocturne_api import config
    monkeypatch.setattr(config, "LEGACY_HOSTS", ["spotify.alexcloudweb.es"])


def _build(tmp_path, with_landing=True):
    web = tmp_path / "web"
    (web / "assets").mkdir(parents=True)
    (web / "index.html").write_text("<html>SPA</html>")
    (web / "assets" / "a.js").write_text("x")
    (web / "icon.svg").write_text("<svg/>")
    land = tmp_path / "landing"
    if with_landing:
        (land / "assets").mkdir(parents=True)
        (land / "index.html").write_text("<html>LANDING</html>")
        (land / "assets" / "l.css").write_text("body{}")
    app = FastAPI()

    @app.get("/v1/ping")
    async def ping():
        return {"ok": True}

    mount_downloads(app)
    mount_landing(app, str(land))
    mount_spa(app, str(web))
    return app


@pytest.fixture
async def client(tmp_path):
    app = _build(tmp_path)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://t") as c:
        yield c


async def test_root_serves_landing(client):
    r = await client.get("/")
    assert r.status_code == 200 and "LANDING" in r.text
    assert r.headers["x-content-type-options"] == "nosniff"


async def test_landing_assets_namespaced(client):
    r = await client.get("/l/l.css")
    assert r.status_code == 200 and r.text == "body{}"


async def test_app_redirects_to_slash(client):
    r = await client.get("/app", follow_redirects=False)
    assert r.status_code == 308 and r.headers["location"] == "/app/"


async def test_app_serves_spa_and_fallback(client):
    assert "SPA" in (await client.get("/app/")).text
    assert (await client.get("/app/assets/a.js")).text == "x"
    r = await client.get("/app/some/deep/link")
    assert r.status_code == 200 and "SPA" in r.text


async def test_old_root_urls_redirect(client):
    r = await client.get("/assets/index-abc.js", follow_redirects=False)
    assert r.status_code == 307 and r.headers["location"] == "/app/assets/index-abc.js"
    r = await client.get("/icon.svg", follow_redirects=False)
    assert r.headers["location"] == "/app/icon.svg"


async def test_api_and_downloads_untouched(client):
    assert (await client.get("/v1/ping")).json() == {"ok": True}
    assert (await client.get("/descargar")).status_code in (200, 404)  # route exists, page file optional
    assert (await client.get("/changelog.json")).status_code in (200, 404)


async def test_no_landing_falls_back_to_app(tmp_path):
    app = _build(tmp_path, with_landing=False)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://t") as c:
        r = await c.get("/", follow_redirects=False)
        assert r.status_code == 302 and r.headers["location"] == "/app/"


async def _legacy(tmp_path, headers):
    app = _build(tmp_path)
    return AsyncClient(transport=ASGITransport(app=app), base_url="http://t", headers=headers)


async def test_legacy_host_pages_redirect(tmp_path):
    async with await _legacy(tmp_path, {"host": "spotify.alexcloudweb.es"}) as c:
        for path in ("/", "/app", "/app/", "/descargar", "/l/l.css", "/app/assets/a.js"):
            r = await c.get(path, follow_redirects=False)
            assert r.status_code == 301, path
            assert r.headers["location"] == "https://nocturne.alexcloudweb.es" + path
        r = await c.get("/app/?x=1", follow_redirects=False)
        assert r.headers["location"].endswith("/app/?x=1")


async def test_legacy_host_api_and_downloads_not_redirected(tmp_path):
    async with await _legacy(tmp_path, {"host": "spotify.alexcloudweb.es"}) as c:
        assert (await c.get("/v1/ping", follow_redirects=False)).status_code == 200
        for path in ("/nocturne.apk", "/nocturne-windows-x64.zip", "/changelog.json", "/v1/spotify/callback", "/descargar/android"):
            assert (await c.get(path, follow_redirects=False)).status_code != 301, path


async def test_canonical_host_not_redirected(tmp_path):
    async with await _legacy(tmp_path, {"host": "nocturne.alexcloudweb.es"}) as c:
        assert (await c.get("/", follow_redirects=False)).status_code == 200


async def test_forwarded_host_only_from_trusted_proxy(tmp_path, monkeypatch):
    from nocturne_api import config
    hdr = {"host": "127.0.0.1:8000", "x-forwarded-host": "spotify.alexcloudweb.es"}
    async with await _legacy(tmp_path, hdr) as c:
        assert (await c.get("/", follow_redirects=False)).status_code == 200  # untrusted peer
    monkeypatch.setattr(config, "TRUSTED_PROXIES", ["127.0.0.1"])
    (tmp_path / "b").mkdir()
    app = _build(tmp_path / "b")
    t = ASGITransport(app=app, client=("127.0.0.1", 1234))
    async with AsyncClient(transport=t, base_url="http://t", headers=hdr) as c:
        assert (await c.get("/", follow_redirects=False)).status_code == 301


async def test_altstore_json(tmp_path, monkeypatch):
    from nocturne_api import web
    dl = tmp_path / "dl"
    dl.mkdir()
    monkeypatch.setattr(web, "_DOWNLOADS_DIR", dl)
    hosts = ("spotify.alexcloudweb.es", "nocturne.alexcloudweb.es")
    for h in hosts:
        (tmp_path / "a" / h).mkdir(parents=True)
        (tmp_path / "b" / h).mkdir(parents=True)
    for h in hosts:
        async with await _legacy(tmp_path / "a" / h, {"host": h}) as c:
            assert (await c.get("/altstore.json", follow_redirects=False)).status_code == 404
    (dl / "altstore.json").write_text('{"name":"Nocturne"}')
    for h in hosts:
        async with await _legacy(tmp_path / "b" / h, {"host": h}) as c:
            r = await c.get("/altstore.json", follow_redirects=False)
            assert r.status_code == 200
            assert r.headers["content-type"].startswith("application/json")
            assert r.headers["access-control-allow-origin"] == "*"
            assert r.json() == {"name": "Nocturne"}


async def test_reset_pages_served_and_not_cached(tmp_path):
    land = tmp_path / "landing2"
    (land / "reset").mkdir(parents=True)
    (land / "reset" / "index.html").write_text("<html>RESET</html>")
    (land / "reset" / "forgot.html").write_text("<html>FORGOT</html>")
    app = _build(tmp_path)  # builds its own landing; mount ours on a fresh app
    from fastapi import FastAPI
    a = FastAPI()
    mount_landing(a, str(land))
    async with AsyncClient(transport=ASGITransport(app=a), base_url="http://t") as c:
        r = await c.get("/reset-password?token=abc")
        assert r.status_code == 200 and "RESET" in r.text and r.headers["cache-control"] == "no-store"
        r = await c.get("/forgot-password")
        assert r.status_code == 200 and "FORGOT" in r.text
        assert (await c.get("/forgot-password/")).status_code == 200
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://t") as c:
        assert (await c.get("/reset-password")).status_code == 404  # no reset dir in that landing, no clash with SPA


async def test_sw_killswitch_all_hosts_exempt_from_redirect(client):
    for path in ("/service-worker.js", "/sw.js", "/serviceWorker.js"):
        for host in ("t", "spotify.alexcloudweb.es"):
            r = await client.get(path, headers={"Host": host}, follow_redirects=False)
            assert r.status_code == 200, (path, host)
            assert r.headers["content-type"].startswith("application/javascript")
            assert r.headers["cache-control"] == "no-store"
            assert r.headers["service-worker-allowed"] == "/"
            assert r.headers["clear-site-data"] == '"cache", "storage"'
            assert "skipWaiting" in r.text and "unregister()" in r.text and "caches.delete" in r.text
            assert "https://nocturne.alexcloudweb.es" in r.text and "'fetch'" not in r.text
    # sanity: page routes on the legacy host still redirect
    r = await client.get("/", headers={"Host": "spotify.alexcloudweb.es"}, follow_redirects=False)
    assert r.status_code == 301


async def test_index_not_cached_assets_immutable_missing_asset_404(client):
    r = await client.get("/app/")
    assert r.headers["cache-control"] == "no-cache"
    r = await client.get("/app/assets/a.js")
    assert "immutable" in r.headers["cache-control"]
    r = await client.get("/app/assets/index-gone.js")
    assert r.status_code == 404 and "SPA" not in r.text      # never the HTML page for a script


async def test_old_release_assets_still_served(tmp_path):
    rel = tmp_path / "web-releases"
    for v, f in (("1.0.0-a", "index-old.js"), ("1.0.1-b", "index-new.js")):
        (rel / v / "assets").mkdir(parents=True)
        (rel / v / "index.html").write_text(f"<html>{v}</html>")
        (rel / v / "assets" / f).write_text(f)
    (tmp_path / "secret.txt").write_text("no")
    web = tmp_path / "web"
    web.symlink_to(rel / "1.0.1-b")
    app = FastAPI()
    mount_spa(app, str(web))
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://t") as c:
        assert (await c.get("/app/assets/index-new.js")).text == "index-new.js"
        r = await c.get("/app/assets/index-old.js")              # a tab still on 1.0.0
        assert r.status_code == 200 and r.text == "index-old.js" and "immutable" in r.headers["cache-control"]
        assert (await c.get("/app/assets/missing.js")).status_code == 404
        assert (await c.get("/app/assets/..%2F..%2Fsecret.txt")).text != "no"   # traversal never leaks a file


async def test_english_landing_has_its_own_address(tmp_path):
    from fastapi import FastAPI
    from httpx import ASGITransport, AsyncClient
    from nocturne_api.web import mount_landing

    (tmp_path / "index.html").write_text("<html lang=es>hola")
    app = FastAPI()
    mount_landing(app, str(tmp_path))
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://testserver") as c:
        r = await c.get("/en")
        assert r.status_code == 302 and r.headers["location"] == "/"      # no English build installed
        (tmp_path / "en").mkdir()
        (tmp_path / "en" / "index.html").write_text("<html lang=en>hello")
        r = await c.get("/en")
        assert r.status_code == 200 and "hello" in r.text and r.headers["cache-control"] == "no-cache"
        assert "hola" in (await c.get("/")).text
