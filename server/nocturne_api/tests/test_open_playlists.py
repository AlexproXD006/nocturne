"""Playlists open to every account and playlists several people fill: above all, who can NOT see or change what."""
from __future__ import annotations

import json

import pytest

import database as nova_db
from nocturne_api import playlist_access as access, playlists as pl, social
from nocturne_api.auth import create_account
from nocturne_api.db import connect
from .test_smart_playlists import _rules
from .test_social import Person, befriend
from .test_subsonic import rest  # noqa: F401  (fixture)

PASSWORD = "a-long-password-1"
TABLES = ("v1_open_playlists", "v1_playlist_editors", "v1_playlist_entry_by")


async def sign_up(client, name: str, shown: str) -> Person:
    user_id = create_account(name, PASSWORD, role="user")
    with connect() as conn:
        conn.execute("UPDATE v1_accounts SET display_name=? WHERE id=?", (shown, user_id))
    r = await client.post("/auth/login", json={"username": name, "password": PASSWORD})
    return Person(client, user_id, r.json()["accessToken"])


@pytest.fixture
async def people(app, client):
    """Ana owns the playlists. Everybody is an account of this server; nobody is a friend yet. The database is shared
    with the other test files: nothing of theirs is left in it."""
    before = {row["id"] for row in nova_db.get_playlists()}
    with connect() as conn:
        for table in TABLES:
            conn.execute(f"DELETE FROM {table}")
    yield [await sign_up(client, "opl_ana", "Ana"), await sign_up(client, "opl_bruno", "Bruno"),
           await sign_up(client, "opl_carla@example.com", "opl_carla@example.com")]
    for row in nova_db.get_playlists():
        if row["id"] not in before:
            pl.delete(row["id"])
    with connect() as conn:
        ids = [r["id"] for r in conn.execute("SELECT id FROM v1_accounts WHERE username LIKE 'opl\\_%' ESCAPE '\\'")]
    for user_id in ids:
        social.forget_account(user_id)
    with connect() as conn:
        for user_id in ids:
            conn.execute("DELETE FROM v1_app_passwords WHERE user_id=?", (user_id,))
            conn.execute("DELETE FROM v1_accounts WHERE id=?", (user_id,))
        for table in TABLES:
            conn.execute(f"DELETE FROM {table}")


@pytest.fixture
async def admin(client, admin_token):
    with connect() as conn:
        uid = conn.execute("SELECT id FROM v1_accounts WHERE username='testadmin'").fetchone()["id"]
    return Person(client, uid, admin_token)


async def new(person, *songs, name="Mine"):
    return (await person("POST", "/playlists", 201, json={"name": name, "trackIds": list(songs) or ["track001"]}))["id"]


async def opened(person, *songs, **kw):
    pid = await new(person, *songs, **kw)
    assert (await person("PUT", f"/playlists/{pid}/open", json={"on": True}))["open"] is True
    return pid


async def library(person):
    return [p["id"] for p in (await person("GET", "/library/playlists?limit=200"))["items"]]


async def open_ids(person):
    return [p["id"] for p in (await person("GET", "/playlists/open?limit=200"))["items"]]


async def with_editor(ana, bruno, *songs):
    await befriend(bruno, ana)
    pid = await new(ana, *songs)
    await ana("PUT", f"/playlists/{pid}/editors/{bruno.id}", 204)
    return pid


async def cannot_manage(person, pid, status=403):
    """Everything about the playlist that is not its songs."""
    await person("PATCH", f"/playlists/{pid}", status, json={"name": "Stolen"})
    await person("PATCH", f"/playlists/{pid}", status, json={"description": "Stolen"})
    await person("DELETE", f"/playlists/{pid}", status)
    await person("PUT", f"/playlists/{pid}/share", status, json={"public": True})
    await not_the_owner(person, pid, status)


async def not_the_owner(person, pid, status=403):
    for on in (True, False):
        await person("PUT", f"/playlists/{pid}/profile", status, json={"on": on})
        await person("PUT", f"/playlists/{pid}/open", status, json={"on": on})
    await person("PUT", f"/playlists/{pid}/editors/{person.id}", status)
    await person("DELETE", f"/playlists/{pid}/editors/somebody", status)


