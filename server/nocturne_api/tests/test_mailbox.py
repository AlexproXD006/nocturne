"""The mailbox: suggestions and problems people write, the same crash only once, and what the server notices by itself."""
from __future__ import annotations

import pytest

from nocturne_api import config, diagnostics, mailer, ratelimit
from nocturne_api.db import connect

pytestmark = pytest.mark.asyncio

CRASH = {"kind": "js", "version": "2.2.0", "os": "Windows", "device": "desktop", "trace": "TypeError: x is null\n at a (index-Ab12Cd34.js:1:200)"}


@pytest.fixture(autouse=True)
def empty():
    def clear():
        ratelimit._windows.clear()
        with connect() as conn:
            conn.execute("DELETE FROM v1_diagnostics")
    clear()
    yield
    clear()


@pytest.fixture
def user(user_token):
    return {"Authorization": f"Bearer {user_token}"}


@pytest.fixture
def admin(admin_token):
    return {"Authorization": f"Bearer {admin_token}"}


async def box(client, admin) -> list[dict]:
    return (await client.get("/admin/diagnostics", headers=admin)).json()["reports"]


async def test_somebody_writes_and_the_administrator_reads(client, user, admin):
    body = {"type": "idea", "message": "  Un temporizador para dormir  ", "version": "2.2.0", "os": "iOS 27", "device": "ios", "log": "token=SECRETO123 ok"}
    assert (await client.post("/feedback", json=body)).status_code == 401
    assert (await client.post("/feedback", headers=user, json=body)).status_code == 201
    [got] = await box(client, admin)
    assert (got["kind"], got["source"], got["message"], got["version"], got["done"], got["count"]) == ("idea", "manual", "Un temporizador para dormir", "2.2.0", False, 1)
    assert "SECRETO123" not in got["body"] and got["username"]
    assert (await client.get("/admin/diagnostics", headers=user)).status_code == 403


@pytest.mark.parametrize("wrong", [{"type": "spam"}, {"message": "  "}, {"message": "x" * 4001}, {"log": "x" * 50_000}])
async def test_what_is_not_taken(client, user, wrong):
    assert (await client.post("/feedback", headers=user, json={"type": "bug", "message": "falla algo", **wrong})).status_code == 400


async def test_nobody_floods_it(client, user):
    codes = [(await client.post("/feedback", headers=user, json={"type": "bug", "message": "falla algo"})).status_code for _ in range(11)]
    assert codes == [201] * 10 + [429]


async def test_the_same_crash_is_told_once(client, user, admin):
    first = (await client.post("/diagnostics/crash", headers=user, json=CRASH)).json()["id"]
    again = {**CRASH, "version": "2.2.1", "trace": CRASH["trace"].replace("Ab12Cd34", "Zz98Yy76").replace("200", "431")}
    assert (await client.post("/diagnostics/crash", headers=user, json=again)).json()["id"] == first
    await client.post("/diagnostics/crash", headers=user, json={**CRASH, "trace": "RangeError: other"})
    found = {r["id"]: r for r in await box(client, admin)}
    assert len(found) == 2 and found[first]["count"] == 2 and found[first]["version"] == "2.2.1"


async def test_done_until_another_version_has_it(client, user, admin):
    rid = (await client.post("/diagnostics/crash", headers=user, json=CRASH)).json()["id"]
    assert (await client.patch(f"/admin/diagnostics/{rid}", headers=user, json={"done": True})).status_code == 403
    assert (await client.patch("/admin/diagnostics/none", headers=admin, json={"done": True})).status_code == 404
    assert (await client.patch(f"/admin/diagnostics/{rid}", headers=admin, json={"done": True})).status_code == 204
    await client.post("/diagnostics/crash", headers=user, json=CRASH)
    assert (await box(client, admin))[0]["done"] is True, "somebody who has not updated"
    await client.post("/diagnostics/crash", headers=user, json={**CRASH, "version": "2.3.0"})
    assert (await box(client, admin))[0]["done"] is False


async def test_only_what_is_done_can_be_cleared(client, user, admin):
    rid = (await client.post("/diagnostics/crash", headers=user, json=CRASH)).json()["id"]
    await client.post("/feedback", headers=user, json={"type": "idea", "message": "una idea"})
    assert (await client.get("/admin/diagnostics/count", headers=admin)).json() == {"open": 2}
    await client.patch(f"/admin/diagnostics/{rid}", headers=admin, json={"done": True})
    assert (await client.get("/admin/diagnostics/count", headers=admin)).json() == {"open": 1}
    assert (await client.delete("/admin/diagnostics?done=true", headers=admin)).status_code == 204
    assert [r["kind"] for r in await box(client, admin)] == ["idea"]


async def test_crashes_do_not_push_out_what_people_write(client, user, admin, monkeypatch):
    monkeypatch.setattr(diagnostics, "KEEP_ROWS", 2)
    await client.post("/feedback", headers=user, json={"type": "idea", "message": "una idea"})
    for name in ("Uno", "Dos", "Tres"):
        await client.post("/diagnostics/crash", headers=user, json={**CRASH, "trace": f"{name}Error"})
    assert sorted(r["body"] or r["message"] for r in await box(client, admin)) == ["DosError", "TresError", "una idea"]


async def test_the_server_tells_where_it_failed_and_nothing_else(client, admin):
    def fails():
        raise ValueError("Canción Secreta de Ana")
    for _ in range(2):
        try:
            fails()
        except ValueError as error:
            diagnostics.note_failure("GET /library/tracks/{track_id}", error)
    [got] = await box(client, admin)
    assert (got["kind"], got["count"], got["username"]) == ("server", 2, None)
    assert "ValueError · GET /library/tracks/{track_id}" in got["body"] and "fails" in got["body"] and "Secreta" not in got["body"]


async def test_one_mail_an_hour_without_what_it_says(client, user, monkeypatch):
    sent = []
    monkeypatch.setattr(config, "ADMIN_NOTIFY_EMAIL", "admin@example.com")
    monkeypatch.setattr(mailer, "is_configured", lambda: True)
    monkeypatch.setattr(mailer, "send_mail", lambda *a: sent.append(a))
    monkeypatch.setattr(diagnostics, "_last_notice", 0.0)
    for _ in range(3):
        await client.post("/feedback", headers=user, json={"type": "bug", "message": "algo muy mio"})
    assert len(sent) == 1 and "algo muy mio" not in str(sent)
