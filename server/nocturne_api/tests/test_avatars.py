"""Profile photos: upload, privacy, limits and cleaning up."""
from __future__ import annotations

import io
from urllib.parse import urlsplit

import pytest
from PIL import Image

from nocturne_api import avatars, ratelimit


def H(tok):
    return {"Authorization": f"Bearer {tok}"}


def picture(fmt="JPEG", size=(900, 600), **kw):
    b = io.BytesIO()
    Image.new("RGB", size, (200, 30, 30)).save(b, fmt, **kw)
    return b.getvalue()


def path(user):
    u = urlsplit(user["avatar"][0]["url"])
    return u.path.removeprefix("/v1") + "?" + u.query


@pytest.fixture(autouse=True)
def clean(app):
    ratelimit._windows.clear()
    yield
    ratelimit._windows.clear()


async def test_upload_show_replace_delete(client, user_token):
    h = H(user_token)
    exif = Image.Exif()
    exif[0x010F] = "SECRET-CAMERA"
    r = await client.put("/me/avatar", content=picture(exif=exif), headers=h)
    assert r.status_code == 200, r.text
    first = path(r.json()["user"])
    img = await client.get(first)
    assert img.status_code == 200 and img.headers["content-type"] == "image/jpeg" and b"SECRET-CAMERA" not in img.content
    assert Image.open(io.BytesIO(img.content)).size == (512, 512)
    assert (await client.get("/me", headers=h)).json()["avatar"][0]["width"] == 512
    second = path((await client.put("/me/avatar", content=picture("PNG"), headers=h)).json()["user"])
    assert second != first and (await client.get(first)).status_code == 404
    r = await client.delete("/me/avatar", headers=h)
    assert r.json()["user"]["avatar"] == [] and (await client.get(second)).status_code == 404


async def test_refuses_what_is_not_a_photo(client, user_token, monkeypatch):
    h = H(user_token)
    for bad in (b"", b"<svg onload=alert(1)>", b"\xff\xd8\xff\xe0broken", picture("GIF")):
        r = await client.put("/me/avatar", content=bad, headers=h)
        assert r.status_code == 400 and r.json()["code"] == "bad_image"
    monkeypatch.setattr(avatars, "MAX_PIXELS", 1000)
    assert (await client.put("/me/avatar", content=picture(), headers=h)).status_code == 400
    monkeypatch.setattr(avatars, "MAX_BYTES", 100)
    assert (await client.put("/me/avatar", content=picture(), headers=h)).status_code == 413
    assert (await client.put("/me/avatar", content=picture())).status_code == 401


async def test_urls_are_signed_and_stay_in_the_folder(client, user_token):
    p = path((await client.put("/me/avatar", content=picture(), headers=H(user_token))).json()["user"])
    assert (await client.get(p.split("?")[0] + "?sig=x&exp=9999999999")).status_code == 403
    from nocturne_api.signing import sign_avatar_url
    u = urlsplit(sign_avatar_url("nocturne.db"))
    assert (await client.get(u.path.removeprefix("/v1") + "?" + u.query)).status_code == 404
    avatars.remove_file("../nocturne.db")


async def test_too_many_changes(client, user_token, monkeypatch):
    monkeypatch.setattr(avatars, "CHANGES_PER_HOUR", 1)
    assert (await client.put("/me/avatar", content=picture(), headers=H(user_token))).status_code == 200
    assert (await client.put("/me/avatar", content=picture(), headers=H(user_token))).status_code == 429