async def cannot_change_songs(person, pid, entry, status=403):
    await person("POST", f"/playlists/{pid}/tracks", status, json={"trackIds": ["track002"]})
    await person("PUT", f"/playlists/{pid}/tracks", status, json={"entryIds": [entry]})
    await person("DELETE", f"/playlists/{pid}/entries/{entry}", status)
    await person("DELETE", f"/playlists/{pid}/tracks/track001", status)


async def entries(person, pid):
    return [t["entryId"] for t in (await person("GET", f"/playlists/{pid}"))["tracks"]]


# ── Open to every account ────────────────────────────────────────────────────

async def test_closed_until_its_owner_opens_it(people, client):
    ana, bruno, carla = people
    await befriend(bruno, ana)
    pid = await new(ana)
    mine = await ana("GET", f"/playlists/{pid}")
    assert (mine["open"], mine["role"], mine["editable"], mine["manageable"]) == (False, "owner", True, True)
    assert "editors" not in mine
    entry = mine["tracks"][0]["entryId"]
    for stranger in (bruno, carla):         # being a friend is not enough
        await stranger("GET", f"/playlists/{pid}", 404)
        await stranger("GET", f"/playlists/{pid}/editors", 404)
        await stranger("PUT", f"/playlists/{pid}/follow", 404, json={"on": True})
        await cannot_manage(stranger, pid, 404)
        await cannot_change_songs(stranger, pid, entry, 404)
        assert await open_ids(stranger) == []
        assert pid not in access.reachable_playlist_ids({"id": stranger.id, "role": "user"})
    assert (await client.get("/playlists/open")).status_code == 401


async def test_an_open_one_is_seen_by_all_and_changed_by_nobody_else(people, client):
    ana, bruno, carla = people
    pid = await opened(ana)
    seen = await carla("GET", f"/playlists/{pid}")
    assert (seen["open"], seen["role"], seen["editable"], seen["manageable"], seen["followed"]) == (True, "viewer", False, False, False)
    assert seen["owner"] == {"id": ana.id, "name": "Ana"}
    assert not {"public", "shareUrl", "onProfile", "editors"} & set(seen) and "addedBy" not in seen["tracks"][0]
    await carla("GET", f"/playlists/{pid}/editors", 403)
    await cannot_manage(carla, pid)
    await cannot_change_songs(carla, pid, seen["tracks"][0]["entryId"])
    assert pid not in await library(carla)              # it is there to be found, not in everybody's library
    assert (await client.get(f"/playlists/{pid}")).status_code == 401


async def test_list_of_the_open_ones(people):
    ana, bruno, carla = people
    first, second = await opened(ana, name="First"), await opened(bruno, name="Second")
    await new(ana, name="Closed")
    page = await carla("GET", "/playlists/open?limit=1")
    assert ([p["id"] for p in page["items"]], page["total"]) == ([second], 2)
    assert page["items"][0]["openedAt"] and page["items"][0]["followed"] is False
    assert (await carla("GET", "/playlists/open?offset=1&limit=1"))["items"][0]["id"] == first
    await carla("PUT", f"/playlists/{first}/follow", 204, json={"on": True})
    assert [p["followed"] for p in (await carla("GET", "/playlists/open"))["items"]] == [False, True]
    assert [(p["id"], p["role"]) for p in (await ana("GET", "/playlists/open"))["items"]] == [(second, "viewer"), (first, "owner")]
    before = (await carla("GET", "/playlists/open"))["items"][1]["openedAt"]
    await ana("PUT", f"/playlists/{first}/open", json={"on": True})     # again: it does not jump to the top
    assert (await carla("GET", "/playlists/open"))["items"][1]["openedAt"] == before
    await ana("DELETE", f"/playlists/{first}", 204)
    assert await open_ids(carla) == [second] and first not in await library(carla)


