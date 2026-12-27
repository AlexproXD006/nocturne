"""
Some uploads sound poor whatever is downloaded of them: in mono, or with nothing over 12 kHz because they were made from
a file that had already lost it. `improve` listens to a song that has just been downloaded and, when it is one of those,
looks for the record label's own version on YouTube Music and puts it in the same file. The new one must sound right and
be the same recording, compared by ear and not by its name; if there is none, the song stays as it came.
"""
from __future__ import annotations

import logging
import os
import re
import shutil
import subprocess
import tempfile
import unicodedata
import urllib.parse
from pathlib import Path
from typing import Callable, Optional

from . import config

log = logging.getLogger("nocturne.better_audio")

RATE = 48000
LISTEN_S = 60
MONO_DB = -33.0            # what differs between left and right, against what they share
CUT_DB = 20.0              # a fall this big within 1 kHz is a file that was cut, not how the song is
CUT_HZ = (10500, 13000)
CUT_AUDIBLE_DB = -48.0     # and there was something just before it
LOOK_AT = 8                # search results
TRY = 3                    # of them, how many are downloaded at most
LIKENESS = 0.4             # of a stretch of 20 s; another song gives 0.15 at most
LIKE_SHARE = 0.4           # of the stretches: a music video has scenes that the record has not
NOT_THE_SONG = re.compile(r"\b(slowed|sped|reverb|nightcore|8d|karaoke|cover|live|en vivo|ac[uú]stic[oa]?)\b", re.I)
OTHER_VERSION = re.compile(r"\b(remix|instrumental|extended)\b", re.I)


# ---------------------------------------------------------------------------
# Listening
# ---------------------------------------------------------------------------

def _decode(path: str, *, rate: int, channels: int, start: float = 0, seconds: Optional[float] = None):
    import numpy as np
    cut = ["-t", str(seconds)] if seconds else []
    raw = subprocess.run(
        ["ffmpeg", "-v", "error", "-nostdin", "-threads", "1", "-ss", str(start), *cut, "-i", path, "-map", "0:a:0",
         "-ac", str(channels), "-ar", str(rate), "-f", "f32le", "-"], capture_output=True, timeout=120, check=True).stdout
    return np.frombuffer(raw, np.float32).reshape(-1, channels)


def fault(path: str) -> Optional[str]:
    """"mono", "cut", or None when it sounds as it should (or it is too short to tell)."""
    import numpy as np
    x = _decode(path, rate=RATE, channels=2, start=20, seconds=LISTEN_S)
    if len(x) < RATE * 10:
        x = _decode(path, rate=RATE, channels=2, seconds=LISTEN_S)
    n = 4096
    k = len(x) // n
    if k < 50:
        return None

    def power(v):
        return (np.abs(np.fft.rfft(v[:k * n].reshape(k, n) * np.hanning(n), axis=1)) ** 2).mean(0)

    mid, side = power((x[:, 0] + x[:, 1]) / 2), power((x[:, 0] - x[:, 1]) / 2)
    hz = np.fft.rfftfreq(n, 1 / RATE)
    total = float((mid + side).sum())
    if total <= 1e-9:
        return None
    body = (hz >= 150) & (hz < 16000)
    if 10 * np.log10((side[body].sum() + 1e-20) / (mid[body].sum() + 1e-20)) < MONO_DB:
        return "mono"
    level = [10 * np.log10((mid + side)[(hz >= a) & (hz < a + 500)].sum() / total + 1e-20)
             for a in range(CUT_HZ[0], CUT_HZ[1] + 1000, 500)]
    if any(a > CUT_AUDIBLE_DB and a - b >= CUT_DB for a, b in zip(level, level[2:])):
        return "cut"
    return None


def _changes(path: str):
    """How the sound changes, moment by moment, in 24 bands: the same in two encodings of one recording."""
    import numpy as np
    n, hop = 1024, 256
    x = _decode(path, rate=11025, channels=1)[:, 0]
    k = (len(x) - n) // hop
    if k < 100:
        return None
    window, bands = np.hanning(n).astype(np.float32), np.array_split(np.arange(4, 400), 24)
    out = np.empty((k, 24), np.float32)
    frames = np.lib.stride_tricks.sliding_window_view(x, n)[::hop]
    for i in range(0, k, 2048):
        s = np.abs(np.fft.rfft(frames[i:min(i + 2048, k)] * window, axis=1))
        out[i:i + len(s)] = np.stack([np.log1p(s[:, b].mean(1) * 10) for b in bands], 1)
    d = np.maximum(np.diff(out, axis=0), 0)
    return (d - d.mean(0)) / (d.std(0) + 1e-6)


def same_recording(a: str, b: str) -> bool:
    import numpy as np
    x, y = _changes(a), _changes(b)
    if x is None or y is None:
        return False
    size = int(20 * 11025 / 256)
    n = 1 << int(np.ceil(np.log2(len(x) + size)))
    whole = np.conj(np.fft.rfft(x, n, axis=0))
    likeness = []
    for i in range(0, len(y) - size + 1, size):
        found = np.fft.irfft(np.conj(whole) * np.conj(np.fft.rfft(y[i:i + size], n, axis=0)), n, axis=0).sum(1)
        likeness.append(float(found.max()) / 24 / size)
    return bool(likeness) and sum(v >= LIKENESS for v in likeness) / len(likeness) >= LIKE_SHARE


