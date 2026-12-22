"""
Multi-source lyrics search (LRCLIB, Genius, LyricsMania).

Used by POST /v1/lyrics/search, GET /v1/tracks/{id}/lyrics/search
(nocturne_api/routes_lyrics.py) and by the automatic lookup fallback
(`lyrics_auto.lookup`, when LRCLIB has nothing).

* `clean_query`      - strips video/noise decoration from a query
* `coverage`         - token coverage scoring (no edit distance on whole strings)
* `clean_lyrics`     - plain-text cleaning (repetition expansion, section marks, web junk)
* `clean_timed`      - the same, line by line, for timed lyrics
* `search_lrclib / search_genius / search_lyricsmania` - independent sources, same
  signature `async f(query, *, raise_errors=False) -> list[Hit]` (at most one hit)
* `search_all`       - the three sources in parallel (10 s timeout each)

Every request is made server-side. Politeness: <= 1 request / second per external
site, process-wide (shared by the user search and the automatic fallback).
"""
from __future__ import annotations

import asyncio
import contextvars
import email.utils
import logging
import os
import re
import threading
import time
import unicodedata
from dataclasses import dataclass
from html.parser import HTMLParser
from typing import Any, Callable, Optional
from urllib.parse import urljoin, urlparse

import httpx

logger = logging.getLogger(__name__)

APP_VERSION = "1.1.4"
USER_AGENT = f"Nocturne/{APP_VERSION} (+https://github.com/AlexproXD006/nocturne)"
SOURCE_TIMEOUT_S = 10.0
HTTP_TIMEOUT_S = 8.0
MIN_INTERVAL_S = 1.0              # per external site
MAX_PAGE_BYTES = 3 * 1024 * 1024
MAX_LINES = 600

MIN_COVERAGE = 0.5
MIN_COVERAGE_GENIUS = 0.6

SOURCES = ("lrclib", "genius", "lyricsmania")

# Optional httpx transport override (tests inject httpx.MockTransport here).
_TRANSPORT: Optional[httpx.AsyncBaseTransport] = None


# ─────────────────────────────────────────────────────────────────────────────
# Politeness: shared per-host limiter (thread- and event-loop independent)
# ─────────────────────────────────────────────────────────────────────────────

_rl_lock = threading.Lock()
_rl_next: dict[str, float] = {}


GENIUS_SLOW_INTERVAL_S = 3.0      # Genius pacing for the automatic fallback / batch runs
_slow_ctx: contextvars.ContextVar[bool] = contextvars.ContextVar("lyrics_slow", default=False)


async def _polite(host: str, interval: Optional[float] = None) -> None:
    if MIN_INTERVAL_S <= 0:
        return
    step = interval if interval is not None else MIN_INTERVAL_S
    with _rl_lock:
        now = time.monotonic()
        slot = max(now, _rl_next.get(host, 0.0))
        _rl_next[host] = slot + step
    if slot > now:
        await asyncio.sleep(slot - now)


# ─────────────────────────────────────────────────────────────────────────────
# Per-site cool-down (shared by every request in the process)
#
# A 429 (or a block) from a site starts a cool-down: Retry-After when the site sends
# it, else exponential backoff (60 s, 2 min, 4 min ... up to 1 h). While it lasts the
# site is skipped at once (RateLimited) instead of being hit again.
# ─────────────────────────────────────────────────────────────────────────────

COOLDOWN_BASE_S = 60.0
COOLDOWN_MAX_S = 3600.0
RETRY_AFTER_MAX_S = 6 * 3600.0
_BLOCK_STATUSES = {"genius.com": (429, 403), "lyricsmania.com": (429, 403)}

_cool_lock = threading.Lock()
_cool_until: dict[str, float] = {}      # site -> epoch seconds
_cool_fails: dict[str, int] = {}


class RateLimited(Exception):
    """The site is cooling down (429 / blocked). `until` = epoch seconds."""

    def __init__(self, site: str, until: float):
        super().__init__(f"{site} rate limited, cooling down {max(0, int(until - _now()))}s")
        self.site, self.until = site, until


def _now() -> float:  # patched in tests
    return time.time()