async def test_following_ends_when_it_is_closed_unless_a_friend_has_it_on_the_profile(people):
    ana, bruno, carla = people
    await befriend(bruno, ana)
    pid = await opened(ana)
    await ana("PUT", f"/playlists/{pid}/follow", 404, json={"on": True})     # their own
    assert "followed" not in await ana("GET", f"/playlists/{pid}")
    await ana("PATCH", "/me/social", json={"showProfile": True})
    await ana("PUT", f"/playlists/{pid}/profile", json={"on": True})
    for person in (bruno, carla):
        await person("PUT", f"/playlists/{pid}/follow", 204, json={"on": True})
        assert (await library(person)).count(pid) == 1
    await ana("PUT", f"/playlists/{pid}/open", json={"on": False})
    assert pid not in await library(carla) and pid in await library(bruno)
    await carla("GET", f"/playlists/{pid}", 404)
    await ana("PUT", f"/playlists/{pid}/open", json={"on": True})
    assert pid not in await library(carla)              # opening it again does not bring it back
    await ana("PUT", f"/playlists/{pid}/profile", json={"on": False})
    assert pid in await library(bruno)                  # off the profile, but still open
    await ana("DELETE", f"/friends/{bruno.id}", 204)
    assert pid in await library(bruno)
    await ana("PUT", f"/playlists/{pid}/open", json={"on": False})
    assert pid not in await library(bruno)


@pytest.mark.parametrize("who_blocks", ["owner", "other"])
async def test_nothing_open_between_blocked_people(people, who_blocks):
    ana, bruno, carla = people
    pid = await opened(ana)
    await bruno("PUT", f"/playlists/{pid}/follow", 204, json={"on": True})
    a, b = (ana, bruno) if who_blocks == "owner" else (bruno, ana)
    await a("PUT", f"/friends/{b.id}/block", 204)
    await bruno("GET", f"/playlists/{pid}", 404)
    await bruno("PUT", f"/playlists/{pid}/follow", 404, json={"on": True})
    assert await open_ids(bruno) == [] and pid not in await library(bruno)
    account = {"id": bruno.id, "role": "user"}
    assert pid not in access.reachable_playlist_ids(account)
    assert pid not in [row["id"] for row, _ in pl.searchable_rows(account)]
    await carla("GET", f"/playlists/{pid}")
    await a("DELETE", f"/friends/{b.id}/block", 204)
    assert await open_ids(bruno) == [pid] and pid not in await library(bruno)


async def test_not_while_its_owner_cannot_sign_in(people):
    ana, bruno, carla = people
    pid, shared = await opened(ana), await with_editor(ana, bruno)
    for disabled, status in ((1, 404), (0, 200)):
        with connect() as conn:
            conn.execute("UPDATE v1_accounts SET disabled=? WHERE id=?", (disabled, ana.id))
        await carla("GET", f"/playlists/{pid}", status)
        await bruno("GET", f"/playlists/{shared}", status)
        assert (pid in await open_ids(carla)) is not bool(disabled)
        assert (shared in await library(bruno)) is not bool(disabled)


async def test_an_administrator_manages_but_does_not_show(people, admin):
    ana, bruno, _ = people
    pid = await with_editor(ana, bruno)
    seen = await admin("GET", f"/playlists/{pid}")
    assert (seen["role"], seen["editable"], seen["manageable"], "open" in seen) == ("viewer", True, True, False)
    assert "addedBy" not in seen["tracks"][0]
    await admin("GET", f"/playlists/{pid}/editors", 403)
    await not_the_owner(admin, pid)
    assert pid not in await library(admin) and pid not in access.reachable_playlist_ids({"id": admin.id, "role": "admin"})
    assert (await admin("PATCH", f"/playlists/{pid}", json={"name": "Renamed"}))["name"] == "Renamed"
    await admin("DELETE", f"/playlists/{pid}", 204)


