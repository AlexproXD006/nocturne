"""
Multi-source lyrics search, cleaning, the user lyrics editor (save / history / revert /
permissions) and the automatic Genius / LyricsMania fallback. No network: every
external site is a saved fixture served through an httpx.MockTransport.
"""
from __future__ import annotations

import asyncio
import json

import httpx
import pytest

from nocturne_api import lyrics_auto as la
from nocturne_api import lyrics_search as ls
from .test_lyrics_auto import _add_track, _auto_row  # noqa: F401


def H(token):
    return {"Authorization": f"Bearer {token}"}


# ------------------------------------------------------------------ fixtures

def _lrclib_item(title, artist, synced=None, plain=None, instrumental=False):
    return {"id": 1, "trackName": title, "artistName": artist, "duration": 200, "instrumental": instrumental,
            "plainLyrics": plain, "syncedLyrics": synced}


LRCLIB_YELLOW = [
    _lrclib_item("Yellow (Remix)", "Coldplay", plain="remix line", synced="[00:01.00] remix line"),
    _lrclib_item("Yellow", "Coldplay", plain="Look at the stars\nLook how they shine for you",
                 synced="[00:01.50][00:30.00] Look at the stars\n[00:05.00] Look how they shine ( for you )\n[ar:x]\n[00:09.00] [Chorus] oh"),
    _lrclib_item("Totally Different", "Somebody Else", plain="nope"),
]

GENIUS_SEARCH = {"response": {"sections": [
    {"type": "top_hit", "hits": []},
    {"type": "song", "hits": [
        # the translation is listed BEFORE the original
        {"type": "song", "result": {"url": "https://genius.com/Genius-traducciones-al-espanol-rosalia-despecha-traduccion-al-espanol-lyrics",
                                    "title": "Rosalía - Despechá (Traducción al Español)",
                                    "artist_names": "Genius Traducciones al Español",
                                    "primary_artist": {"name": "Genius Traducciones al Español"}}},
        {"type": "song", "result": {"url": "https://genius.com/Rosalia-despecha-lyrics", "title": "Despechá",
                                    "artist_names": "ROSALÍA", "primary_artist": {"name": "ROSALÍA"}}},
        {"type": "song", "result": {"url": "https://genius.com/Other-thing-annotated", "title": "Despechá",
                                    "artist_names": "ROSALÍA", "primary_artist": {"name": "ROSALÍA"}}},
    ]}]}}

GENIUS_PAGE = """<html><body>
<div class="LyricsHeader__Container"><h2>Despechá Lyrics</h2></div>
<div data-lyrics-container="true" class="Lyrics__Container">
<div data-exclude-from-selection="true">3 Contributors<br>Translations</div>
[Intro]<br/>Ay, ay, ay<br/>(Mamiii)<br><br>[Verso 1: ROSALÍA]<br/>Diamante, de ti<br>Diamante, de ti<br>
<a href="/x"><span>Soy una chica <i>mala</i> ,</span></a><br>[Coro x2]<br>Despechá , despechá<br>
</div>
<div class="ad">ADVERT</div>
<div data-lyrics-container="true" class="Lyrics__Container">
[Outro]<br>Se acabó<br>Fin<br>12Embed</div>
</body></html>"""

LM_SEARCH = """<html><body><a href="/other.html">x</a>
<a href="/bad_bunny_lyrics_1.html">Monaco - Bad Bunny</a>
<a href="/titi_me_pregunto_lyrics_bad_bunny.html">Tití Me Preguntó - Bad Bunny</a>
<a href="/titi_me_pregunto_lyrics_bad_bunny.html">dup</a></body></html>"""
LM_PAGE = """<html><body><h1>Tití Me Preguntó Lyrics</h1><div class="lyrics-body">
<script>var x=1;</script><div id="video-musicbox">AD</div>¿Tití me preguntó<br>si tengo muchas novias?<br>
Tití me preguntó<br>Tití me preguntó<br>yo no sé<br>No sé <br>otra<br></div></body></html>"""


