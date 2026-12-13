"""
Lyrics translation: GET /v1/tracks/{id}/lyrics/translation?to=es|en
-> {source: "genius"|"argos", lang, lines: [{text, start}]}, aligned line by line with
the original lyrics the player serves (same number of lines, "" where nothing translates).

Order (engine: "genius" | "nllb" | "argos"):
  1. Genius community translation: the "Genius <Language> Translations" pages (artists we
     filter out of the normal lyrics search) whose URL matches the song's artist + title.
     Used only when its non-empty line count equals the original's (so it lines up).
  2. NLLB-200 distilled 600M (CTranslate2 int8_float16, CUDA when available, CPU int8 otherwise),
     models in NOCTURNE_NLLB_DIR (default <server>/.nllb/model). The source language is detected
     with py3langid (stop-word heuristic as a fallback). Loaded lazily, unloaded after 15 min idle.
  3. Argos Translate, offline (CTranslate2 + SentencePiece models, CPU). The source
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

# code -> (native name, NLLB code)
LANGS = {
    "es": ("Español", "spa_Latn"), "en": ("English", "eng_Latn"), "pt": ("Português", "por_Latn"),
    "fr": ("Français", "fra_Latn"), "it": ("Italiano", "ita_Latn"), "de": ("Deutsch", "deu_Latn"),
    "ca": ("Català", "cat_Latn"), "nl": ("Nederlands", "nld_Latn"), "pl": ("Polski", "pol_Latn"),
    "sv": ("Svenska", "swe_Latn"), "tr": ("Türkçe", "tur_Latn"), "ru": ("Русский", "rus_Cyrl"),
    "ar": ("العربية", "arb_Arab"), "hi": ("हिन्दी", "hin_Deva"), "ja": ("日本語", "jpn_Jpan"),
    "ko": ("한국어", "kor_Hang"), "zh": ("中文", "zho_Hans"),
}
TARGETS = tuple(LANGS)
SERVER_ROOT = Path(__file__).resolve().parents[1]
ARGOS_DIR = Path(os.getenv("NOCTURNE_ARGOS_DIR", "").strip() or SERVER_ROOT / ".argos")
NLLB_DIR = Path(os.getenv("NOCTURNE_NLLB_DIR", "").strip() or SERVER_ROOT / ".nllb" / "model")
NLLB_IDLE_S = 15 * 60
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


_identifier = None


def _langid(text: str) -> Optional[str]:
    """py3langid restricted to the supported languages; None when unavailable or unsure."""
    global _identifier
    try:
        if _identifier is None:
            from py3langid.langid import MODEL_FILE, LanguageIdentifier
            ident = LanguageIdentifier.from_model_file(MODEL_FILE, norm_probs=True)
            ident.set_languages(list(LANGS))
            _identifier = ident
        lang, prob = _identifier.classify(text)
        return lang if prob >= 0.6 else None
    except Exception as exc:
        logger.info("lyrics_translate: langid unavailable: %s", type(exc).__name__)
        return None


def detect_lang(lines: list[str]) -> Optional[str]:
    """ISO code of the lyrics' language (one of LANGS); None when unsure."""
    text = " ".join(l for l in lines if l.strip())
    if len(_words(text)) < 6 and not re.search(r"[぀-ヿ一-鿿가-힯]", text):
        return None
    return _langid(text) or _detect_heuristic(lines)


def _detect_heuristic(lines: list[str]) -> Optional[str]:
    """Stop-word guess among es / en / pt / fr / it / de; None when unsure."""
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

_GENIUS_LANG_WORDS = {"es": ("espanol", "spanish"), "en": ("english", "ingles"), "pt": ("portugues", "brasil"),
                      "fr": ("francaise", "french"), "it": ("italian", "traduzioni"), "de": ("deutsch", "ubersetzung"),
                      "ru": ("russian", "perevod"), "tr": ("turkce", "turkish")}


def _slug_text(url: str) -> str:
    return urlparse(url).path.strip("/").rsplit("/", 1)[-1].replace("-", " ")


async def genius_translation(artist: str, title: str, to: str) -> Optional[list[str]]:
    """Translated lines (blank = paragraph break) from a Genius translation page, or None.
    Network trouble / rate limits give None (the caller falls back to Argos)."""
    base = ls.clean_query(f"{artist} {title}" if artist else title)
    words = _GENIUS_LANG_WORDS.get(to)
    if not words:
        return None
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
# NLLB-200 distilled 600M (CTranslate2, GPU when available)
# ─────────────────────────────────────────────────────────────────────────────

_nllb_lock = threading.Lock()
_nllb = {"tr": None, "sp": None, "device": None, "last": 0.0, "timer": None}


def nllb_available() -> bool:
    return (NLLB_DIR / "model.bin").is_file() and (NLLB_DIR / "sentencepiece.bpe.model").is_file()


def gpu_available() -> bool:
    try:
        import ctranslate2
        return ctranslate2.get_cuda_device_count() > 0
    except Exception:
        return False