async def test_limited_accounts_cannot_open_nor_invite(people):
    ana, bruno, _ = people
    await befriend(bruno, ana)
    pid = await new(ana)
    with connect() as conn:
        conn.execute("UPDATE v1_accounts SET trusted=0 WHERE id=?", (ana.id,))
    try:
        await ana("PUT", f"/playlists/{pid}/open", 403, json={"on": True})
        await ana("PUT", f"/playlists/{pid}/editors/{bruno.id}", 403)
    finally:
        with connect() as conn:
            conn.execute("UPDATE v1_accounts SET trusted=1 WHERE id=?", (ana.id,))


async def test_smart_playlists_stay_out(people):
    ana, bruno, _ = people
    await befriend(bruno, ana)
    pid = (await ana("POST", "/playlists", 201, json={"name": "Smart", "rules": _rules(("title", "contains", "track"))}))["id"]
    for method, path, body in (("PUT", "open", {"on": True}), ("GET", "editors", None), ("PUT", f"editors/{bruno.id}", None)):
        error = await ana(method, f"/playlists/{pid}/{path}", 409, json=body)
        assert error["code"] == "smart_playlist"
        await bruno(method, f"/playlists/{pid}/{path}", 404, json=body)


async def test_what_a_search_can_find(people):
    ana, bruno, carla = people
    await befriend(bruno, ana)
    await ana("PATCH", "/me/social", json={"showProfile": True})
    public, closed, shown = await opened(ana), await new(ana), await new(ana)
    await ana("PUT", f"/playlists/{shown}/profile", json={"on": True})

    def found(person):
        return [row["id"] for row, _ in pl.searchable_rows({"id": person.id, "role": "user"})]
    assert public in found(carla) and not {closed, shown} & set(found(carla))
    assert shown not in found(bruno)
    await bruno("PUT", f"/playlists/{shown}/follow", 204, json={"on": True})
    await bruno("PUT", f"/playlists/{public}/follow", 204, json={"on": True})
    await ana("PUT", f"/playlists/{public}/editors/{bruno.id}", 204)
    assert found(bruno).count(public) == 1 and found(bruno).count(shown) == 1 and closed not in found(bruno)
    assert found(ana).count(public) == 1


async def test_what_can_be_reached(people):
    ana, bruno, carla = people
    shared = await with_editor(ana, bruno)
    public, closed, shown = await opened(ana), await new(ana), await new(ana)
    await ana("PUT", f"/playlists/{shown}/profile", json={"on": True})

    def reach(person):
        return access.reachable_playlist_ids({"id": person.id, "role": "user"}) & {shared, public, closed, shown}
    assert reach(ana) == {shared, public, closed, shown}
    assert reach(bruno) == {shared, public}             # she does not show her profile
    await ana("PATCH", "/me/social", json={"showProfile": True})
    assert reach(bruno) == {shared, public, shown} and reach(carla) == {public}


# ── Several people filling one ───────────────────────────────────────────────

async def test_an_editor_changes_the_songs_and_nothing_else(people):
    ana, bruno, _ = people
    pid = await with_editor(ana, bruno)
    seen = await bruno("GET", f"/playlists/{pid}")
    assert (seen["role"], seen["editable"], seen["manageable"], seen["editors"]) == ("editor", True, False, 1)
    assert not {"open", "public", "shareUrl", "onProfile"} & set(seen)
    added = await bruno("POST", f"/playlists/{pid}/tracks", json={"trackIds": ["track002"]})
    assert added["added"] == ["track002"] and added["playlist"]["role"] == "editor"
    ids = await entries(bruno, pid)
    await bruno("PUT", f"/playlists/{pid}/tracks", json={"entryIds": ids[::-1]})
    await bruno("DELETE", f"/playlists/{pid}/entries/{ids[0]}", 204)        # the owner's song
    await bruno("DELETE", f"/playlists/{pid}/tracks/track002", 204)
    assert await entries(ana, pid) == []
    await ana("PUT", f"/playlists/{pid}/share", json={"public": True})
    assert not {"public", "shareUrl"} & set(await bruno("GET", f"/playlists/{pid}"))
    await cannot_manage(bruno, pid)
    assert (await ana("GET", f"/playlists/{pid}"))["name"] == "Mine"