class Net:
    """Fake internet: lrclib.net, genius.com and www.lyricsmania.com."""

    def __init__(self):
        self.lrclib = LRCLIB_YELLOW
        self.genius_search = GENIUS_SEARCH
        self.genius_page = GENIUS_PAGE
        self.lm_search = LM_SEARCH
        self.lm_page = LM_PAGE
        self.fail: set[str] = set()
        self.slow: set[str] = set()
        self.calls: list[str] = []
        self.lrclib_503 = 0

    async def handler(self, req: httpx.Request) -> httpx.Response:
        host = req.url.host
        self.calls.append(f"{host}{req.url.path}?{req.url.query.decode()}")
        key = {"lrclib.net": "lrclib", "genius.com": "genius", "www.lyricsmania.com": "lyricsmania"}[host]
        assert req.headers["user-agent"].startswith("Nocturne/")
        if key in self.slow:
            await asyncio.sleep(5)
        if key in self.fail:
            return httpx.Response(500, text="boom")
        if host == "lrclib.net":
            if self.lrclib_503:
                self.lrclib_503 -= 1
                return httpx.Response(503)
            return httpx.Response(200, json=self.lrclib)
        if host == "genius.com":
            if req.url.path == "/api/search/multi":
                return httpx.Response(200, json=self.genius_search)
            return httpx.Response(200, text=self.genius_page)
        if req.url.path == "/search.php":
            return httpx.Response(200, text=self.lm_search)
        return httpx.Response(200, text=self.lm_page)


@pytest.fixture
def net(monkeypatch):
    n = Net()
    monkeypatch.setattr(ls, "_TRANSPORT", httpx.MockTransport(n.handler))
    monkeypatch.setattr(ls, "MIN_INTERVAL_S", 0)
    return n


# ------------------------------------------------------------------ query cleaning / coverage

@pytest.mark.parametrize("raw,expected", [
    ("Rosalía - Despechá (Official Video)", "Rosalía - Despechá"),
    ("Coldplay - Yellow [Official Music Video] @vevo", "Coldplay - Yellow vevo"),
    ("Bad Bunny - Tití Me Preguntó (Video Oficial)", "Bad Bunny - Tití Me Preguntó"),
    ("Song (Remix) (Official Audio)", "Song (Remix)"),
    ("Song (feat. Other) - Lyric Video", "Song (feat. Other)"),
    ("Artist ft. Other - Song", "Artist Other - Song"),
    ("RosalíaOfficial - Song", "Rosalía - Song"),
    ("Song (Letra) (2009 Remaster)", "Song"),
    ("Song (Live Version)", "Song (Live Version)"),
    ("(Official Video)", "(Official Video)"),          # nothing remains -> original
])
def test_clean_query(raw, expected):
    assert ls.clean_query(raw) == expected


def test_coverage_tokens():
    assert ls.tokens("Rosalía – DESPECHÁ (Official Video)") == ["rosalia", "despecha"]
    assert ls.tokens("Привет, мир! Lyrics") == ["привет", "мир"]
    cov, extra = ls.coverage("Coldplay Yellow", "Coldplay Yellow")
    assert (cov, extra) == (1.0, 0)
    assert ls.coverage("coldplay yellow", "Coldplay Yellow (Remix)") == (1.0, 1)
    assert ls.coverage("a b c d", "a b")[0] == 0.5
    assert ls.coverage("", "a")[0] == 0.0


# ------------------------------------------------------------------ lyrics cleaning

def test_clean_keeps_parentheses_removes_brackets_and_junk():
    raw = "12 Contributors\nTranslations\nEspañol\nDespechá Lyrics\n[Intro]\nAy, ay , ay\n(Mamiii) \n\n42\n[Verso 1:\nROSALÍA]\n¿ Quién es ?\nYou might also like\nRead more\n7Embed"
    out = ls.clean_lyrics(raw, "Despechá")
    assert out == ["Ay, ay, ay", "(Mamiii)", "", "¿Quién es?"]


def test_clean_consecutive_duplicates_preserved():
    assert ls.clean_lyrics("la\nla\nla\nfin") == ["la", "la", "la", "fin"]