def site_of(host: str) -> str:
    h = host.lower().split(":")[0]
    for s in ("genius.com", "lyricsmania.com", "lrclib.net"):
        if h == s or h.endswith("." + s):
            return s
    return h


def cooldown_until(site: str) -> float:
    with _cool_lock:
        end = _cool_until.get(site, 0.0)
    return end if end > _now() else 0.0


def start_cooldown(site: str, retry_after: Optional[float] = None) -> float:
    """Start / extend the site's cool-down; returns its end (epoch seconds)."""
    with _cool_lock:
        n = _cool_fails.get(site, 0)
        _cool_fails[site] = n + 1
        backoff = min(COOLDOWN_BASE_S * (2 ** n), COOLDOWN_MAX_S)
        secs = min(max(backoff, retry_after or 0.0), RETRY_AFTER_MAX_S)
        end = max(_cool_until.get(site, 0.0), _now() + secs)
        _cool_until[site] = end
    logger.warning("lyrics_search: %s cooling down for %.0fs", site, end - _now())
    return end


def _clear_failures(site: str) -> None:
    with _cool_lock:
        _cool_fails.pop(site, None)


def reset_cooldowns() -> None:
    with _cool_lock:
        _cool_until.clear()
        _cool_fails.clear()


def parse_retry_after(value: Optional[str]) -> Optional[float]:
    v = (value or "").strip()
    if not v:
        return None
    if v.isdigit():
        return float(v)
    try:
        dt = email.utils.parsedate_to_datetime(v)
        return max(0.0, dt.timestamp() - _now())
    except (TypeError, ValueError):
        return None


async def _get(url: str, *, params: Optional[dict] = None, retry_503: bool = False,
               headers: Optional[dict] = None) -> httpx.Response:
    host = urlparse(url).netloc
    site = site_of(host)
    until = cooldown_until(site)
    if until:
        raise RateLimited(site, until)
    interval = None
    if _slow_ctx.get() and site == "genius.com" and MIN_INTERVAL_S > 0:
        interval = max(MIN_INTERVAL_S, GENIUS_SLOW_INTERVAL_S)
    hdrs = {"User-Agent": USER_AGENT, "Accept-Language": "en,es;q=0.8", **(headers or {})}
    async with httpx.AsyncClient(timeout=HTTP_TIMEOUT_S, follow_redirects=True, transport=_TRANSPORT,
                                 headers=hdrs) as c:
        r: Optional[httpx.Response] = None
        for attempt in (0, 1):
            await _polite(site, interval)
            r = await c.get(url, params=params)
            if r.status_code in _BLOCK_STATUSES.get(site, (429,)):
                raise RateLimited(site, start_cooldown(site, parse_retry_after(r.headers.get("Retry-After"))))
            if r.status_code == 503 and retry_503 and attempt == 0:
                await asyncio.sleep(0.2 if _TRANSPORT is not None else 1.5)
                continue
            break
        assert r is not None
        r.raise_for_status()
        if len(r.content) > MAX_PAGE_BYTES:
            raise ValueError("response too large")
        _clear_failures(site)
        return r


# ─────────────────────────────────────────────────────────────────────────────
# Query cleaning
# ─────────────────────────────────────────────────────────────────────────────

_NOISE_PAREN_WORDS = (
    r"official|oficial|video|v[ií]deo|audio|visuali[sz]er|lyrics?|letras?|remaster(?:ed)?|hd|hq|4k|"
    r"explicit|clean|music|musical|clip|mv|vevo|subtitulad[oa]|con letra|with lyrics|full|\d{4}"
)
_SEP = r"[\s,/&+|\-–—·:.]*"
_PAREN_NOISE_RE = re.compile(rf"^(?:{_SEP}\b(?:{_NOISE_PAREN_WORDS})\b)+{_SEP}$", re.I)
_PAREN_RE = re.compile(r"\(([^()]*)\)")
_BRACKET_RE = re.compile(r"\[[^\[\]]*\]")
_NOISE_PHRASES = (
    "official music video", "official lyric video", "official video", "official audio",
    "lyric video", "lyrics video", "video oficial", "audio oficial", "visualizer", "visualiser",
    "featuring", "feat.", "feat", "ft.", "ft",
)
_NOISE_PHRASE_RE = re.compile(
    r"(?<!\w)(?:" + "|".join(re.escape(p) for p in _NOISE_PHRASES) + r")(?!\w)", re.I)