async def test_only_friends_can_be_editors(people):
    ana, bruno, carla = people
    await ana("POST", "/friends/requests", 202, json={"username": "opl_bruno"})
    pid = await opened(ana)
    for who in (bruno.id, carla.id, ana.id, "nobody"):      # a request is not a friendship
        assert (await ana("PUT", f"/playlists/{pid}/editors/{who}", 404))["code"] == "not_found"
    assert (await ana("GET", f"/playlists/{pid}/editors"))["editors"] == []


async def test_who_fills_it_is_only_for_them(people):
    ana, bruno, carla = people
    pid = await with_editor(ana, bruno)
    await befriend(carla, ana)
    await ana("PUT", f"/playlists/{pid}/editors/{carla.id}", 204)
    await ana("PUT", f"/playlists/{pid}/editors/{carla.id}", 204)       # twice is once
    seen = await bruno("GET", f"/playlists/{pid}/editors")
    assert seen["owner"] == {"id": ana.id, "name": "Ana", "avatar": []}
    assert [(e["id"], e["name"]) for e in seen["editors"]] == [(bruno.id, "Bruno"), (carla.id, "")]
    assert all(e["addedAt"] for e in seen["editors"]) and "example.com" not in json.dumps(seen)
    await bruno("DELETE", f"/playlists/{pid}/editors/{carla.id}", 403)
    await carla("DELETE", f"/playlists/{pid}/editors/{carla.id}", 204)      # leaving
    await carla("GET", f"/playlists/{pid}/editors", 404)
    await ana("PUT", f"/playlists/{pid}/open", json={"on": True})
    await carla("GET", f"/playlists/{pid}/editors", 403)
    assert "addedBy" not in (await carla("GET", f"/playlists/{pid}"))["tracks"][0]


@pytest.mark.parametrize("how", ["removed", "left", "unfriended", "blocked", "blocks"])
async def test_a_former_editor_has_nothing_left(people, how):
    ana, bruno, _ = people
    pid = await with_editor(ana, bruno)
    await bruno("POST", f"/playlists/{pid}/tracks", json={"trackIds": ["track002"]})
    entry = (await entries(ana, pid))[0]
    if how == "removed":
        await ana("DELETE", f"/playlists/{pid}/editors/{bruno.id}", 204)
    elif how == "left":
        await bruno("DELETE", f"/playlists/{pid}/editors/{bruno.id}", 204)
    elif how == "unfriended":
        await bruno("DELETE", f"/friends/{ana.id}", 204)
    elif how == "blocked":
        await ana("PUT", f"/friends/{bruno.id}/block", 204)
    else:
        await bruno("PUT", f"/friends/{ana.id}/block", 204)
    await bruno("GET", f"/playlists/{pid}", 404)
    await cannot_manage(bruno, pid, 404)
    await cannot_change_songs(bruno, pid, entry, 404)
    assert pid not in await library(bruno)
    mine = await ana("GET", f"/playlists/{pid}")
    assert "editors" not in mine and mine["trackCount"] == 2 and "addedBy" not in mine["tracks"][1]      # the songs stay


async def test_ending_a_friendship_works_both_ways_and_leaves_the_rest(people):
    ana, bruno, carla = people
    hers = await with_editor(ana, bruno)
    his = await new(bruno)
    await bruno("PUT", f"/playlists/{his}/editors/{ana.id}", 204)
    await befriend(carla, ana)
    await ana("PUT", f"/playlists/{hers}/editors/{carla.id}", 204)
    await ana("DELETE", f"/friends/{bruno.id}", 204)
    await ana("GET", f"/playlists/{his}", 404)
    await bruno("GET", f"/playlists/{hers}", 404)
    assert (await carla("GET", f"/playlists/{hers}"))["role"] == "editor"


