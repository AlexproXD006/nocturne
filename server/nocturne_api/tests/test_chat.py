"""Friends writing to each other: only the two of them, and by name only while they are friends."""
from __future__ import annotations

import pytest

from nocturne_api import chat, ratelimit, routes_social, social
from nocturne_api.db import connect

from .test_social import befriend, people  # noqa: F401 - fixture


@pytest.fixture(autouse=True)
def pushed(monkeypatch):
    ratelimit._windows.clear()
    sent = []

    async def push(user_id, event):
        sent.append((user_id, event))
    for module in (chat, routes_social):
        monkeypatch.setattr(module, "push_to_user", push)
    yield sent
    ratelimit._windows.clear()


async def say(who, to, text="hola", status=201, **more):
    return await who("POST", f"/friends/{to.id}/messages", status, json={"text": text, **more})


async def texts(who, other, **params):
    return [m["text"] for m in (await who("GET", f"/friends/{other.id}/messages", params=params))["items"]]


async def test_a_conversation(people, pushed):  # noqa: F811
    ana, bruno, _ = people
    await befriend(ana, bruno)
    pushed.clear()
    first = await say(ana, bruno, "  hola\r\n\n\n\nqué tal\x00  ")
    assert first["mine"] is True and first["text"] == "hola\n\nqué tal"
    assert pushed == [(bruno.id, {"type": "social", "what": "message", "from": ana.id, "name": "Ana"}), (ana.id, {"type": "social", "what": "chat"})]
    await say(bruno, ana, "", trackId="track001")
    got = (await ana("GET", f"/friends/{bruno.id}/messages"))["items"]
    assert [(m["mine"], m["text"], m.get("track", {}).get("id")) for m in got] == [(True, "hola\n\nqué tal", None), (False, "", "track001")]
    assert got[0]["read"] is False and not {"read", "heard", "kept", "forwarded"} & got[1].keys(), "only of what I wrote"
    [mine], [theirs] = (await ana("GET", "/friends/chats"))["items"], (await bruno("GET", "/friends/chats"))["items"]
    assert (mine["person"]["name"], mine["unread"], mine["last"]["track"]["id"]) == ("Bruno", 1, "track001")
    assert (theirs["person"]["name"], theirs["unread"], theirs["last"]["mine"]) == ("Ana", 1, True)


async def test_what_is_not_sent(people):  # noqa: F811
    ana, bruno, carla = people
    await say(ana, bruno, status=404)
    await befriend(ana, bruno)
    await say(ana, bruno, "  \n ", status=400)
    await say(ana, bruno, "x" * 2001, status=400)
    await say(ana, bruno, trackId="gone", status=404)
    await say(ana, carla, status=404)
    for _ in range(chat.PER_MINUTE - 5):
        await say(ana, bruno, "x")
    await say(ana, bruno, "x", status=429)


async def test_nobody_else_reads_it(people, client, admin_token):  # noqa: F811
    ana, bruno, carla = people
    await befriend(ana, bruno)
    await befriend(ana, carla)
    message = await say(ana, bruno, "solo para ti")
    await carla("GET", f"/friends/{bruno.id}/messages", 404)
    assert await texts(carla, ana) == [] and (await carla("GET", "/friends/chats"))["items"] == []
    assert await texts(ana, carla, before=message["id"]) == [], "a message of another conversation is no place in this one"
    await carla("DELETE", f"/friends/messages/{message['id']}", 404)
    admin = {"Authorization": f"Bearer {admin_token}"}
    assert (await client.get(f"/friends/{bruno.id}/messages", headers=admin)).status_code == 404
    assert (await client.get(f"/friends/{bruno.id}/messages")).status_code == 401