# ---------------------------------------------------------------------------
# Looking for it
# ---------------------------------------------------------------------------

def _plain(text: str) -> str:
    text = unicodedata.normalize("NFKD", (text or "").lower())
    return "".join(c for c in text if c.isalnum())


def _may_be(found: str, wanted: str) -> bool:
    """By its name, `found` may be the song of the upload called `wanted`."""
    core = _plain(re.sub(r"\s*[(\[].*?[)\]]", "", found)) or _plain(found)
    if not core or (core not in _plain(wanted) and _plain(wanted) not in core):
        return False
    if any(m.lower() not in wanted.lower() for m in NOT_THE_SONG.findall(found)):
        return False
    return {m.lower() for m in OTHER_VERSION.findall(found)} == {m.lower() for m in OTHER_VERSION.findall(wanted)}


def _options(**more) -> dict:
    return {"quiet": True, "no_warnings": True, "noprogress": True, "socket_timeout": 20,
            "js_runtimes": {config.YT_JS_RUNTIME: {}} if config.YT_JS_RUNTIME else {}, **more}


def search(title: str, artist: str) -> list[dict]:
    """Songs of YouTube Music, which are the labels' versions: [{id, title}]."""
    import yt_dlp
    url = "https://music.youtube.com/search?q=" + urllib.parse.quote_plus(f"{artist} {title}".strip()) + "#songs"
    with yt_dlp.YoutubeDL(_options(extract_flat=True, skip_download=True, playlistend=LOOK_AT)) as ydl:
        info = ydl.extract_info(url, download=False) or {}
    return [{"id": e["id"], "title": e.get("title") or ""} for e in info.get("entries") or [] if e and e.get("id")]


def fetch(video_id: str, folder: str, codec: str) -> str:
    """Downloads the sound of a video to `folder`, as `codec`."""
    import yt_dlp
    options = _options(format=f"bestaudio[ext={codec}]/bestaudio/best", outtmpl=os.path.join(folder, "%(id)s.%(ext)s"), postprocessors=[
        {"key": "FFmpegExtractAudio", "preferredcodec": codec, "preferredquality": "0" if codec in ("opus", "flac", "wav") else "320"}])
    with yt_dlp.YoutubeDL(options) as ydl:
        ydl.extract_info(f"https://www.youtube.com/watch?v={video_id}", download=True)
    return str(next(p for p in Path(folder).glob(f"{glob_safe(video_id)}.*") if p.suffix == f".{codec}"))


def glob_safe(name: str) -> str:
    return re.sub(r"([*?\[])", r"[\1]", name)


def _with_tags_of(old: str, new: str, video_id: str, out: str) -> None:
    source = f"https://www.youtube.com/watch?v={video_id}"
    tags = [x for t in ("purl", "comment") for x in ("-metadata", f"{t}={source}", "-metadata:s:a:0", f"{t}={source}")]
    # Ogg keeps its tags in the stream and the others in the file.
    subprocess.run(["ffmpeg", "-v", "error", "-nostdin", "-y", "-i", new, "-i", old, "-map", "0:a:0", "-c", "copy",
                    "-map_metadata", "1", "-map_metadata:s:a:0", "1:s:a:0", *tags, out],
                   capture_output=True, timeout=120, check=True)


def improve(path: str, title: str, artist: str, *, cancelled: Callable[[], bool] = lambda: False) -> Optional[str]:
    """Puts a better version in `path` if it needs one and there is. Returns the id of its video. Never raises."""
    if not config.BETTER_AUDIO:
        return None
    folder = None
    try:
        wrong = fault(path)
        if not wrong:
            return None
        from .youtube import clean_channel, clean_title
        name, who = clean_title(title), clean_channel(artist)
        found = [r for r in search(name, "" if _plain(who) in _plain(name) else who) if _may_be(r["title"], title)][:TRY]
        # Beside the song, to take its place in one step; the library does not look into hidden folders.
        folder = tempfile.mkdtemp(prefix=".better-", dir=os.path.dirname(path))
        for r in found:
            if cancelled():
                return None
            try:
                new = fetch(r["id"], folder, Path(path).suffix.lstrip(".").lower())
                if fault(new) or not same_recording(path, new):
                    continue
                ready = os.path.join(folder, "ready" + Path(path).suffix)
                _with_tags_of(path, new, r["id"], ready)
                shutil.copymode(path, ready)
                os.replace(ready, path)
                log.info("%s: the upload was %s, now it is %s", os.path.basename(path), wrong, r["id"])
                return r["id"]
            except Exception as exc:
                log.info("better version %s not used: %s", r["id"], type(exc).__name__)
        log.info("%s: the upload is %s and there is no better version", os.path.basename(path), wrong)
    except Exception as exc:
        log.warning("could not check the sound of %s: %s", os.path.basename(path), type(exc).__name__)
    finally:
        if folder:
            shutil.rmtree(folder, ignore_errors=True)
    return None