def test_repetition_expansion():
    assert ls.clean_lyrics("hola (x2)\nadios (bis)") == ["hola", "hola", "adios", "adios"]
    assert ls.clean_lyrics("uno\n(x3)\ndos") == ["uno", "uno", "uno", "dos"]
    out = ls.clean_lyrics("[Verso]\na\nb\n\n[Coro x2]\nc\nd\n\n[Verso 2]\ne\n\n[Coro]\n")
    assert out == ["a", "b", "", "c", "d", "", "c", "d", "", "e", "", "c", "d"]


def test_unicode_spaces_normalised():
    assert ls.clean_lyrics("hoy\u2005ey,\u2005pero\u00a0no") == ["hoy ey, pero no"]


def test_bracket_split_across_lines_joined():
    assert ls.clean_lyrics("[Verso 1:\nArtista]\nhello") == ["hello"]


def test_lrc_multiple_timestamps_and_timed_cleaning():
    items = ls.parse_lrc("[ar:x]\n[00:10.50][01:00.25] Hola\n[00:05.00] [Coro] (bis) oye ( eco )\n[00:02.00]")
    assert items == [(2.0, ""), (5.0, "[Coro] (bis) oye ( eco )"), (10.5, "Hola"), (60.25, "Hola")]
    timed = ls.clean_timed(items)
    # no repetition expansion, marks removed, parentheses kept, empty edge dropped
    assert timed == [{"text": "(bis) oye ( eco )", "start": 5.0}, {"text": "Hola", "start": 10.5},
                     {"text": "Hola", "start": 60.25}]


# ------------------------------------------------------------------ sources

async def test_lrclib_prefers_original_over_remix_and_parses(net):
    hits = await ls.search_lrclib("Coldplay Yellow (Official Video)")
    assert len(hits) == 1
    h = hits[0]
    assert (h.source, h.title, h.artist) == ("lrclib", "Yellow", "Coldplay")
    assert h.lines[0] == {"text": "Look at the stars", "start": 1.5}
    assert [l["start"] for l in h.lines] == [1.5, 5.0, 9.0, 30.0]
    assert h.lines[1]["text"] == "Look how they shine ( for you )"   # parentheses kept


async def test_lrclib_retries_once_on_503_then_gives_up(net):
    net.lrclib_503 = 1
    assert (await ls.search_lrclib("Coldplay Yellow"))[0].title == "Yellow"
    net.lrclib_503 = 2
    assert await ls.search_lrclib("Coldplay Yellow") == []


async def test_low_coverage_candidate_discarded(net):
    assert await ls.search_lrclib("Coldplay Yellow Submarine Beatles Abbey") == []   # 2/5 = 0.4
    net.lrclib = [_lrclib_item("Yellow", "Coldplay", plain="x")]
    assert len(await ls.search_lrclib("Coldplay Yellow Submarine")) == 1        # 2/3 >= .5
    # Genius needs 0.6: 2 of 4 tokens (0.5) is not enough
    assert await ls.search_genius("Rosalia Despecha extra words") == []


async def test_genius_translation_listed_first_original_wins_and_containers_joined(net):
    hits = await ls.search_genius("Rosalía - Despechá")
    assert len(hits) == 1 and hits[0].title == "Despechá" and hits[0].artist == "ROSALÍA"
    text = [l["text"] for l in hits[0].lines]
    assert text == ["Ay, ay, ay", "(Mamiii)", "", "Diamante, de ti", "Diamante, de ti", "Soy una chica mala,", "",
                    "Despechá, despechá", "", "Despechá, despechá", "", "Se acabó", "Fin"]
    assert all(l["start"] is None for l in hits[0].lines)
    assert not any("genius.com/Genius-traducciones" in c for c in net.calls)


async def test_genius_multiple_artists_retry_with_first_artist(net):
    seen = []
    orig = net.handler

    async def handler(req):
        if req.url.path == "/api/search/multi":
            seen.append(req.url.params["q"])
            if "," in req.url.params["q"]:
                return httpx.Response(200, json={"response": {"sections": []}})
        return await orig(req)

    import nocturne_api.lyrics_search as m
    m._TRANSPORT = httpx.MockTransport(handler)
    hits = await ls.search_genius("ROSALÍA, Other - Despechá")
    assert seen == ["ROSALÍA, Other - Despechá", "ROSALÍA - Despechá"] and len(hits) == 1