def _nllb_load() -> None:
    """Caller holds _nllb_lock."""
    if _nllb["tr"] is not None:
        return
    if not nllb_available():
        raise TranslationUnavailable("NLLB model not installed")
    import ctranslate2
    import sentencepiece as spm
    tr = None
    if gpu_available():
        try:
            tr = ctranslate2.Translator(str(NLLB_DIR), device="cuda", compute_type="int8_float16")
            _nllb["device"] = "cuda"
        except Exception as exc:
            logger.warning("lyrics_translate: NLLB on CUDA failed (%s), using CPU", type(exc).__name__)
    if tr is None:
        tr = ctranslate2.Translator(str(NLLB_DIR), device="cpu", compute_type="int8", inter_threads=1, intra_threads=4)
        _nllb["device"] = "cpu"
    _nllb["tr"] = tr
    _nllb["sp"] = spm.SentencePieceProcessor(model_file=str(NLLB_DIR / "sentencepiece.bpe.model"))
    logger.info("lyrics_translate: NLLB loaded on %s", _nllb["device"])


def _nllb_unload_if_idle() -> None:
    if not _nllb_lock.acquire(blocking=False):
        return
    try:
        if _nllb["tr"] is not None and time.monotonic() - _nllb["last"] >= NLLB_IDLE_S - 1:
            _nllb["tr"] = _nllb["sp"] = None
            import gc
            gc.collect()
            logger.info("lyrics_translate: NLLB unloaded (idle)")
    finally:
        _nllb_lock.release()


def _nllb_schedule_unload() -> None:
    t = _nllb["timer"]
    if t is not None:
        t.cancel()
    t = threading.Timer(NLLB_IDLE_S, _nllb_unload_if_idle)
    t.daemon = True
    t.start()
    _nllb["timer"] = t


def nllb_translate(texts: list[str], src: str, dst: str) -> list[str]:
    """Translate every non-empty line in ONE batch; the result has the same length (blank stays blank)."""
    if src == dst:
        return list(texts)
    s_code, d_code = LANGS[src][1], LANGS[dst][1]
    todo = [i for i, t in enumerate(texts) if t.strip()]
    out = ["" for _ in texts]
    if not todo:
        return out
    with _nllb_lock:
        _nllb_load()
        sp, tr = _nllb["sp"], _nllb["tr"]
        batch = [[s_code] + sp.encode(texts[i].strip(), out_type=str)[:200] + ["</s>"] for i in todo]
        res = tr.translate_batch(batch, target_prefix=[[d_code]] * len(batch), beam_size=4, max_batch_size=32,
                                 batch_type="examples", max_decoding_length=160, repetition_penalty=1.05,
                                 num_hypotheses=1)
        for i, r in zip(todo, res):
            toks = [t for t in r.hypotheses[0] if t not in (d_code, "</s>")]
            v = sp.decode(toks).strip()
            if dst not in ("ja", "zh", "ko"):
                v = re.sub(r"\s+([.,!?;:])", r"\1", v)         # NLLB likes " ." before punctuation
            out[i] = v or texts[i].strip()
        _nllb["last"] = time.monotonic()
    _nllb_schedule_unload()
    return out


def languages() -> dict:
    return {"languages": [{"code": c, "name": n} for c, (n, _) in LANGS.items()],
            "gpu": bool(nllb_available() and gpu_available())}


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


class SameLanguage(ValueError):
    def __init__(self, detected: str):
        super().__init__("same_language")
        self.detected = detected


async def translate_track(track: dict, payload: dict, to: str) -> dict:
    """-> {source, engine, lang, detected, lines}. Raises TranslationUnavailable /
    SameLanguage (ValueError("same_language"), .detected) / ValueError("no_lyrics")."""
    orig = lines_from_payload(payload)
    if not any(l["text"].strip() for l in orig):
        raise ValueError("no_lyrics")
    h = _hash(orig)
    texts = [l["text"] for l in orig]
    src = detect_lang(texts)
    if src == to:
        raise SameLanguage(src)
    hit = _cached(track["id"], to, h)
    if hit and not (hit["source"] == "argos" and nllb_available()):      # old Argos results get upgraded
        return {**hit, "engine": hit["source"], "detected": src}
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
        res, engine = None, None
        t0 = time.monotonic()
        if nllb_available():
            try:
                res, engine = await asyncio.to_thread(nllb_translate, texts, s, to), "nllb"
            except Exception as exc:
                logger.warning("lyrics_translate: NLLB failed (%s), trying Argos", type(exc).__name__)
        if res is None:
            try:
                res, engine = await asyncio.to_thread(argos_translate, texts, s, to), "argos"
            except TranslationUnavailable:
                raise
            except Exception as exc:
                logger.warning("lyrics_translate: Argos failed: %s", type(exc).__name__)
                raise TranslationUnavailable("translation failed") from None
        logger.info("lyrics_translate: %s %s->%s %d lines in %.1fs", engine, s, to, len(texts), time.monotonic() - t0)
        out = {"source": engine, "lang": to,
               "lines": [{"text": r if o["text"].strip() else "", "start": o["start"]} for o, r in zip(orig, res)]}
    _store(track["id"], to, out["source"], out["lines"], h)
    return {**out, "engine": out["source"], "detected": src}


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
