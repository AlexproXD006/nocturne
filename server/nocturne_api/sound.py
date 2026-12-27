"""
How every song sounds: volume, tempo, key, energy, where it really starts and ends, and what it resembles.

sound_worker.py does the listening, in a process of its own at the lowest priority; a thread here gives it whatever is
new in the library and keeps the results in nocturne.db (v1_sound). They travel with each song as `sound`, for the
apps to level the volume and to mix one song into the next, and the radio and the mixes ask `Library.like` and
`Library.energy`. What is not certain (`keySure`, `bpmSure`) is not sent.
"""
from __future__ import annotations

import base64
import hashlib
import json
import logging
import math
import os
import subprocess
import sys
import threading
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import NamedTuple, Optional

import database as nova_db

from . import config, lifecycle
from .db import connect

log = logging.getLogger("nocturne.sound")

VERSION = 1                # a change listens to everything again
TARGET_LUFS = -14.0        # what the streaming services level to
PEAK_CEILING = -1.0        # a quiet song is raised no further than this
START_DELAY_S = 40.0
CHECK_EVERY_S = 60.0
PUBLISH_EVERY_S = 1800      # each time the apps ask for the library again: not often while people listen
ANSWER_TIMEOUT_S = 400.0
RETRY_S = 1800.0
WORKER = Path(__file__).with_name("sound_worker.py")

_wake = threading.Event()
_running = threading.Event()
_thread: Optional[threading.Thread] = None
_lock = threading.Lock()
_library: Optional["Library"] = None
_stale = threading.Event()


def available() -> bool:
    try:
        import numpy  # noqa: F401
        return True
    except ImportError:
        return False


# ---------------------------------------------------------------------------
# What is known
# ---------------------------------------------------------------------------

def gain_db(lufs: float, peak: Optional[float]) -> float:
    """What brings a song to the common volume without clipping it."""
    gain = TARGET_LUFS - lufs
    if gain > 0:
        gain = min(gain, max(0.0, PEAK_CEILING - peak)) if peak is not None else 0.0
    return round(gain, 1)


def _wire(sound: dict) -> dict:
    from .stems import camelot

    out = {"gain": gain_db(sound["lufs"], sound.get("peak")), "start": sound["start"], "end": sound["end"],
           "outro": sound["outro"]}
    if sound.get("bpmSure"):
        out.update(bpm=sound["bpm"], beatIn=sound["beatIn"], beatOut=sound["beatOut"])
    if sound.get("keySure"):
        out["key"] = camelot(sound["key"])
    return out


def replay_gain(track_id: str) -> Optional[dict]:
    """ReplayGain 2 (levels to -18 LUFS), for the apps that speak OpenSubsonic."""
    known = current().sounds.get(track_id)
    if not known:
        return None
    peak = known.get("peak")
    return {"trackGain": round(-18.0 - known["lufs"], 1), **({"trackPeak": round(10 ** (peak / 20), 3)} if peak is not None else {})}


def distance(a: dict, b: dict) -> float:
    """How far apart two songs are to mix one into the other, by their `wire` tempo and key: 0 none, 1 or more a lot."""
    total = 0.0
    if a.get("bpm") and b.get("bpm"):
        ratio = abs(math.log2(a["bpm"] / b["bpm"])) % 1          # half or double is the same beat
        total += min(min(ratio, 1 - ratio) * 6, 1)
    else:
        total += 0.5
    if a.get("key") and b.get("key"):
        steps = abs(int(a["key"][:-1]) - int(b["key"][:-1])) % 12
        steps = min(steps, 12 - steps) + (a["key"][-1] != b["key"][-1])
        total += min(max(steps - 1, 0) * 0.25, 1)                # the same or a neighbour of the wheel
    else:
        total += 0.4
    return total