async def test_lyricsmania(net):
    hits = await ls.search_lyricsmania("Bad Bunny - Tití Me Preguntó")
    assert len(hits) == 1
    h = hits[0]
    assert (h.title, h.artist) == ("Tití Me Preguntó", "Bad Bunny")
    assert [l["text"] for l in h.lines][:5] == ["¿Tití me preguntó", "si tengo muchas novias?", "Tití me preguntó",
                                               "Tití me preguntó", "yo no sé"]
    assert "AD" not in " ".join(l["text"] for l in h.lines)


async def test_search_all_one_source_fails_or_times_out(net, monkeypatch):
    monkeypatch.setattr(ls, "SOURCE_TIMEOUT_S", 0.3)
    net.fail.add("lrclib")
    net.slow.add("genius")
    res = await ls.search_all("Bad Bunny - Tití Me Preguntó")
    assert [r["source"] for r in res] == ["lyricsmania"]
    net.fail.clear(); net.slow.clear()
    net.lrclib = [_lrclib_item("Tití Me Preguntó", "Bad Bunny", plain="a\nb")]
    net.genius_search = {"response": {"sections": [{"type": "song", "hits": [{"type": "song", "result": {
        "url": "https://genius.com/Bad-bunny-titi-me-pregunto-lyrics", "title": "Tití Me Preguntó",
        "artist_names": "Bad Bunny", "primary_artist": {"name": "Bad Bunny"}}}]}]}}
    res = await ls.search_all("Bad Bunny - Tití Me Preguntó")
    assert [r["source"] for r in res] == ["lrclib", "genius", "lyricsmania"]   # fixed order
    assert set(res[0]) == {"source", "title", "artist", "lines"}


async def test_search_all_nothing(net):
    net.lrclib = []
    net.genius_search = {"response": {"sections": []}}
    net.lm_search = "<html></html>"
    assert await ls.search_all("qzxv wlkj pfftt") == []


# ------------------------------------------------------------------ endpoints: search

async def test_search_endpoint(client, user_token, net):
    r = await client.post("/lyrics/search", json={"query": "Coldplay Yellow"})
    assert r.status_code == 401
    for q in ("", "   "):
        assert (await client.post("/lyrics/search", json={"query": q}, headers=H(user_token))).status_code == 400
    r = await client.post("/lyrics/search", json={"query": "Coldplay Yellow"}, headers=H(user_token))
    assert r.status_code == 200
    assert r.json()["results"][0]["source"] == "lrclib"
    net.lrclib = []
    r = await client.post("/lyrics/search", json={"query": "Coldplay Yellow"}, headers=H(user_token))
    assert r.json()["results"] == [] or all(x["source"] != "lrclib" for x in r.json()["results"])
    net.genius_search = {"response": {"sections": []}}
    net.lm_search = ""
    r = await client.post("/lyrics/search", json={"query": "zzz qqq"}, headers=H(user_token))
    assert (r.status_code, r.json()) == (200, {"results": []})


async def test_search_endpoint_rate_limited(client, user_token, net):
    net.lrclib = []
    net.genius_search = {"response": {"sections": []}}
    net.lm_search = ""
    codes = [(await client.post("/lyrics/search", json={"query": "abc"}, headers=H(user_token))).status_code
             for _ in range(22)]
    assert codes[:20] == [200] * 20 and codes[20:] == [429, 429]


async def test_track_search_builds_query(client, user_token, net):
    tid = _add_track(title="Yellow (Official Video)", artist="Coldplay")
    r = await client.get(f"/tracks/{tid}/lyrics/search", headers=H(user_token))
    assert r.status_code == 200 and r.json()["results"][0]["title"] == "Yellow"
    assert any("q=Coldplay+-+Yellow" in c or "q=Coldplay%20-%20Yellow" in c for c in net.calls if "lrclib" in c)
    assert (await client.get("/tracks/nope/lyrics/search", headers=H(user_token))).status_code == 404


# ------------------------------------------------------------------ endpoints: save / history / revert

