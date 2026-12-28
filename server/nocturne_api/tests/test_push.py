"""Messages with the app closed: who is told, what, for how long, and that sending never notices."""
from __future__ import annotations

import asyncio
import json
import logging
import time

import httpx
import pytest
from cryptography.hazmat.primitives.asymmetric import ec

import database as nova_db
from nocturne_api import auth as accounts, config, push, ratelimit, tokens, web_push
from nocturne_api.db import connect

from .test_social import PASSWORD, befriend, people  # noqa: F401 - fixture
from .test_web_push import opened

SONG = "track001"


class Device:
    """A browser or a phone that has turned them on."""

    def __init__(self, person, name: str):
        self.person, self.key, self.auth = person, ec.generate_private_key(web_push.CURVE), name.encode().ljust(16, b".")[:16]
        self.endpoint = f"https://updates.push.services.mozilla.com/wpush/v2/{name}"

    @property
    def body(self) -> dict:
        point = self.key.public_key().public_bytes(web_push.serialization.Encoding.X962, web_push.serialization.PublicFormat.UncompressedPoint)
        return {"endpoint": self.endpoint, "keys": {"p256dh": web_push.b64(point), "auth": web_push.b64(self.auth)}}

    async def on(self, person=None, status=204):
        await (person or self.person)("POST", "/push/subscriptions", status, json=self.body)
        return self


class Services:
    """Those that carry them: what they got, and what they answer."""

    def __init__(self):
        self.got: list[httpx.Request] = []
        self.answers: list = []

    async def __call__(self, request: httpx.Request) -> httpx.Response:
        self.got.append(request)
        answer = self.answers.pop(0) if self.answers else 201
        if isinstance(answer, Exception):
            raise answer
        if callable(answer):
            answer = await answer()
        return answer if isinstance(answer, httpx.Response) else httpx.Response(answer)

    def read(self, device: Device) -> list[dict]:
        return [json.loads(opened(r.content, device.key, device.auth)) for r in self.got if str(r.url) == device.endpoint]


async def settle():
    while push._waiting:
        await asyncio.gather(*push._waiting, return_exceptions=True)


def rows(column="endpoint"):
    with connect() as conn:
        return [r[0] for r in conn.execute(f"SELECT {column} FROM v1_push_subscriptions ORDER BY rowid")]


@pytest.fixture(autouse=True)
def services(monkeypatch):
    ratelimit._windows.clear()
    with connect() as conn:
        conn.execute("DELETE FROM v1_push_subscriptions")
    out = Services()
    monkeypatch.setattr(push, "_TRANSPORT", httpx.MockTransport(out))
    monkeypatch.setattr(push, "RETRY_S", 0.0)
    monkeypatch.setattr(push.random, "random", lambda: 0.0)
    yield out
    ratelimit._windows.clear()


@pytest.fixture
async def two(people):  # noqa: F811
    ana, bruno, carla = people
    await befriend(ana, bruno)
    return ana, bruno, await Device(bruno, "phone").on()


async def say(who, to, text="hola", status=201, **more):
    sent = await who("POST", f"/friends/{to.id}/messages", status, json={"text": text, **more})
    await settle()
    return sent


# ── What gets there ──────────────────────────────────────────────────────────

async def test_a_message_reaches_the_other_and_only_them(two, services):
    ana, bruno, phone = two
    laptop, mine = await Device(bruno, "laptop").on(), await Device(ana, "ana").on()
    await say(ana, bruno, " ¿Vienes?\n\nA las 8 ")
    note = {"type": "message", "from": ana.id, "title": "Ana", "body": "¿Vienes? A las 8", "tag": f"chat:{ana.id}"}
    assert services.read(phone) == services.read(laptop) == [note] and services.read(mine) == []
    sent = services.got[0]
    assert sent.method == "POST" and sent.headers["ttl"] == "86400" and sent.headers["urgency"] == "high" and sent.headers["content-encoding"] == "aes128gcm"
    assert sent.headers["authorization"].startswith("vapid t=") and sent.headers["authorization"].endswith(push.identity().public)
    assert len(sent.headers["topic"]) == 32 and ana.id not in sent.headers["topic"]
    assert "Vienes" not in sent.content.decode("latin-1") and "cookie" not in sent.headers


