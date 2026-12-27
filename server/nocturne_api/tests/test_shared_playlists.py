"""Public playlists: publish / unpublish, what a stranger can see, and the page behind the link."""
from __future__ import annotations

import re
from html import unescape
from urllib.parse import parse_qs, urlsplit

import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient

from nocturne_api import config, shared_playlists as sp
from .test_playlists import _create, _login

pytestmark = pytest.mark.asyncio


async def _publish(client, h, pid, public=True):
    r = await client.put(f"/playlists/{pid}/share", json={"public": public}, headers=h)
    assert r.status_code == 200, r.text
    return r.json()


async def _page(path, **headers):
    app = FastAPI()
    sp.mount_shared(app)
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://testserver") as c:
        return await c.get(path, headers=headers)


async def test_private_by_default_and_link_lifecycle(client):
    h = await _login(client, "sh_alice")
    d = await _create(client, h, name="Verano", trackIds=["track001", "track002"])
    assert d["public"] is False and "shareUrl" not in d
    a = await _publish(client, h, d["id"])
    token = a["shareUrl"].rsplit("/", 1)[1]
    assert a["public"] is True and "/lista/" in a["shareUrl"] and len(token) >= 20
    assert (await _publish(client, h, d["id"]))["shareUrl"] == a["shareUrl"]      # idempotent
    listed = (await client.get("/library/playlists", headers=h)).json()["items"]
    assert next(p for p in listed if p["id"] == d["id"])["shareUrl"] == a["shareUrl"]
    v = await client.get(f"/shared/{token}")                                       # no account
    assert v.status_code == 200 and v.json()["name"] == "Verano" and v.json()["trackCount"] == 2
    assert "noindex" in v.headers["x-robots-tag"]
    off = await _publish(client, h, d["id"], False)
    assert off["public"] is False and "shareUrl" not in off
    assert (await client.get(f"/shared/{token}")).status_code == 404
    again = await _publish(client, h, d["id"])
    assert not again["shareUrl"].endswith(token)                                   # the old link stays dead


async def test_public_view_leaks_nothing_sensitive(client):
    h = await _login(client, "sh_bob")
    d = await _create(client, h, trackIds=["track001"])
    token = (await _publish(client, h, d["id"]))["shareUrl"].rsplit("/", 1)[1]
    r = await client.get(f"/shared/{token}")
    assert "stream" not in r.text and "sh_bob" not in r.text.replace('"ownerName":"sh_bob"', "")
    assert set(r.json()["tracks"][0]) == {"title", "artists", "duration", "artwork"}
    from nocturne_api.db import connect
    with connect() as c:
        c.execute("UPDATE v1_accounts SET display_name='me@example.com' WHERE username='sh_bob'")
    assert (await client.get(f"/shared/{token}")).json()["ownerName"] == ""


async def test_only_editors_publish_and_others_read_only(client):
    a, b = await _login(client, "sh_carol"), await _login(client, "sh_dave")
    d = await _create(client, a, trackIds=["track001"])
    assert (await client.put(f"/playlists/{d['id']}/share", json={"public": True}, headers=b)).status_code == 404
    assert (await client.put(f"/playlists/{d['id']}/share", json={"public": True})).status_code == 401
    assert (await client.get(f"/playlists/{d['id']}", headers=b)).status_code == 404
    await _publish(client, a, d["id"])
    seen = await client.get(f"/playlists/{d['id']}", headers=b)
    assert seen.status_code == 200 and seen.json()["editable"] is False and "shareUrl" not in seen.json()
    assert (await client.patch(f"/playlists/{d['id']}", json={"name": "x"}, headers=b)).status_code == 403
    assert (await client.put(f"/playlists/{d['id']}/share", json={"public": False}, headers=b)).status_code == 403


async def test_deleting_the_playlist_kills_the_link(client):
    h = await _login(client, "sh_erin")
    d = await _create(client, h, trackIds=["track001"])
    token = (await _publish(client, h, d["id"]))["shareUrl"].rsplit("/", 1)[1]
    await client.delete(f"/playlists/{d['id']}", headers=h)
    assert (await client.get(f"/shared/{token}")).status_code == 404


async def test_page_renders_escaped_with_preview_tags(client):
    h = await _login(client, "sh_frank")
    d = await _create(client, h, name='<script>alert(1)</script>"', description="a & b", trackIds=["track001"])
    token = (await _publish(client, h, d["id"]))["shareUrl"].rsplit("/", 1)[1]
    r = await _page(f"/lista/{token}", **{"accept-language": "es-ES"})
    assert r.status_code == 200 and "<script" not in r.text and "&lt;script&gt;" in r.text
    assert 'property="og:title"' in r.text and f"/app/?lista={token}" in r.text and "1 canción" in r.text
    assert "default-src 'none'" in r.headers["content-security-policy"] and r.headers["x-robots-tag"] == "noindex"
    assert "1 song" in (await _page(f"/lista/{token}", **{"accept-language": "en-GB"})).text


async def test_page_offers_the_installed_app_with_a_plain_link(client):
    h = await _login(client, "sh_grace")
    d = await _create(client, h, trackIds=["track001"])
    token = (await _publish(client, h, d["id"]))["shareUrl"].rsplit("/", 1)[1]
    for lang, label in (("es-ES", "Abrir en la app"), ("en-GB", "Open in the app")):
        r = await _page(f"/lista/{token}", **{"accept-language": lang})
        href = re.search(rf'<a [^>]*href="(nocturne:[^"]+)">{label}</a>', r.text).group(1)
        link = urlsplit(unescape(href))
        assert (link.scheme, link.netloc, link.path) == ("nocturne", "open", "")
        assert parse_qs(link.query) == {"lista": [token], "server": [config.PUBLIC_URL]}
        assert "<script" not in r.text and "default-src 'none'" in r.headers["content-security-policy"]
    assert "nocturne:" not in (await _page(f"/lista/{'A' * 22}")).text


async def test_page_for_unknown_or_bad_tokens(client):
    for t in ("A" * 22, "short", "x' OR '1'='1"):
        r = await _page(f"/lista/{t}", **{"accept-language": "es"})
        assert r.status_code == 404 and "ya no está disponible" in r.text


async def test_info_advertises_playlist_sharing(client):
    assert (await client.get("/info")).json()["capabilities"]["playlistSharing"] is True