class Library:
    """Everything known at a moment. Immutable: `current()` makes another when something changes."""

    def __init__(self, sounds: dict[str, dict]):
        self.sounds = sounds
        self.wire = {i: _wire(s) for i, s in sounds.items()}
        self._ids = {i: n for n, i in enumerate(sounds)}
        self._vectors = self._energy = None
        if not sounds or not available():
            return
        import numpy as np
        rows = list(sounds.values())
        raw = np.stack([np.frombuffer(base64.b64decode(s["vector"]), dtype="<f2").astype(np.float32) for s in rows])
        spread = np.where(raw.std(axis=0) > 1e-6, raw.std(axis=0), 1)
        scaled = np.clip((raw - raw.mean(axis=0)) / spread, -3, 3)
        self._vectors = scaled / np.maximum(np.linalg.norm(scaled, axis=1, keepdims=True), 1e-9)

        def rank(name: str):
            """0..1 by its place in this library: what counts as lively depends on what one listens to."""
            values = np.array([s[name] for s in rows], dtype=float)
            return np.searchsorted(np.sort(values), values, side="right") / len(values)
        self._energy = 0.4 * rank("attack") + 0.4 * rank("lufs") + 0.2 * rank("bright")
        for track_id, value in zip(sounds, self._energy.tolist()):
            self.wire[track_id]["energy"] = round(value * 100)

    def like(self, seed: str) -> dict[str, float]:
        """How much every song sounds like `seed`: 1 the same, 0 or less nothing alike. Empty when it's unknown."""
        n = self._ids.get(seed)
        if n is None or self._vectors is None:
            return {}
        return dict(zip(self._ids, (self._vectors @ self._vectors[n]).tolist()))

    def affinity(self, seed: str) -> dict[str, float]:
        """0..1: how well every song follows `seed` by how it sounds and by its energy."""
        mine = self.energy(seed)
        if mine is None:
            return {}
        return {i: max(0.0, alike) * (1 - 0.5 * abs(self._energy[self._ids[i]] - mine)) for i, alike in self.like(seed).items()}

    def energy_at(self, share: float) -> float:
        """The energy that `share` of the songs don't reach."""
        import numpy as np
        return float(np.quantile(self._energy, share))

    def energy(self, track_id: str) -> Optional[float]:
        n = self._ids.get(track_id)
        return None if n is None or self._energy is None else float(self._energy[n])


def current() -> Library:
    global _library
    known = _library
    if known is not None and not _stale.is_set():
        return known
    with _lock:
        if _library is None or _stale.is_set():
            _stale.clear()
            with connect() as conn:
                rows = conn.execute("SELECT track_id, sound FROM v1_sound WHERE sound IS NOT NULL").fetchall()
            _library = Library({r["track_id"]: json.loads(r["sound"]) for r in rows})
        return _library


def forget() -> None:
    """The database changed under us (a backup was restored, a test)."""
    _stale.set()


# ---------------------------------------------------------------------------
# What is left to listen to
# ---------------------------------------------------------------------------

def _basis(path: str) -> Optional[str]:
    try:
        st = os.stat(path)
    except (OSError, ValueError):
        return None
    return hashlib.sha1(f"{VERSION}|{st.st_mtime_ns}|{st.st_size}".encode()).hexdigest()


def pending() -> list[tuple[str, str, str]]:
    """(id, path, basis) of the songs never listened to, or whose file changed. The newest first."""
    with nova_db.connect() as conn:
        rows = conn.execute("SELECT id, file_path FROM tracks ORDER BY added_at DESC, id").fetchall()
    with connect() as conn:
        known = dict(conn.execute("SELECT track_id, basis FROM v1_sound").fetchall())
    out = []
    for row in rows:
        path = row["file_path"] or ""
        if not os.path.realpath(path).startswith(config.MUSIC_ROOT):
            continue
        basis = _basis(path)
        if basis and known.get(row["id"]) != basis:
            out.append((row["id"], path, basis))
    return out


def _store(track_id: str, basis: str, sound: Optional[dict], error: Optional[str]) -> None:
    with connect() as conn:
        conn.execute("INSERT OR REPLACE INTO v1_sound(track_id,basis,sound,error,heard_at) VALUES (?,?,?,?,?)",
                     (track_id, basis, json.dumps(sound) if sound else None, error,
                      datetime.now(timezone.utc).isoformat()))