async def test_user_save_validation_priority_and_permissions(client, user_token, admin_token, net):
    tid = _add_track()
    url = f"/tracks/{tid}/lyrics"
    assert (await client.put(url, json={"format": "plain", "content": "x"})).status_code == 401
    assert (await client.put(url, json={"format": "ttml", "content": "<tt/>"}, headers=H(user_token))).status_code == 400
    assert (await client.put(url, json={"format": "lrc", "content": "no stamps"}, headers=H(user_token))).status_code == 400
    assert (await client.put(url, json={"format": "plain", "content": "  "}, headers=H(user_token))).status_code == 400
    big = "x" * (200 * 1024 + 1)
    assert (await client.put(url, json={"format": "plain", "content": big}, headers=H(user_token))).status_code == 413
    assert (await client.put("/tracks/nope/lyrics", json={"format": "plain", "content": "a"}, headers=H(user_token))).status_code == 404

    r = await client.put(url, json={"format": "plain", "content": "uno\ndos", "source": "genius"}, headers=H(user_token))
    assert r.status_code == 200 and r.json()["source"] == "genius"
    g = (await client.get(url, headers=H(user_token))).json()
    assert g["plain"] == "uno\ndos" and g["source"] == "user" and g["origin"] == "genius"
    from nocturne_api.db import connect
    with connect() as c:
        row = c.execute("SELECT updated_by, updated_at, source FROM v1_lyrics WHERE track_id=?", (tid,)).fetchone()
    assert row["updated_by"] and row["updated_at"] and row["source"] == "genius"

    # unknown source label -> manual; second author: history gets the first version
    r = await client.put(url, json={"format": "lrc", "content": "[00:01.00] hola", "source": "evil"}, headers=H(admin_token))
    assert r.json()["source"] == "manual"
    # other user cannot delete the admin's lyrics, but can overwrite (shared editor)
    assert (await client.delete(url, headers=H(user_token))).status_code == 403
    assert (await client.delete("/tracks/zzz/lyrics", headers=H(user_token))).status_code == 404

    # history / revert are admin only
    hurl = f"/admin/tracks/{tid}/lyrics/history"
    assert (await client.get(hurl, headers=H(user_token))).status_code == 403
    h = (await client.get(hurl, headers=H(admin_token))).json()
    assert len(h["versions"]) == 1 and h["versions"][0]["format"] == "plain" and h["versions"][0]["source"] == "genius"
    assert h["versions"][0]["updatedByName"] == "testuser" and h["current"]["format"] == "lrc"
    vid = h["versions"][0]["id"]
    assert (await client.post(f"/admin/tracks/{tid}/lyrics/revert", json={"versionId": vid}, headers=H(user_token))).status_code == 403
    assert (await client.post(f"/admin/tracks/{tid}/lyrics/revert", json={"versionId": 999999}, headers=H(admin_token))).status_code == 404
    r = await client.post(f"/admin/tracks/{tid}/lyrics/revert", json={"versionId": vid}, headers=H(admin_token))
    assert r.status_code == 200
    g = (await client.get(url, headers=H(user_token))).json()
    assert g["plain"] == "uno\ndos" and g["synced"] is None
    # the replaced (lrc) version is now in the history too
    assert len((await client.get(hurl, headers=H(admin_token))).json()["versions"]) == 2


async def test_author_and_admin_can_delete(client, user_token, admin_token, net):
    tid = _add_track()
    url = f"/tracks/{tid}/lyrics"
    await client.put(url, json={"format": "plain", "content": "a"}, headers=H(user_token))
    assert (await client.delete(url, headers=H(user_token))).status_code == 204     # author
    assert (await client.delete(url, headers=H(user_token))).status_code == 404
    await client.put(url, json={"format": "plain", "content": "b"}, headers=H(user_token))
    assert (await client.delete(url, headers=H(admin_token))).status_code == 204    # admin
    h = (await client.get(f"/admin/tracks/{tid}/lyrics/history", headers=H(admin_token))).json()
    assert [v["preview"] for v in h["versions"]] == ["b", "a"] and h["current"] is None