async def test_a_song_is_told_in_the_language_of_who_gets_it(two, services):
    ana, bruno, phone = two
    title = nova_db.get_track(SONG)["title"]
    for language, text in ((None, f"Te ha enviado una canción: {title}"), ("en", f"Sent you a song: {title}")):
        with connect() as conn:
            conn.execute("UPDATE v1_accounts SET language=? WHERE id=?", (language, bruno.id))
        services.got.clear()
        await say(ana, bruno, "", trackId=SONG)
        await ana("POST", f"/friends/{bruno.id}/songs", 201, json={"trackId": SONG})
        await settle()
        await ana("POST", f"/friends/{bruno.id}/songs", 201, json={"trackId": SONG, "note": "escucha esto"})
        await settle()
        assert [n["body"] for n in services.read(phone)] == [text, text, "escucha esto"]


@pytest.mark.parametrize("text, body", [
    ("a" * 180, "a" * 180),
    ("a" * 181, "a" * 180 + "…"),
    ("👨‍👩‍👧‍👦" * 280, None),
    ("é" * 2000, "é" * 180 + "…"),
    ("e" + "\u0301" * 1900, None),          # one letter with more marks than fit
    ("\"\\\u2028" * 600, None),
])
async def test_a_long_text_is_cut_between_letters_and_fits(two, services, text, body):
    ana, bruno, phone = two
    with connect() as conn:
        conn.execute("UPDATE v1_accounts SET display_name=? WHERE id=?", ("🧑🏽‍🚀" * 60, ana.id))
    await say(ana, bruno, text)
    [note] = services.read(phone)
    [sent] = services.got
    assert len(sent.content) <= 4096
    if body is not None:
        assert note["body"] == body
    whole = "👨‍👩‍👧‍👦"
    assert note["title"].rstrip("…").replace("🧑🏽‍🚀", "") == ""
    if whole in text:
        assert note["body"].rstrip("…").replace(whole, "") == "" and note["body"].endswith("…")


# ── For how long ─────────────────────────────────────────────────────────────

async def _login(client, person) -> tuple[str, str]:
    name = (await client.get("/me", headers=person.headers)).json()["username"]
    out = (await client.post("/auth/login", json={"username": name, "password": PASSWORD})).json()
    return out["accessToken"], out["refreshToken"]


async def test_it_ends_with_the_session(two, services, client):
    ana, bruno, phone = two
    access, refresh = await _login(client, bruno)
    other = Device(bruno, "other")
    r = await client.post("/push/subscriptions", json=other.body, headers={"Authorization": f"Bearer {access}"})
    assert r.status_code == 204
    await say(ana, bruno, "uno")
    assert len(services.read(other)) == len(services.read(phone)) == 1
    r = await client.post("/auth/logout", json={"refreshToken": refresh})
    assert r.status_code in (200, 204)
    await say(ana, bruno, "dos")
    assert len(services.read(other)) == 1 and len(services.read(phone)) == 2, "only that session"


@pytest.mark.parametrize("end", [
    lambda who: tokens.revoke_all_user_families(who.id),                                                        # a new password
    lambda who: _sql("UPDATE v1_accounts SET disabled=1 WHERE id=?", who.id),
    lambda who: _sql("UPDATE v1_refresh_tokens SET expires_at='2020-01-01T00:00:00+00:00' WHERE user_id=?", who.id),
    lambda who: _sql("DELETE FROM v1_token_families WHERE user_id=?", who.id),
    lambda who: _sql("UPDATE v1_token_families SET revoked_at='2026-01-01T00:00:00+00:00' WHERE user_id=?", who.id),
    lambda who: _sql("UPDATE v1_push_subscriptions SET family_id=(SELECT id FROM v1_token_families WHERE user_id!=? AND revoked_at IS NULL"
                     " ORDER BY created_at DESC LIMIT 1)", who.id),                                            # the session of somebody else
    lambda who: _sql("UPDATE v1_push_subscriptions SET family_id='' WHERE user_id=?", who.id),
])
async def test_it_ends_at_once(two, services, end):
    ana, bruno, phone = two
    message = await say(ana, bruno, "antes")
    assert len(services.got) == 1
    end(bruno)
    push.message_sent(message["id"])        # as if it had been waiting
    await settle()
    assert len(services.got) == 1
    with connect() as conn:
        conn.execute("UPDATE v1_accounts SET disabled=0 WHERE id=?", (bruno.id,))


