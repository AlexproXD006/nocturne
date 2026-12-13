"""
Lyrics translation: GET /v1/tracks/{id}/lyrics/translation?to=es|en
-> {source: "genius"|"argos", lang, lines: [{text, start}]}, aligned line by line with
the original lyrics the player serves (same number of lines, "" where nothing translates).

Order:
  1. Genius community translation: the "Genius <Language> Translations" pages (artists we
     filter out of the normal lyrics search) whose URL matches the song's artist + title.
     Used only when its non-empty line count equals the original's (so it lines up).
  2. Argos Translate, offline (CTranslate2 + SentencePiece models, CPU). The source
     language is detected with a small stop-word heuristic. es <-> en have direct models;
     another source language is translated through English when its `xx -> en` model is
     installed (`python -m nocturne_api.lyrics_translate install xx`).
Results are cached in `v1_lyrics_translations` (until the original text changes).

Models live in NOCTURNE_ARGOS_DIR (default <server>/.argos). Install models:
    runuser -u musicserver -- venv/bin/python -m nocturne_api.lyrics_translate install es en
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import os
import re
import sys
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Optional
from urllib.parse import urlparse

from . import lyrics_search as ls
from .db import connect

logger = logging.getLogger(__name__)

TARGETS = ("es", "en")
SERVER_ROOT = Path(__file__).resolve().parents[1]
ARGOS_DIR = Path(os.getenv("NOCTURNE_ARGOS_DIR", "").strip() or SERVER_ROOT / ".argos")
MAX_LINES = 700


class TranslationUnavailable(Exception):
    pass


def _setup_env() -> None:
    """Keep every Argos file under ARGOS_DIR (must run before argostranslate is imported)."""
    ARGOS_DIR.mkdir(parents=True, exist_ok=True)
    os.environ.setdefault("ARGOS_PACKAGES_DIR", str(ARGOS_DIR / "packages"))
    os.environ.setdefault("XDG_DATA_HOME", str(ARGOS_DIR / "data"))
    os.environ.setdefault("XDG_CACHE_HOME", str(ARGOS_DIR / "cache"))


# ─────────────────────────────────────────────────────────────────────────────
# Source language (light stop-word heuristic)
# ─────────────────────────────────────────────────────────────────────────────

_STOP = {
    "es": "el la los las un una unos unas de del que y en es por con para no se su al lo como mas pero sus le ya o este si porque esta entre cuando muy sin sobre tambien me hasta hay donde quien desde todo nos durante todos uno les ni contra otros ese eso ante ellos e esto mi antes algunos que unos yo otro otras otra el tu te ti tus mis estoy eres soy quiero amor corazon vida".split(),
    "en": "the and you your i me my to of in is it that for on with was are be this have not but they we what all when can there so just like love oh baby know got dont im ill ive cant wont youre".split(),
    "pt": "o a os as um uma de do da dos das que e em para com nao se por mais como mas meu minha voce eu ele ela nos tem foi muito ja tudo amor coracao".split(),
    "fr": "le la les un une des du de et en est que qui pas pour dans je tu il elle nous vous ce cette mon ma mes ne sur avec mais tout comme amour coeur".split(),
    "it": "il lo la i gli le un una di che e in per non con sono mi ti si come ma questo anche amore cuore tutto".split(),
    "de": "der die das ein eine und ist nicht ich du er sie wir mit von zu den dem auf für aber auch wie liebe herz".split(),
}


def _words(text: str) -> list[str]:
    return re.findall(r"[a-z]+", ls.fold(text))


def detect_lang(lines: list[str]) -> Optional[str]:
    """Best guess among es / en / pt / fr / it / de; None when unsure."""
    words = _words(" ".join(lines))
    if len(words) < 6:
        return None
    scores = {}
    for lang, stops in _STOP.items():
        ss = set(ls.fold(w) for w in stops)
        scores[lang] = sum(1 for w in words if w in ss)
    ranked = sorted(scores.items(), key=lambda kv: -kv[1])
    (l1, s1), (_, s2) = ranked[0], ranked[1]
    if s1 < 3 or s1 < s2 * 1.15:
        return None
    if re.search(r"[぀-ヿ一-鿿가-힯Ѐ-ӿ؀-ۿ]", " ".join(lines)):
        return None
    return l1


# ─────────────────────────────────────────────────────────────────────────────
# Original lines
# ─────────────────────────────────────────────────────────────────────────────

def lines_from_payload(payload: dict) -> list[dict]:
    """[{text, start}] of what the player serves (synced > plain > ttml)."""
    if payload.get("synced"):
        out = [{"text": t, "start": round(s, 2)} for s, t in ls.parse_lrc(payload["synced"])]
        return out[:MAX_LINES]
    if payload.get("plain"):
        return [{"text": l.strip(), "start": None} for l in payload["plain"].replace("\r", "").split("\n")][:MAX_LINES]
    if payload.get("ttml"):
        out = []
        for m in re.finditer(r"<p\b([^>]*)>(.*?)</p>", payload["ttml"], flags=re.S):
            b = re.search(r'begin="([^"]+)"', m.group(1))
            text = re.sub(r"\s+", " ", re.sub(r"<[^>]+>", "", m.group(2))).strip()
            out.append({"text": text, "start": _ttml_time(b.group(1)) if b else None})
        return out[:MAX_LINES]
    return []


def _ttml_time(v: str) -> Optional[float]:
    try:
        if v.endswith("s"):
            return round(float(v[:-1]), 2)
        parts = [float(p) for p in v.split(":")]
        secs = 0.0
        for p in parts:
            secs = secs * 60 + p
        return round(secs, 2)
    except ValueError:
        return None


def align(orig: list[dict], translated: list[str]) -> Optional[list[dict]]:
    """Line-by-line alignment by non-empty line; None when the counts differ."""
    idx = [i for i, l in enumerate(orig) if l["text"].strip()]
    tr = [t for t in translated if t.strip()]
    if not idx or len(idx) != len(tr):
        return None
    out = [{"text": "", "start": l["start"]} for l in orig]
    for i, t in zip(idx, tr):
        out[i]["text"] = t.strip()
    return out


# ─────────────────────────────────────────────────────────────────────────────
# Genius community translations
# ─────────────────────────────────────────────────────────────────────────────

_GENIUS_LANG_WORDS = {"es": ("espanol", "spanish"), "en": ("english", "ingles")}


def _slug_text(url: str) -> str:
    return urlparse(url).path.strip("/").rsplit("/", 1)[-1].replace("-", " ")


async def genius_translation(artist: str, title: str, to: str) -> Optional[list[str]]:
    """Translated lines (blank = paragraph break) from a Genius translation page, or None.
    Network trouble / rate limits give None (the caller falls back to Argos)."""
    base = ls.clean_query(f"{artist} {title}" if artist else title)
    words = _GENIUS_LANG_WORDS[to]
    try:
        seen, cands = set(), []
        for q in (base, f"{base} {'traduccion al espanol' if to == 'es' else 'english translation'}"):
            for res in await ls.genius_results(q):
                url = str(res.get("url") or "")
                if url in seen or not url.endswith("-lyrics") or not ls.is_translation_result(res):
                    continue
                seen.add(url)
                pa = ls.fold(str((res.get("primary_artist") or {}).get("name") or ""))
                if not any(w in pa for w in words):
                    continue
                cov, extras = ls.coverage(base, _slug_text(url))
                if cov >= 0.8:
                    cands.append((cov, extras, url))
            if cands:
                break
        if not cands:
            return None
        cands.sort(key=lambda c: (-c[0], c[1]))
        url = cands[0][2]
        if urlparse(url).netloc not in ("genius.com", "www.genius.com"):
            return None
        page = await ls._get(url)
        lines = ls.clean_lyrics(ls.genius_lyrics_from_html(page.text), title)
        return lines if any(l.strip() for l in lines) else None
    except Exception as exc:
        logger.info("lyrics_translate: Genius translation unavailable: %s", type(exc).__name__)
        return None


# ─────────────────────────────────────────────────────────────────────────────
# Argos Translate (offline)
# ─────────────────────────────────────────────────────────────────────────────

_argos_lock = threading.Lock()
_translators: dict = {}


def _argos_pkg():
    _setup_env()
    import argostranslate.package as ap
    return ap


def installed_pairs() -> list[tuple[str, str]]:
    try:
        return [(p.from_code, p.to_code) for p in _argos_pkg().get_installed_packages()]
    except Exception as exc:
        logger.warning("lyrics_translate: cannot list Argos packages: %s", type(exc).__name__)
        return []


def install_pair(src: str, dst: str) -> str:
    """Download + install one Argos model (network). Returns a short status."""
    ap = _argos_pkg()
    if (src, dst) in installed_pairs():
        return "already installed"
    ap.update_package_index()
    for a in ap.get_available_packages():
        if a.from_code == src and a.to_code == dst:
            a.install()
            return f"installed {src}->{dst} v{a.package_version}"
    raise TranslationUnavailable(f"no Argos package {src}->{dst}")


def _package(src: str, dst: str):
    for p in _argos_pkg().get_installed_packages():
        if p.from_code == src and p.to_code == dst:
            return p
    return None


def _route(src: str, dst: str) -> list[tuple[str, str]]:
    if _package(src, dst):
        return [(src, dst)]
    if src != "en" and dst != "en" and _package(src, "en") and _package("en", dst):
        return [(src, "en"), ("en", dst)]
    raise TranslationUnavailable(f"no offline model for {src}->{dst}")


def _translate_with(pkg, lines: list[str]) -> list[str]:
    """One lyric line = one sentence (no sentence-boundary model is needed)."""
    import ctranslate2
    key = (pkg.from_code, pkg.to_code)
    tr = _translators.get(key)
    if tr is None:
        tr = _translators[key] = ctranslate2.Translator(str(pkg.package_path / "model"), device="cpu",
                                                        inter_threads=1, intra_threads=4)
    tokenized = [pkg.tokenizer.encode(l) for l in lines]
    prefix = [[pkg.target_prefix]] * len(tokenized) if pkg.target_prefix else None
    res = tr.translate_batch(tokenized, target_prefix=prefix, replace_unknowns=True, max_batch_size=32,
                             beam_size=4, num_hypotheses=1, length_penalty=0.2)
    out = []
    for r in res:
        v = pkg.tokenizer.decode(r.hypotheses[0])
        if pkg.target_prefix and v.startswith(pkg.target_prefix):
            v = v[len(pkg.target_prefix):]
        out.append(v.strip())
    return out


def argos_translate(texts: list[str], src: str, dst: str) -> list[str]:
    """Translate non-empty lines (blank ones stay blank)."""
    if src == dst:
        return list(texts)
    route = _route(src, dst)
    with _argos_lock:
        cur = list(texts)
        for a, b in route:
            pkg = _package(a, b)
            todo = [i for i, t in enumerate(cur) if t.strip()]
            done = _translate_with(pkg, [cur[i] for i in todo]) if todo else []
            nxt = ["" for _ in cur]
            for i, v in zip(todo, done):
                nxt[i] = v
            cur = nxt
        return cur


# ─────────────────────────────────────────────────────────────────────────────
# Orchestration + cache
# ─────────────────────────────────────────────────────────────────────────────

def _hash(lines: list[dict]) -> str:
    return hashlib.sha1("\n".join(l["text"] for l in lines).encode()).hexdigest()


def _cached(track_id: str, lang: str, h: str) -> Optional[dict]:
    conn = connect()
    try:
        r = conn.execute("SELECT * FROM v1_lyrics_translations WHERE track_id=? AND lang=?", (track_id, lang)).fetchone()
    finally:
        conn.close()
    if r and r["text_hash"] == h:
        return {"source": r["source"], "lang": lang, "lines": json.loads(r["lines"])}
    return None


def _store(track_id: str, lang: str, source: str, lines: list[dict], h: str) -> None:
    conn = connect()
    try:
        conn.execute("INSERT OR REPLACE INTO v1_lyrics_translations(track_id,lang,source,lines,text_hash,created_at) "
                     "VALUES (?,?,?,?,?,?)", (track_id, lang, source, json.dumps(lines, ensure_ascii=False), h,
                                              datetime.now(timezone.utc).isoformat()))
        conn.commit()
    finally:
        conn.close()


async def translate_track(track: dict, payload: dict, to: str) -> dict:
    """Raises TranslationUnavailable / ValueError("same_language") / ValueError("no_lyrics")."""
    orig = lines_from_payload(payload)
    if not any(l["text"].strip() for l in orig):
        raise ValueError("no_lyrics")
    h = _hash(orig)
    hit = _cached(track["id"], to, h)
    if hit:
        return hit
    texts = [l["text"] for l in orig]
    src = detect_lang(texts)
    if src == to:
        raise ValueError("same_language")
    meta = None
    try:
        from . import lyrics_cleanmeta
        meta = lyrics_cleanmeta.get_meta(track["id"])
    except Exception:
        pass
    artist = (meta or {}).get("clean_artist") or track.get("artist") or ""
    title = (meta or {}).get("clean_title") or track.get("title") or ""
    out = None
    g = await genius_translation(artist, title, to)
    if g:
        aligned = align(orig, g)
        if aligned:
            out = {"source": "genius", "lang": to, "lines": aligned}
    if out is None:
        s = src or ("es" if to == "en" else "en")        # unsure: assume the other target language
        t0 = time.monotonic()
        try:
            res = await asyncio.to_thread(argos_translate, texts, s, to)
        except TranslationUnavailable:
            raise
        except Exception as exc:
            logger.warning("lyrics_translate: Argos failed: %s", type(exc).__name__)
            raise TranslationUnavailable("translation failed") from None
        logger.info("lyrics_translate: argos %s->%s %d lines in %.1fs", s, to, len(texts), time.monotonic() - t0)
        out = {"source": "argos", "lang": to,
               "lines": [{"text": r if o["text"].strip() else "", "start": o["start"]} for o, r in zip(orig, res)]}
    _store(track["id"], to, out["source"], out["lines"], h)
    return out


def main(argv: list[str]) -> int:
    logging.basicConfig(level=logging.INFO, format="%(levelname)s %(message)s")
    if argv and argv[0] == "install" and len(argv) >= 2:
        langs = argv[1:]
        pairs = [(a, b) for a in langs for b in langs if a != b] if len(langs) == 2 else \
            [(l, "en") for l in langs if l != "en"]
        for a, b in pairs:
            print(install_pair(a, b))
        return 0
    if argv and argv[0] == "list":
        print(installed_pairs())
        return 0
    print(__doc__)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