async def test_history_keeps_last_ten_and_admin_endpoint_archives(client, user_token, admin_token, net, monkeypatch):
    from nocturne_api import routes_lyrics as rl
    monkeypatch.setattr(rl, "SAVE_PER_MIN", 1000)
    tid = _add_track()
    for i in range(13):
        r = await client.put(f"/tracks/{tid}/lyrics", json={"format": "plain", "content": f"v{i}"}, headers=H(user_token))
        assert r.status_code == 200
    h = (await client.get(f"/admin/tracks/{tid}/lyrics/history", headers=H(admin_token))).json()
    assert [v["preview"] for v in h["versions"]] == [f"v{i}" for i in range(11, 1, -1)]
    # the admin editor also archives
    assert (await client.put(f"/admin/tracks/{tid}/lyrics", json={"format": "plain", "content": "adm"}, headers=H(admin_token))).status_code == 204
    h = (await client.get(f"/admin/tracks/{tid}/lyrics/history", headers=H(admin_token))).json()
    assert h["versions"][0]["preview"] == "v12" and len(h["versions"]) == 10


async def test_save_rate_limited(client, user_token, net):
    tid = _add_track()
    codes = [(await client.put(f"/tracks/{tid}/lyrics", json={"format": "plain", "content": "a"}, headers=H(user_token))).status_code
             for _ in range(12)]
    assert codes[:10] == [200] * 10 and codes[10] == 429


# ------------------------------------------------------------------ automatic fallback

class _NoLrclib:
    """LRCLIB mock that has nothing (the lyrics_auto transport)."""

    def __init__(self):
        self.t = httpx.MockTransport(lambda req: httpx.Response(200, json=[]) if req.url.path == "/api/search"
                                     else httpx.Response(404, json={"code": 404}))


@pytest.fixture
def empty_lrclib(monkeypatch):
    monkeypatch.setattr(la, "_TRANSPORT", _NoLrclib().t)
    monkeypatch.setattr(la, "_client", None)
    monkeypatch.setattr(la, "MIN_INTERVAL_S", 0)
    la._LIMITER.min_interval = 0
    la._LIMITER.reset()
    yield
    la._LIMITER.min_interval = la.MIN_INTERVAL_S


async def test_auto_fallback_genius_stored_as_plain(client, user_token, net, empty_lrclib):
    tid = _add_track(title="Despechá", artist="ROSALÍA", duration=190)
    r = await client.get(f"/tracks/{tid}/lyrics", headers=H(user_token))
    body = r.json()
    assert body["synced"] is None and body["plain"].startswith("Ay, ay, ay")
    row = _auto_row(tid)
    assert row["status"] == "found" and row["source"] == "genius" and row["synced"] is None
    assert row["matched_title"] == "Despechá"


async def test_auto_fallback_lyricsmania_then_negative_cache(client, user_token, net, empty_lrclib):
    net.genius_search = {"response": {"sections": []}}
    tid = _add_track(title="Tití Me Preguntó", artist="Bad Bunny", duration=240)
    body = (await client.get(f"/tracks/{tid}/lyrics", headers=H(user_token))).json()
    assert body["plain"].startswith("¿Tití me preguntó")
    assert _auto_row(tid)["source"] == "lyricsmania"
    # nothing anywhere -> not_found cached as today
    net.lm_search = "<html></html>"
    tid2 = _add_track(title="Nada De Nada", artist="Nadie", duration=100)
    body = (await client.get(f"/tracks/{tid2}/lyrics", headers=H(user_token))).json()
    assert body["plain"] is None and _auto_row(tid2)["status"] == "not_found"


async def test_auto_fallback_rejects_wrong_title_and_too_long(client, user_token, net, empty_lrclib):
    net.lm_search = "<html></html>"
    tid = _add_track(title="Completely Other", artist="ROSALÍA", duration=190)   # genius hit is Despechá
    assert (await client.get(f"/tracks/{tid}/lyrics", headers=H(user_token))).json()["plain"] is None
    assert _auto_row(tid)["status"] == "not_found"


async def test_auto_fallback_network_failure_not_fatal(client, user_token, net, empty_lrclib):
    net.fail.update({"genius", "lyricsmania"})
    tid = _add_track(title="Despechá", artist="ROSALÍA", duration=190)
    r = await client.get(f"/tracks/{tid}/lyrics", headers=H(user_token))
    assert r.status_code == 200 and r.json()["plain"] is None