def _sql(sql, *args):
    with connect() as conn:
        conn.execute(sql, args)


async def test_deleting_the_account_leaves_none(client, admin_token, services):
    user_id = accounts.create_account("push_gone", PASSWORD)
    r = await client.post("/auth/login", json={"username": "push_gone", "password": PASSWORD})
    phone = Device(None, "gone")
    assert (await client.post("/push/subscriptions", json=phone.body, headers={"Authorization": f"Bearer {r.json()['accessToken']}"})).status_code == 204
    r = await client.delete(f"/admin/users/{user_id}", headers={"Authorization": f"Bearer {admin_token}"})
    assert r.status_code == 204 and rows() == []


@pytest.mark.parametrize("stop", ["part", "block", "delete", "read"])
async def test_what_there_is_no_reason_to_tell_any_more(two, services, stop):
    ana, bruno, phone = two
    message = await say(ana, bruno)
    services.got.clear()
    if stop == "part":
        await bruno("DELETE", f"/friends/{ana.id}", 204)
    elif stop == "block":
        await bruno("PUT", f"/friends/{ana.id}/block", 204)
    elif stop == "delete":
        await ana("DELETE", f"/friends/messages/{message['id']}", 204)
    else:
        await bruno("POST", f"/friends/{ana.id}/messages/read", 204)
    push.message_sent(message["id"])
    await settle()
    assert services.got == []


# ── Subscriptions ────────────────────────────────────────────────────────────

async def test_turning_it_on_again_and_off(two, services):
    ana, bruno, phone = two
    services.answers = [403]
    await say(ana, bruno)
    assert rows("failures") == [1]
    await phone.on()
    assert rows() == [phone.endpoint] and rows("failures") == [0]
    await ana("DELETE", "/push/subscriptions", 204, json={"endpoint": phone.endpoint})
    assert rows() == [phone.endpoint], "only its owner"
    await bruno("DELETE", "/push/subscriptions", 204, json={"endpoint": phone.endpoint})
    await bruno("DELETE", "/push/subscriptions", 204, json={"endpoint": phone.endpoint})
    assert rows() == []


async def test_a_device_that_changes_hands(two, services, people):  # noqa: F811
    ana, bruno, phone = two
    carla = people[2]
    await befriend(ana, carla)
    await phone.on(carla)
    assert rows("user_id") == [carla.id]
    await say(ana, bruno, "para Bruno")
    assert services.got == []
    await say(ana, carla, "para Carla")
    assert [n["body"] for n in services.read(phone)] == ["para Carla"]


async def test_so_many_for_each_account(two, monkeypatch):
    ana, bruno, phone = two
    monkeypatch.setattr(push, "PER_ACCOUNT", 3)
    for n in range(3):
        await Device(bruno, f"d{n}").on()
    assert [e.rsplit("/", 1)[-1] for e in rows()] == ["d0", "d1", "d2"], "the oldest goes"
    monkeypatch.setattr(push, "PER_HOUR", 5)
    await phone.on()
    await phone.on(status=429)


async def test_only_what_it_can_use(two):
    _, bruno, phone = two
    good = phone.body
    for body in ({**good, "endpoint": "https://10.0.0.1/x"}, {**good, "endpoint": "https://evilpush.apple.com/x"},
                 {**good, "keys": {**good["keys"], "p256dh": "AAAA"}}, {**good, "keys": {**good["keys"], "auth": "x"}}):
        assert (await bruno("POST", "/push/subscriptions", 400, json=body))["code"] == "bad_request"
    assert rows() == [phone.endpoint]


async def test_nobody_gets_in_without_a_session(client):
    for method, path in (("GET", "/push/key"), ("POST", "/push/subscriptions"), ("DELETE", "/push/subscriptions")):
        assert (await client.request(method, path, json={"endpoint": "x", "keys": {"p256dh": "x", "auth": "x"}})).status_code == 401