async def test_unread_until_opened(people):  # noqa: F811
    ana, bruno, _ = people
    await befriend(ana, bruno)
    await say(ana, bruno)
    await ana("POST", f"/friends/{bruno.id}/songs", 201, json={"trackId": "track001", "note": "escucha"})
    seen = await bruno("GET", "/friends")
    assert (seen["unreadMessages"], seen["unreadSongs"]) == (2, 1)
    await bruno("POST", f"/friends/{ana.id}/messages/read", 204)
    seen = await bruno("GET", "/friends")
    assert (seen["unreadMessages"], seen["unreadSongs"]) == (0, 0)
    assert await texts(bruno, ana) == ["hola", "escucha"], "a song sent from its menu is here too"
    [song] = (await bruno("GET", "/me/songs"))["items"]
    await bruno("DELETE", f"/me/songs/{song['id']}", 204)
    assert await texts(ana, bruno) == ["hola", "escucha"], "out of the songs received, not out of what they wrote"


async def test_pages_go_back(people):  # noqa: F811
    ana, bruno, _ = people
    await befriend(ana, bruno)
    for n in range(5):
        await say(ana, bruno, str(n))
    page = await bruno("GET", f"/friends/{ana.id}/messages", params={"limit": 2})
    assert [m["text"] for m in page["items"]] == ["3", "4"] and page["more"] is True
    page = await bruno("GET", f"/friends/{ana.id}/messages", params={"limit": 3, "before": page["items"][0]["id"]})
    assert [m["text"] for m in page["items"]] == ["0", "1", "2"] and page["more"] is False


async def test_deleting_mine_takes_it_from_both(people):  # noqa: F811
    ana, bruno, _ = people
    await befriend(ana, bruno)
    message = await say(ana, bruno)
    await bruno("DELETE", f"/friends/messages/{message['id']}", 404)
    await ana("DELETE", f"/friends/messages/{message['id']}", 204)
    assert await texts(bruno, ana) == [] and (await bruno("GET", "/friends"))["unreadMessages"] == 0


async def test_who_wrote_it_sees_that_it_was_read(people, pushed):  # noqa: F811
    ana, bruno, _ = people
    await befriend(ana, bruno)
    changed = {"type": "social", "what": "chat"}

    async def read():
        pushed.clear()
        return [m.get("read") for m in (await ana("GET", f"/friends/{bruno.id}/messages"))["items"]]
    await say(ana, bruno)
    await ana("POST", f"/friends/{bruno.id}/songs", 201, json={"trackId": "track001"})
    await ana("POST", f"/friends/{bruno.id}/songs", 201, json={"trackId": "track002"})
    assert await read() == [False, False, False]
    song = (await bruno("GET", "/me/songs"))["items"][0]
    await bruno("DELETE", f"/me/songs/{song['id']}", 204)       # the two ways of the apps from before the chat
    assert pushed == [(ana.id, changed)] and await read() == [False, False, True]
    await bruno("DELETE", f"/me/songs/{song['id']}", 204)
    assert pushed == []
    await bruno("POST", "/me/songs/read", 204)
    assert pushed == [(ana.id, changed)] and await read() == [False, True, True]
    await bruno("POST", f"/friends/{ana.id}/messages/read", 204)
    assert pushed == [(bruno.id, changed), (ana.id, changed)] and await read() == [True, True, True]
    await bruno("POST", f"/friends/{ana.id}/messages/read", 204)
    await bruno("POST", "/me/songs/read", 204)
    assert pushed == []
    [mine] = (await ana("GET", "/friends/chats"))["items"]
    assert mine["last"]["read"] is True