_GLUED_OFFICIAL_RE = re.compile(r"(?<=[a-záéíóúüñ])(?:Official|Oficial)\b|(?<=[A-ZÁÉÍÓÚÜÑ])(?:OFFICIAL|OFICIAL)\b")


def clean_query(q: str) -> str:
    """Remove video/noise decoration from a search query; falls back to the original.
    Parentheses are removed only when their content is noise (remix / feat / version
    info is kept: it matters for matching)."""
    original = (q or "").strip()
    s = _BRACKET_RE.sub(" ", original).replace("@", " ")
    kept: list[str] = []

    def paren(m: re.Match) -> str:
        if _PAREN_NOISE_RE.match(m.group(1).strip() or "x"):
            return " "
        kept.append(m.group(0))
        return f"\u0001{len(kept) - 1}\u0001"

    s = _PAREN_RE.sub(paren, s)
    s = _GLUED_OFFICIAL_RE.sub("", s)
    s = _NOISE_PHRASE_RE.sub(" ", s)
    s = re.sub(r"\u0001(\d+)\u0001", lambda m: kept[int(m.group(1))], s)
    s = re.sub(r"\s+", " ", s).strip(" \t-–—|,;:·")
    return s or original


# ─────────────────────────────────────────────────────────────────────────────
# Token coverage
# ─────────────────────────────────────────────────────────────────────────────

NOISE_WORDS = frozenset({
    "official", "oficial", "video", "videos", "lyrics", "lyric", "letra", "letras", "audio",
    "ft", "feat", "featuring", "visualizer", "visualiser", "hd", "hq", "remastered", "remaster",
})


def fold(s: str) -> str:
    """Lowercase + accent fold (NFKD, drop combining marks); non-Latin letters are kept."""
    s = unicodedata.normalize("NFKD", (s or "").lower())
    return "".join(ch for ch in s if not unicodedata.combining(ch))


def tokens(s: str) -> list[str]:
    return [t for t in re.split(r"[\W_]+", fold(s)) if t and t not in NOISE_WORDS]


def coverage(query: str, candidate: str) -> tuple[float, int]:
    """(share of the query's tokens present in the candidate, number of candidate
    tokens that are not in the query)."""
    q = list(dict.fromkeys(tokens(query)))
    if not q:
        return 0.0, 0
    c = set(tokens(candidate))
    return sum(1 for t in q if t in c) / len(q), len(c - set(q))


@dataclass
class Hit:
    source: str
    title: str
    artist: str
    lines: list[dict]
    coverage: float = 0.0
    extras: int = 0

    def to_dict(self) -> dict:
        return {"source": self.source, "title": self.title, "artist": self.artist, "lines": self.lines}

    @property
    def text_lines(self) -> int:
        return sum(1 for l in self.lines if l["text"].strip())


# ─────────────────────────────────────────────────────────────────────────────
# Lyrics cleaning
# ─────────────────────────────────────────────────────────────────────────────