async def test_the_key_and_the_switch(two, services, client, monkeypatch):
    ana, bruno, phone = two
    key = (await bruno("GET", "/push/key"))["key"]
    assert key == push.identity().public and len(web_push.unb64(key)) == 65
    assert (await client.get("/info")).json()["capabilities"]["push"] is True
    monkeypatch.setattr(config, "PUSH", False)
    assert (await client.get("/info")).json()["capabilities"]["push"] is False
    await bruno("GET", "/push/key", 404)
    await phone.on(status=404)
    await say(ana, bruno)
    assert services.got == []


# ── When it does not go well ─────────────────────────────────────────────────

async def test_an_address_that_is_gone(two, services):
    ana, bruno, phone = two
    for answer in (404, 410):
        await phone.on()
        services.answers = [answer]
        await say(ana, bruno)
        assert rows() == []


async def test_one_more_try(two, services):
    ana, bruno, phone = two
    for first in (httpx.Response(429, headers={"Retry-After": "0"}), 503, httpx.ConnectTimeout("x"), httpx.ConnectError("x")):
        services.got.clear()
        services.answers = [first]
        await say(ana, bruno)
        assert len(services.got) == 2 and services.got[0].content != services.got[1].content and rows("failures") == [0]


async def test_not_when_it_is_told_to_wait_too_long_or_there_is_no_reason_any_more(two, services, monkeypatch):
    ana, bruno, phone = two
    services.answers = [httpx.Response(429, headers={"Retry-After": "3600"})]
    await say(ana, bruno)
    assert len(services.got) == 1 and rows("failures") == [1]

    async def meanwhile():
        tokens.revoke_all_user_families(bruno.id)
        return httpx.Response(503)
    services.got.clear()
    services.answers = [meanwhile]
    await say(ana, bruno)
    assert len(services.got) == 1, "they signed out before the second try"


async def test_ten_failures_in_a_row(two, services):
    ana, bruno, phone = two
    services.answers = [403] * 9
    for _ in range(10):
        await say(ana, bruno)
    assert rows("failures") == [0], "the tenth went well"
    services.answers = [httpx.Response(302, headers={"Location": "http://10.0.0.1/"})] * 10
    services.got.clear()
    for _ in range(10):
        await say(ana, bruno)
    assert rows() == [] and {r.url.host for r in services.got} == {"updates.push.services.mozilla.com"}, "it does not go where it is sent"


async def test_sending_does_not_wait_nor_fail(two, services, monkeypatch):
    ana, bruno, phone = two
    let_go = asyncio.Event()

    async def slow():
        await let_go.wait()
        return httpx.Response(201)
    services.answers = [slow]
    began = time.monotonic()
    await ana("POST", f"/friends/{bruno.id}/messages", 201, json={"text": "uno"})
    assert time.monotonic() - began < 2 and push._waiting
    let_go.set()
    await settle()
    for name in ("_due", "_request", "_result"):
        with monkeypatch.context() as m:
            m.setattr(push, name, lambda *a: 1 / 0)
            await say(ana, bruno, name)
    with monkeypatch.context() as m:
        m.setattr(push, "WAITING_MAX", 0)
        await say(ana, bruno, "llena")
    with monkeypatch.context() as m:
        m.setattr(push, "_send", None)
        await say(ana, bruno, "rota")
    assert len((await ana("GET", f"/friends/{bruno.id}/messages"))["items"]) == 6


async def test_the_addresses_are_not_written_in_the_log(two, services, caplog):
    ana, bruno, phone = two
    with caplog.at_level(logging.DEBUG), caplog.at_level(logging.INFO, logger="httpx"):
        services.answers = [500, 500]
        await say(ana, bruno, "secreto-123")
        services.answers = [httpx.ConnectError("x"), 410]
        await say(ana, bruno, "secreto-123")
    said = caplog.text
    assert "/wpush/" not in said and "secreto-123" not in said and web_push.b64(phone.auth) not in said
    assert "updates.push.services.mozilla.com answered 500" in said