class Worker:
    """The process that listens. `ask` returns its answer, or raises OSError when it died or got stuck."""

    def __init__(self) -> None:
        env = {**os.environ, "OPENBLAS_NUM_THREADS": "1", "OMP_NUM_THREADS": "1"}
        self._process = subprocess.Popen(
            [sys.executable, str(WORKER)], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            text=True, env=env, preexec_fn=lambda: os.nice(19))  # noqa: PLW1509 - only lowers its priority

    def ask(self, track_id: str, path: str) -> dict:
        overdue = threading.Timer(ANSWER_TIMEOUT_S, self._process.kill)
        overdue.start()
        try:
            self._process.stdin.write(json.dumps({"id": track_id, "path": path}) + "\n")
            self._process.stdin.flush()
            line = self._process.stdout.readline()
        finally:
            overdue.cancel()
        if not line:
            raise OSError("the worker died")
        return json.loads(line)

    def close(self) -> None:
        self._process.kill()
        self._process.wait()
        self._process.stdin.close()
        self._process.stdout.close()


def _publish() -> None:
    """Songs carry this, so for the apps that keep a copy it is a change in the library."""
    _stale.set()
    current()
    with nova_db.connect() as conn:
        nova_db.bump_library_version(conn)


def listen_once() -> int:
    """Listens to everything pending; how many it heard."""
    songs = pending()
    if not songs:
        return 0
    _running.set()
    heard = 0
    worker: Optional[Worker] = None
    published = time.monotonic()
    try:
        for track_id, path, basis in songs:
            if lifecycle.is_stopping():
                break
            worker = worker or Worker()
            try:
                answer = worker.ask(track_id, path)
            except (OSError, ValueError) as e:
                if lifecycle.is_stopping():
                    break
                # This song, not the ones after it.
                log.warning("could not listen to track %s: %s", track_id, e)
                answer = {"error": type(e).__name__}
                worker.close()
                worker = None
            sound = answer.get("sound") or None
            _store(track_id, basis, sound, answer.get("error") or (None if sound else "silent"))
            heard += 1
            if time.monotonic() - published > PUBLISH_EVERY_S:
                _publish()
                published = time.monotonic()
    finally:
        if worker:
            worker.close()
        _running.clear()
        if not lifecycle.is_stopping():
            _publish()
    return heard


# ---------------------------------------------------------------------------
# Thread
# ---------------------------------------------------------------------------

def _pause(seconds: float) -> None:
    """Until the time is up, `refresh` wakes the thread or the server stops."""
    end = time.monotonic() + seconds
    while not _wake.is_set() and time.monotonic() < end:
        if lifecycle.stop_event.wait(min(1.0, max(end - time.monotonic(), 0))):
            return


def _run() -> None:
    seen: Optional[str] = None
    _pause(START_DELAY_S)
    while not lifecycle.is_stopping():
        try:
            version = nova_db.library_version()
            if _wake.is_set() or version != seen:
                _wake.clear()
                heard = listen_once()
                if heard:
                    log.info("listened to %d songs", heard)
                seen = version
        except Exception:  # noqa: BLE001 - try again later
            log.exception("listening to the library left for %d min", RETRY_S // 60)
            _pause(RETRY_S)
            continue
        _pause(CHECK_EVERY_S)


def start() -> None:
    global _thread
    if not config.SOUND_ANALYSIS or config._TESTING or not available() or (_thread and _thread.is_alive()):
        return
    _thread = threading.Thread(target=_run, name="sound", daemon=True)
    _thread.start()


def refresh() -> None:
    """Tries again the songs that failed."""
    with connect() as conn:
        conn.execute("DELETE FROM v1_sound WHERE sound IS NULL")
    _wake.set()


def status() -> dict:
    with nova_db.connect() as conn:
        tracks = {r["id"] for r in conn.execute("SELECT id FROM tracks")}
    with connect() as conn:
        rows = [r for r in conn.execute("SELECT track_id, error FROM v1_sound") if r["track_id"] in tracks]
    failed = sum(1 for r in rows if r["error"])
    return {"enabled": config.SOUND_ANALYSIS and available(), "tracks": len(tracks), "heard": len(rows) - failed,
            "failed": failed, "pending": len(pending()), "running": _running.is_set()}