async def test_who_added_each_song(people, admin):
    ana, bruno, carla = people
    pid = await with_editor(ana, bruno, "track001")
    await befriend(carla, ana)
    await ana("PUT", f"/playlists/{pid}/editors/{carla.id}", 204)
    for person in (bruno, carla, admin):
        await person("POST", f"/playlists/{pid}/tracks", json={"trackIds": ["track002"], "allowDuplicates": True})

    async def added_by(person):
        return [t.get("addedBy", {}).get("id") for t in (await person("GET", f"/playlists/{pid}"))["tracks"]]
    assert await added_by(ana) == await added_by(bruno) == [ana.id, bruno.id, carla.id, None]
    assert await added_by(admin) == [None] * 4
    ids = await entries(ana, pid)
    await ana("PUT", f"/playlists/{pid}/tracks", json={"entryIds": ids[::-1]})
    assert await added_by(ana) == [None, carla.id, bruno.id, ana.id]
    await ana("DELETE", f"/playlists/{pid}/editors/{carla.id}", 204)
    assert await added_by(ana) == [None, None, bruno.id, ana.id]            # who left is not named, nor is it the owner's
    await ana("DELETE", f"/playlists/{pid}/entries/{ids[1]}", 204)
    assert set(access.added_by(ids)) == set(ids[2:])
    await ana("DELETE", f"/playlists/{pid}/tracks/track002", 204)
    assert access.added_by(ids) == {}


async def test_no_more_than_the_limit(people, monkeypatch):
    ana, bruno, carla = people
    monkeypatch.setattr(access, "MAX_EDITORS", 1)
    pid = await with_editor(ana, bruno)
    await befriend(carla, ana)
    assert (await ana("PUT", f"/playlists/{pid}/editors/{carla.id}", 409))["code"] == "limit_reached"
    await ana("PUT", f"/playlists/{pid}/editors/{bruno.id}", 204)
    await ana("DELETE", f"/playlists/{pid}/editors/{bruno.id}", 204)
    await ana("PUT", f"/playlists/{pid}/editors/{carla.id}", 204)


async def test_library_order_and_no_repeats(people):
    ana, bruno, _ = people
    pid = await with_editor(ana, bruno)
    followed = await opened(ana)
    await ana("PUT", f"/playlists/{pid}/open", json={"on": True})
    for i in (pid, followed):
        await bruno("PUT", f"/playlists/{i}/follow", 204, json={"on": True})
    legacy = nova_db.create_playlist("For everybody")["id"]
    own = await new(bruno)
    ids = await library(bruno)
    assert [i for i in ids if i in (own, pid, followed, legacy)] == [own, pid, followed, legacy]
    assert [row["id"] for row, _ in pl.visible_rows({"id": bruno.id, "role": "user"})].count(pid) == 1


async def test_lists_ask_the_same_however_long_they_are(people, monkeypatch):
    ana, bruno, _ = people
    account = {"id": bruno.id, "role": "user"}

    def asked():
        times = []
        with monkeypatch.context() as m:
            for module in (pl, access, social):
                m.setattr(module, "connect", lambda: times.append(1) or connect())
            pl.list_wire(account), pl.open_wire(account, 0, 200), pl.searchable_rows(account)
        return len(times)
    for round_ in range(2):
        pid = await with_editor(ana, bruno) if not round_ else await new(ana)
        await ana("PUT", f"/playlists/{pid}/editors/{bruno.id}", 204)
        await bruno("PUT", f"/playlists/{await opened(ana)}/follow", 204, json={"on": True})
        if not round_:
            few = asked()
    assert asked() == few


# ── Clean-up ─────────────────────────────────────────────────────────────────

def rows(table):
    with connect() as conn:
        return [tuple(r) for r in conn.execute(f"SELECT * FROM {table}")]


def follows():
    return {row[1] for row in rows("v1_playlist_follows")}


async def test_deleting_the_playlist_leaves_nothing(people):
    ana, bruno, carla = people
    pid = await with_editor(ana, bruno)
    await ana("PUT", f"/playlists/{pid}/open", json={"on": True})
    await carla("PUT", f"/playlists/{pid}/follow", 204, json={"on": True})
    await bruno("POST", f"/playlists/{pid}/tracks", json={"trackIds": ["track002"]})
    await ana("DELETE", f"/playlists/{pid}", 204)
    assert [rows(t) for t in TABLES] == [[], [], []] and pid not in follows()