_CHORUS_RE = re.compile(r"coro|chorus|estribillo|hook|refr[aá]n|refrain", re.I)
_REP = r"(?:x\s*(\d{1,2})|(\d{1,2})\s*x|(bis))"
_REP_INLINE_RE = re.compile(rf"[\s,]*[\(\[]\s*{_REP}\s*[\)\]]\s*$", re.I)
_REP_ONLY_RE = re.compile(rf"^\s*[\(\[]?\s*{_REP}\s*[\)\]]?\s*$", re.I)
_HEADER_REP_RE = re.compile(rf"(?<!\w){_REP}(?!\w)", re.I)
_SECTION_LINE_RE = re.compile(r"^\s*(?:\[[^\[\]]*\]\s*)+$")
_INLINE_MARK_RE = re.compile(r"\[[^\[\]]*\]")
MAX_REPS = 8
_LANGS = {
    "english", "español", "espanol", "français", "francais", "deutsch", "português", "portugues", "italiano",
    "русский", "türkçe", "turkce", "polski", "nederlands", "svenska", "română", "romanian", "日本語", "한국어",
    "中文", "العربية", "українська", "čeština", "magyar", "ελληνικά", "català", "euskara", "galego",
    "hrvatski", "srpski", "suomi", "dansk", "norsk", "bahasa indonesia", "tiếng việt", "हिन्दी",
}
_JUNK_FULL = (
    re.compile(r"^\s*\d+\s+contributors?\b.*$", re.I),
    re.compile(r"^\s*contributors?\s*$", re.I),
    re.compile(r"^\s*translations?\b.*$", re.I),
    re.compile(r"^\s*traducciones?\s*$", re.I),
    re.compile(r"^\s*you might also like\s*$", re.I),
    re.compile(r"^\s*get tickets? as low as.*$", re.I),
    re.compile(r"^\s*read more\.{0,3}\s*$", re.I),
    re.compile(r"^\s*\d*\s*embed\s*$", re.I),
    re.compile(r"^\s*\d+\s*$"),
)
_TAIL_JUNK_RE = re.compile(r"(?:\s*\d*Embed|\s*You might also like)\s*$", re.I)


def _rep_count(m: Optional[re.Match]) -> int:
    if not m:
        return 1
    n = 2 if m.group(3) else int(m.group(1) or m.group(2))
    return max(1, min(n, MAX_REPS))


def _fix_spacing(s: str) -> str:
    s = re.sub(r"[^\S\n]+", " ", s)
    s = re.sub(r"\s+([,.;:!?])(?=\s|$)", r"\1", s)
    s = re.sub(r"([¿¡])\s+", r"\1", s)
    return s.strip()


def _join_brackets(lines: list[str]) -> list[str]:
    """Join `[...]` marks split across lines (look ahead <= 4 lines)."""
    out: list[str] = []
    i = 0
    while i < len(lines):
        ln = lines[i]
        if ln.count("[") > ln.count("]"):
            for j in range(1, 5):
                if i + j >= len(lines) or not lines[i + j].strip():
                    break
                joined = ln + " " + lines[i + j].strip()
                if joined.count("[") <= joined.count("]"):
                    ln, i = joined, i + j
                    break
        out.append(ln)
        i += 1
    return out


def _is_title_line(t: str, title: Optional[str]) -> bool:
    if not re.search(r"\blyrics\s*$", t, re.I) or len(t) > 120:
        return False
    if title:
        return tokens(t) == tokens(title)
    return True


def _is_junk(line: str) -> bool:
    t = line.strip()
    return bool(t) and (t.lower() in _LANGS or any(rx.match(t) for rx in _JUNK_FULL))


_GLUED_RE = re.compile(r"^((?:\[[^\]]*\]\s*)*[^\^\[\]][^\^]*)\^[^\^]+$")


def drop_glued_translation(text: Optional[str]) -> Optional[str]:
    """Some LRCLIB entries carry a translation glued to every line ("Baby, vuelve^Baby, come back"): keeps the
    original. A lone "^" in a song is left alone. Works on plain and LRC text."""
    if not text or "^" not in text:
        return text
    lines = text.splitlines()
    glued = sum(1 for ln in lines if _GLUED_RE.match(ln.strip()))
    if glued < 3 or glued < 0.2 * sum(1 for ln in lines if ln.strip()):
        return text
    return "\n".join(ln.split("^", 1)[0].rstrip() for ln in lines)