async def test_no_longer_friends(people, pushed):  # noqa: F811
    ana, bruno, _ = people
    await befriend(ana, bruno)
    await say(ana, bruno)
    await ana("POST", f"/friends/{bruno.id}/songs", 201, json={"trackId": "track001", "note": "escucha"})
    await say(bruno, ana, "vale")
    known = [await bruno("GET", f"/friends/{ana.id}/messages"), await ana("GET", f"/friends/{bruno.id}/messages")]
    assert [p["person"]["name"] for p in known] == ["Ana", "Bruno"]

    async def part():
        await bruno("DELETE", f"/friends/{ana.id}", 204)

    async def block():
        await bruno("PUT", f"/friends/{ana.id}/block", 204)

    async def disable(on=1):
        with connect() as conn:
            conn.execute("UPDATE v1_accounts SET disabled=? WHERE id=?", (on, ana.id))

    seen = []
    for end, again in ((part, None), (block, lambda: bruno("DELETE", f"/friends/{ana.id}/block", 204)), (disable, lambda: disable(0))):
        pushed.clear()
        await end()
        if end is not disable:
            assert pushed == [(ana.id, {"type": "social", "what": "chat"})], "their app looks again, and is not told why"
        for me, other in ((bruno, ana), (ana, bruno)):
            if end is disable and me is ana:
                continue        # cannot sign in
            page = await me("GET", f"/friends/{other.id}/messages")
            assert page["person"] == {"id": other.id, "name": "", "avatar": [], "gone": True}
            assert [m["text"] for m in page["items"]] == ["hola", "escucha", "vale"]
            assert not any({"read", "heard", "kept", "forwarded"} & m.keys() for m in page["items"])
            [only] = (await me("GET", "/friends/chats"))["items"]
            assert only["person"] == page["person"] and only["unread"] == 0 and only["last"] == page["items"][-1]
            songs, overview = (await me("GET", "/me/songs"))["items"], await me("GET", "/friends")
            assert songs == [] and (overview["unreadMessages"], overview["unreadSongs"], overview["friends"]) == (0, 0, [])
            await say(me, other, status=404)
            await me("POST", f"/friends/{other.id}/messages/read", 404)
            await me("POST", "/me/songs/read", 204)
            seen.append((me.id, page, only, overview["received"]))
        if again:
            await again()
        if end is not disable:
            await befriend(ana, bruno)
        assert [await bruno("GET", f"/friends/{ana.id}/messages"), await ana("GET", f"/friends/{bruno.id}/messages")] == known
        assert (await bruno("GET", "/friends"))["unreadMessages"] == 2 and len((await bruno("GET", "/me/songs"))["items"]) == 1
    assert seen[0] == seen[2] == seen[4] and seen[1] == seen[3], "one cannot be told from another"


async def test_mine_can_be_deleted_when_the_other_is_gone(people, pushed):  # noqa: F811
    ana, bruno, _ = people
    await befriend(ana, bruno)
    message = await say(ana, bruno)
    await bruno("PUT", f"/friends/{ana.id}/block", 204)
    pushed.clear()
    await ana("DELETE", f"/friends/messages/{message['id']}", 204)
    assert pushed == [(ana.id, {"type": "social", "what": "chat"})], "nothing reaches who is not a friend"
    for me, other in ((ana, bruno), (bruno, ana)):
        await me("GET", f"/friends/{other.id}/messages", 404)
        assert (await me("GET", "/friends/chats"))["items"] == []


async def test_declining_tells_nobody(people, pushed):  # noqa: F811
    ana, bruno, _ = people
    await ana("POST", "/friends/requests", 202, json={"username": "bruno"})
    pushed.clear()
    await bruno("DELETE", f"/friends/{ana.id}", 204)
    await ana("POST", "/friends/requests", 202, json={"username": "bruno"})
    pushed.clear()
    await bruno("PUT", f"/friends/{ana.id}/block", 204)
    assert pushed == []


async def test_a_deleted_account_takes_its_messages(people):  # noqa: F811
    ana, bruno, _ = people
    await befriend(ana, bruno)
    await say(ana, bruno)
    await say(bruno, ana)
    social.forget_account(ana.id)
    assert (await bruno("GET", "/friends/chats"))["items"] == []


async def test_each_two_people_have_their_own_room(people, monkeypatch):  # noqa: F811
    ana, bruno, carla = people
    await befriend(ana, bruno)
    await befriend(ana, carla)
    monkeypatch.setattr(social, "MESSAGES_KEPT", 2)
    await say(ana, carla, "de otra")
    for n in range(4):
        await say(ana if n % 2 else bruno, bruno if n % 2 else ana, str(n))
    assert await texts(ana, bruno) == ["2", "3"] and await texts(ana, carla) == ["de otra"]