async def test_deleting_an_account(people, client, admin):
    ana, _, carla = people
    dora = await sign_up(client, "opl_dora", "Dora")
    hers = await with_editor(ana, dora)
    await befriend(carla, ana)
    await ana("PUT", f"/playlists/{hers}/editors/{carla.id}", 204)
    await dora("POST", f"/playlists/{hers}/tracks", json={"trackIds": ["track002"]})
    doras = await opened(dora)
    await dora("PUT", f"/playlists/{doras}/editors/{ana.id}", 204)
    await carla("PUT", f"/playlists/{doras}/follow", 204, json={"on": True})
    await admin("DELETE", f"/admin/users/{dora.id}", 204)
    assert rows("v1_open_playlists") == [] and doras not in follows()
    assert [(r[0], r[1]) for r in rows("v1_playlist_editors")] == [(hers, carla.id)]
    assert all(dora.id not in row for row in rows("v1_playlist_entry_by"))
    assert [t.get("addedBy", {}).get("id") for t in (await ana("GET", f"/playlists/{hers}"))["tracks"]] == [ana.id, None]
    await carla("GET", f"/playlists/{doras}", 404)
    await ana("GET", f"/playlists/{doras}", 404)


# ── The apps that speak Subsonic ─────────────────────────────────────────────

async def test_subsonic_editor(people, rest):  # noqa: F811
    ana, bruno, carla = people
    pid = await with_editor(ana, bruno, "track001")
    keys = {}
    for person in (ana, bruno, carla):
        keys[person.id] = (await person("POST", "/me/app-passwords", 201, json={"name": "phone"}))["password"]

    async def call(person, endpoint, **params):
        r = await rest.get(f"/rest/{endpoint}", params={"apiKey": keys[person.id], "v": "1.16.1", "c": "t", "f": "json", **params})
        return r.json()["subsonic-response"]

    async def refused(person, code, endpoint, **params):
        assert (await call(person, endpoint, **params))["error"]["code"] == code, (endpoint, params)
    listed = {p["id"]: p for p in (await call(bruno, "getPlaylists"))["playlists"]["playlist"]}
    assert listed[pid]["readonly"] is False and listed[pid]["public"] is False
    # Apps send the name they have along with the songs.
    assert (await call(bruno, "updatePlaylist", playlistId=pid, name="Mine", comment="", songIdToAdd="track002"))["status"] == "ok"
    got = (await call(bruno, "createPlaylist", playlistId=pid, name="Mine", songId=["track002", "track001"]))["playlist"]
    assert [s["id"] for s in got["entry"]] == ["track002", "track001"]
    assert [t["addedBy"]["id"] for t in (await ana("GET", f"/playlists/{pid}"))["tracks"]] == [bruno.id, ana.id]
    assert len(rows("v1_playlist_entry_by")) == 1
    await refused(bruno, 50, "updatePlaylist", playlistId=pid, name="Stolen", songIdToAdd="track001")
    await refused(bruno, 50, "updatePlaylist", playlistId=pid, comment="Stolen")
    await refused(bruno, 50, "createPlaylist", playlistId=pid, name="Stolen", songId="track001")
    await refused(bruno, 50, "deletePlaylist", id=pid)
    await refused(carla, 70, "getPlaylist", id=pid)
    await refused(carla, 70, "updatePlaylist", playlistId=pid, songIdToAdd="track001")
    await ana("PUT", f"/playlists/{pid}/open", json={"on": True})
    assert (await call(carla, "getPlaylist", id=pid))["playlist"]["readonly"] is True
    await refused(carla, 50, "updatePlaylist", playlistId=pid, songIdToAdd="track001")
    after = await ana("GET", f"/playlists/{pid}")
    assert (after["name"], after["trackCount"]) == ("Mine", 2)
