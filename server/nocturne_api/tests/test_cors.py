"""Nocturne's own apps may call the API whatever NOCTURNE_CORS_ORIGINS says (conftest sets it to http://testserver)."""
import pytest

from nocturne_api import config


@pytest.mark.parametrize("origin", config.APP_ORIGINS + ("http://testserver",))
async def test_the_apps_and_the_configured_origins_get_in(client, origin):
    res = await client.get("/info", headers={"Origin": origin})
    assert res.status_code == 200
    assert res.headers["access-control-allow-origin"] == origin


@pytest.mark.parametrize("origin", ["https://example.com", "http://tauri.localhost.example.com", "https://tauri.localhost", "null"])
async def test_nobody_else_does(client, origin):
    assert "access-control-allow-origin" not in (await client.get("/info", headers={"Origin": origin})).headers