def clean_lyrics(text: str, title: Optional[str] = None) -> list[str]:
    """Clean plain lyrics; returns lines (an empty string is a paragraph break).
    Consecutive duplicate lines are kept; parenthesised backing vocals are kept."""
    raw = (text or "").replace("\r\n", "\n").replace("\r", "\n").replace("​", "").replace("﻿", "")
    lines = [ln for ln in _join_brackets(raw.split("\n")) if not _is_junk(ln)]
    for k in range(min(3, len(lines))):          # the "<Title> Lyrics" line near the top
        if _is_title_line(lines[k].strip(), title):
            lines.pop(k)
            break
    if lines:
        lines[-1] = _TAIL_JUNK_RE.sub("", lines[-1])

    out: list[str] = []
    body: list[str] = []
    last_chorus: list[str] = []
    header: Optional[str] = None
    reps = 1

    def flush() -> None:
        nonlocal body, header, reps, last_chorus
        chunk = list(body)
        while chunk and not chunk[-1].strip():
            chunk.pop()
        is_chorus = bool(header and _CHORUS_RE.search(header))
        if not any(c.strip() for c in chunk):
            chunk = list(last_chorus) if (header is not None and is_chorus) else []   # empty [Coro] = previous chorus
        elif is_chorus:
            last_chorus = [c for c in chunk if c.strip()]
        if chunk:
            if out and out[-1].strip():
                out.append("")                 # sections become paragraphs
            for r in range(reps):
                out.extend(chunk)
                if r < reps - 1:
                    out.append("")
        body, header, reps = [], None, 1

    for ln in lines:
        if _SECTION_LINE_RE.match(ln):
            flush()
            header = " ".join(re.findall(r"\[([^\[\]]*)\]", ln))
            reps = _rep_count(_HEADER_REP_RE.search(header))
            continue
        ln = _INLINE_MARK_RE.sub(" ", ln)
        only = _REP_ONLY_RE.match(ln)
        if only:                                # "(x2)" alone: repeat the previous line
            prev = next((b for b in reversed(body) if b.strip()), None)
            if prev is not None:
                body.extend([prev] * (_rep_count(only) - 1))
            continue
        inline = _REP_INLINE_RE.search(ln)
        if inline:
            n = _rep_count(inline)
            body.extend([_fix_spacing(ln[:inline.start()])] * n)
            continue
        body.append(_fix_spacing(ln))
    flush()

    res: list[str] = []
    for ln in out:
        ln = _fix_spacing(ln)
        if not ln and (not res or not res[-1]):
            continue
        res.append(ln)
    while res and not res[-1]:
        res.pop()
    return res[:MAX_LINES]


def plain_to_lines(lines: list[str]) -> list[dict]:
    return [{"text": l, "start": None} for l in lines]


def clean_timed(items: list[tuple[float, str]]) -> list[dict]:
    """Line-by-line cleaning of timed lyrics: keeps `start`, never expands repetitions."""
    out = []
    for start, text in items:
        if _is_junk(text):
            continue
        out.append({"text": _fix_spacing(_INLINE_MARK_RE.sub(" ", text)), "start": round(float(start), 2)})
    out.sort(key=lambda d: d["start"])
    while out and not out[0]["text"]:
        out.pop(0)
    while out and not out[-1]["text"]:
        out.pop()
    return out[:MAX_LINES * 2]


_LRC_TS = re.compile(r"\[(\d{1,3}):(\d{2})(?:[.:](\d{1,3}))?\]")


def parse_lrc(text: str) -> list[tuple[float, str]]:
    """LRC -> [(seconds, text)]; several timestamps per line produce several entries."""
    items: list[tuple[float, str]] = []
    for ln in (text or "").splitlines():
        stamps = list(_LRC_TS.finditer(ln))
        if not stamps:
            continue
        body = _LRC_TS.sub("", ln).strip()
        for m in stamps:
            frac = m.group(3)
            secs = int(m.group(1)) * 60 + int(m.group(2)) + (int(frac) / 10 ** len(frac) if frac else 0.0)
            items.append((secs, body))
    items.sort(key=lambda x: x[0])
    return items


# ─────────────────────────────────────────────────────────────────────────────
# HTML helpers (stdlib html.parser)
# ─────────────────────────────────────────────────────────────────────────────

_VOID = {"br", "img", "hr", "input", "meta", "link", "wbr", "area", "base", "col", "embed", "source", "track"}
_SKIP_TAGS = {"script", "style", "iframe", "ins", "noscript", "svg", "button"}


class _TextCollector(HTMLParser):
    """Text of every element accepted by `match(tag, attrs)` (top-level matches only);
    <br> becomes a newline and subtrees accepted by `skip` are ignored."""

    def __init__(self, match: Callable[[str, dict], bool], skip: Optional[Callable[[str, dict], bool]] = None):
        super().__init__(convert_charrefs=True)
        self.match, self.skip = match, skip
        self.chunks: list[str] = []
        self._depth = 0
        self._skip_depth = 0
        self._cur: Optional[list[str]] = None

    def handle_starttag(self, tag, attrs):
        a = dict(attrs)
        if self._cur is None:
            if tag not in _VOID and self.match(tag, a):
                self._cur, self._depth = [], 1
            return
        if self._skip_depth:
            if tag not in _VOID:
                self._skip_depth += 1
            return
        if tag == "br":
            self._cur.append("\n")
        elif tag in _VOID:
            return
        elif tag in _SKIP_TAGS or (self.skip and self.skip(tag, a)):
            self._skip_depth = 1
        else:
            self._depth += 1

    def handle_startendtag(self, tag, attrs):
        if self._cur is not None and not self._skip_depth and tag == "br":
            self._cur.append("\n")

    def handle_endtag(self, tag):
        if self._cur is None or tag in _VOID:
            return
        if self._skip_depth:
            self._skip_depth -= 1
            return
        self._depth -= 1
        if self._depth <= 0:
            self.chunks.append("".join(self._cur))
            self._cur, self._depth = None, 0

    def handle_data(self, data):
        if self._cur is not None and not self._skip_depth:
            self._cur.append(re.sub(r"[ \t\r\n]+", " ", data))     # HTML whitespace; <br> is the newline

    def joined(self) -> str:
        return "\n".join(c.strip("\n") for c in self.chunks if c.strip())


class _LinkCollector(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.links: list[tuple[str, str]] = []
        self._href: Optional[str] = None
        self._text: list[str] = []

    def handle_starttag(self, tag, attrs):
        if tag == "a":
            self._href, self._text = dict(attrs).get("href"), []

    def handle_data(self, data):
        if self._href is not None:
            self._text.append(data)

    def handle_endtag(self, tag):
        if tag == "a" and self._href is not None:
            self.links.append((self._href, " ".join("".join(self._text).split())))
            self._href = None


# ─────────────────────────────────────────────────────────────────────────────
# Sources
# ─────────────────────────────────────────────────────────────────────────────

def _pick(cands: list[tuple[float, int, int, Any]], min_cov: float) -> Optional[Any]:
    """cands = (coverage, extras, preferred, payload). Discards coverage < min_cov, then
    higher coverage, fewer extra tokens (the original before remixes), preferred."""
    ok = [c for c in cands if c[0] >= min_cov]
    if not ok:
        return None
    ok.sort(key=lambda c: (-c[0], c[1], -c[2]))
    return ok[0][3]


async def search_lrclib(query: str, *, raise_errors: bool = False) -> list[Hit]:
    q = clean_query(query)
    try:
        r = await _get("https://lrclib.net/api/search", params={"q": q}, retry_503=True)
        data = r.json()
        cands = []
        for d in data if isinstance(data, list) else []:
            if not isinstance(d, dict) or d.get("instrumental"):
                continue
            title = str(d.get("trackName") or d.get("name") or "")
            artist = str(d.get("artistName") or "")
            synced = str(d.get("syncedLyrics") or "").strip()
            if not title or not (synced or str(d.get("plainLyrics") or "").strip()):
                continue
            cov, extras = coverage(q, f"{artist} {title}")
            cands.append((cov, extras, 1 if synced else 0, (d, title, artist, cov, extras)))
        best = _pick(cands, MIN_COVERAGE)
        if not best:
            return []
        d, title, artist, cov, extras = best
        lines: list[dict] = []
        if str(d.get("syncedLyrics") or "").strip():
            lines = clean_timed(parse_lrc(drop_glued_translation(d["syncedLyrics"])))
        if not any(l["text"] for l in lines) and str(d.get("plainLyrics") or "").strip():
            lines = plain_to_lines(clean_lyrics(drop_glued_translation(d["plainLyrics"]), title))
        if not any(l["text"].strip() for l in lines):
            return []
        return [Hit("lrclib", title, artist, lines, cov, extras)]
    except Exception as exc:
        if raise_errors:
            raise
        logger.warning("lyrics_search: lrclib failed: %s: %s", type(exc).__name__, exc)
        return []


def _genius_queries(q: str) -> list[str]:
    """The query, plus "A - Title" when it looks like "A, B - Title"."""
    qs = [q]
    m = re.match(r"^(.+?)\s+[-–—]\s+(.+)$", q)
    if m and re.search(r"[,;&]|\s(?:and|y|x)\s", m.group(1), re.I):
        first = re.split(r"\s*(?:[,;&]|\s(?:and|y|x)\s)\s*", m.group(1), maxsplit=1, flags=re.I)[0].strip()
        if first:
            qs.append(f"{first} - {m.group(2)}")
    return qs


def genius_lyrics_from_html(html: str) -> str:
    """Join the text of ALL div[data-lyrics-container="true"] (<br> -> newline)."""
    p = _TextCollector(lambda tag, a: tag == "div" and a.get("data-lyrics-container") == "true",
                       skip=lambda tag, a: a.get("data-exclude-from-selection") == "true"
                       or "LyricsHeader" in (a.get("class") or ""))
    p.feed(html)
    p.close()
    return p.joined()


def genius_token() -> str:
    return os.getenv("GENIUS_ACCESS_TOKEN", "").strip()


async def genius_results(q: str) -> list[dict]:
    """Song results (dicts with url / title / primary_artist ...) for a query: the OFFICIAL
    API (api.genius.com, Bearer token) when GENIUS_ACCESS_TOKEN is set, else the public
    search endpoint. Translation pages are included; callers filter them."""
    tok = genius_token()
    if tok:
        try:
            r = await _get("https://api.genius.com/search", params={"q": q},
                           headers={"Authorization": f"Bearer {tok}"})
            hits = (r.json().get("response") or {}).get("hits") or []
            return [h["result"] for h in hits if isinstance(h, dict) and h.get("type") == "song"
                    and isinstance(h.get("result"), dict)]
        except httpx.HTTPStatusError as exc:
            if exc.response.status_code not in (401, 403):
                raise
            logger.warning("lyrics_search: Genius API token rejected (HTTP %s); using the public search",
                           exc.response.status_code)
    r = await _get("https://genius.com/api/search/multi", params={"q": q})
    out = []
    for sec in (r.json().get("response") or {}).get("sections") or []:
        for hit in sec.get("hits") or []:
            if hit.get("type") == "song" and isinstance(hit.get("result"), dict):
                out.append(hit["result"])
    return out


def is_translation_result(res: dict) -> bool:
    return str((res.get("primary_artist") or {}).get("name") or "").startswith("Genius ")


async def search_genius(query: str, *, raise_errors: bool = False) -> list[Hit]:
    q = clean_query(query)
    try:
        for qq in _genius_queries(q):
            cands = []
            for res in await genius_results(qq):
                url = str(res.get("url") or "")
                if not url.endswith("-lyrics") or is_translation_result(res):
                    continue
                pa = (res.get("primary_artist") or {}).get("name") or ""
                title = str(res.get("title") or "")
                artist = str(res.get("artist_names") or pa)
                cov, extras = coverage(qq, f"{artist} {title}")
                cands.append((cov, extras, 0, (url, title, artist, cov, extras)))
            best = _pick(cands, MIN_COVERAGE_GENIUS)
            if not best:
                continue
            url, title, artist, cov, extras = best
            if urlparse(url).netloc not in ("genius.com", "www.genius.com"):
                continue
            page = await _get(url)
            lines = clean_lyrics(genius_lyrics_from_html(page.text), title)
            if any(l.strip() for l in lines):
                return [Hit("genius", title, artist, plain_to_lines(lines), cov, extras)]
        return []
    except Exception as exc:
        if raise_errors:
            raise
        logger.warning("lyrics_search: genius failed: %s: %s", type(exc).__name__, exc)
        return []


def _split_title_artist(text: str, href: str = "") -> tuple[str, str]:
    """LyricsMania link text is "Title - Artist" (or "Title lyrics"; the artist is then
    taken from the URL slug "<title>_lyrics_<artist>.html")."""
    t = re.sub(r"\s+lyrics\s*$", "", text.strip(), flags=re.I)
    m = re.match(r"^(.+?)\s+[-–—]\s+(.+)$", t)
    if m:
        return m.group(1).strip(), m.group(2).strip()
    slug = re.search(r"_lyrics_(.+)\.html$", href or "")
    return t, (slug.group(1).replace("_", " ").title() if slug else "")


async def search_lyricsmania(query: str, *, raise_errors: bool = False) -> list[Hit]:
    q = clean_query(query)
    try:
        r = await _get("https://www.lyricsmania.com/search.php", params={"k": q})
        lc = _LinkCollector()
        lc.feed(r.text)
        cands, seen = [], set()
        for href, text in lc.links:
            if "_lyrics_" not in href or not href.endswith(".html") or not text or href in seen:
                continue
            seen.add(href)
            cov, extras = coverage(q, text)
            cands.append((cov, extras, 0, (href, text, cov, extras)))
        best = _pick(cands, MIN_COVERAGE)
        if not best:
            return []
        href, text, cov, extras = best
        url = urljoin("https://www.lyricsmania.com/", href)
        if urlparse(url).netloc not in ("lyricsmania.com", "www.lyricsmania.com"):
            return []
        page = await _get(url)
        p = _TextCollector(lambda tag, a: "lyrics-body" in (a.get("class") or "").split(),
                           skip=lambda tag, a: tag == "div")        # ad / video boxes inside the body
        p.feed(page.text)
        p.close()
        title, artist = _split_title_artist(text, href)
        lines = clean_lyrics(p.joined(), title)
        if not any(l.strip() for l in lines):
            return []
        return [Hit("lyricsmania", title, artist, plain_to_lines(lines), cov, extras)]
    except Exception as exc:
        if raise_errors:
            raise
        logger.warning("lyrics_search: lyricsmania failed: %s: %s", type(exc).__name__, exc)
        return []


_SOURCE_FUNCS = {"lrclib": search_lrclib, "genius": search_genius, "lyricsmania": search_lyricsmania}


async def _guarded(name: str, query: str) -> list[Hit]:
    try:
        return await asyncio.wait_for(_SOURCE_FUNCS[name](query), timeout=SOURCE_TIMEOUT_S)
    except asyncio.TimeoutError:
        logger.warning("lyrics_search: %s timed out after %.0fs", name, SOURCE_TIMEOUT_S)
    except Exception as exc:  # pragma: no cover - the sources already catch
        logger.warning("lyrics_search: %s failed: %s", name, exc)
    return []


async def search_all(query: str) -> list[dict]:
    """The three sources in parallel; at most one result per source, in the order
    lrclib, genius, lyricsmania."""
    parts = await asyncio.gather(*(_guarded(n, query) for n in SOURCES))
    return [hits[0].to_dict() for hits in parts if hits]


# ─────────────────────────────────────────────────────────────────────────────
# Automatic fallback (used by lyrics_auto.lookup when LRCLIB found nothing)
# ─────────────────────────────────────────────────────────────────────────────

FALLBACK_MIN_LINES = 4


def fallback_lookup(artist: Optional[str], title: Optional[str], duration_s: Optional[float]) -> Optional[Hit]:
    """Genius, then LyricsMania, for a library track. Sync (runs in a worker thread
    with no event loop). Returns the plain-lyrics Hit or None; network errors raise so
    nothing gets cached."""
    if not (title or "").strip():
        return None
    query = f"{artist} - {title}" if (artist or "").strip() else str(title)
    title_q = clean_query(str(title))

    async def run() -> Optional[Hit]:
        _slow_ctx.set(True)                                   # Genius: >= 3 s apart
        blocked: Optional[RateLimited] = None
        for fn in (search_genius, search_lyricsmania):
            try:
                hits = await fn(query, raise_errors=True)
            except RateLimited as exc:
                if blocked is None or exc.until > blocked.until:
                    blocked = exc
                continue
            if not hits:
                continue
            h = hits[0]
            if coverage(title_q, h.title)[0] < 0.8:       # stricter than the interactive search
                continue
            n = h.text_lines
            if n < FALLBACK_MIN_LINES:
                continue
            if duration_s and n > duration_s * 0.8 + 40:   # more text than the song can hold
                continue
            return h
        if blocked is not None:
            raise blocked                                   # not "not found": retry later
        return None

    return asyncio.run(run())
