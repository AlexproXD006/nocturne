"""Stem separation: jobs, storage, cache, LRU eviction, DJ metadata, ZIP streaming.

The heavy lifting (Demucs on the GPU) happens in ``stems_worker.py``, a subprocess run by
the dedicated stems venv (``config.STEMS_PYTHON``). This module only orchestrates it:

* one worker thread processes jobs strictly one at a time (single GPU);
* a job is a ``v1_jobs`` row (kind ``stems``, source ``<trackId>:<model>``) so it shows up in
  Admin -> Tareas; progress/cancel/timeout are handled here;
* a finished separation is stored under ``<STEMS_DIR>/<trackId>/<model>/*.flac`` and recorded in
  ``v1_stems``; it is shared by every user (cache key = track + model).
"""
from __future__ import annotations

import json
import logging
import os
import queue
import re
import secrets
import shutil
import signal
import subprocess
import threading
import time
import zipfile
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Callable, Iterator, Optional

from . import config
from .db import connect

logger = logging.getLogger("nocturne.stems")

KIND = "stems"
STEM_NAMES = ("vocals", "drums", "bass", "other")          # the four mixer stems
ALL_NAMES = STEM_NAMES + ("instrumental",)                  # files on disk (acapella == vocals)
ALIASES = {"acapella": "vocals", "a_cappella": "vocals"}
KARAOKE_MODEL = "melband_karaoke"                           # vocals + instrumental, RoFormer only
KARAOKE_NAMES = ("vocals", "instrumental")
FORMATS = ("flac", "wav", "mp3")
# Free GPU memory to wait for before loading a model (the card is shared with other machines).
VRAM_NEEDED_MB: dict[str, int] = {}           # per model, when one needs more (both peak at about 2.1 GB)
VRAM_NEEDED_DEFAULT_MB = 3000
VRAM_WAIT_S = 600
_MIME = {"flac": "audio/flac", "wav": "audio/wav", "mp3": "audio/mpeg"}

WORKER_SCRIPT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "stems_worker.py")


# ── small helpers ────────────────────────────────────────────────────────────

def _now() -> str:
    return datetime.now(timezone.utc).isoformat()


def _parse(ts: Optional[str]) -> Optional[datetime]:
    if not ts:
        return None
    try:
        d = datetime.fromisoformat(ts.replace("Z", "+00:00"))
    except ValueError:
        return None
    return d if d.tzinfo else d.replace(tzinfo=timezone.utc)


_SAFE_ID = re.compile(r"^[A-Za-z0-9._-]{1,128}$")


def safe_id(value: str) -> bool:
    return bool(_SAFE_ID.match(value)) and value not in (".", "..")


def sep_dir(track_id: str, model: Optional[str] = None) -> Path:
    base = Path(config.STEMS_DIR) / track_id
    return base / (model or config.STEMS_MODEL)


def names_for(model: Optional[str]) -> tuple[str, ...]:
    """Files a separation of `model` consists of."""
    return KARAOKE_NAMES if model == KARAOKE_MODEL else ALL_NAMES


def karaoke_available() -> bool:
    """The fast two-stem model is used when the default model already relies on the RoFormer."""
    return config.STEMS_MODEL == "melband_htdemucs" and os.path.isfile(config.STEMS_ROFORMER_PYTHON)


def model_for(track_id: str, mode: Optional[str]) -> str:
    """Model that answers a request: karaoke takes a finished (or running) full separation if there is one."""
    full = config.STEMS_MODEL
    if mode != "karaoke" or not karaoke_available() or get_ready(track_id, full):
        return full
    if not get_ready(track_id, KARAOKE_MODEL) and not active_job(track_id, KARAOKE_MODEL) and active_job(track_id, full):
        return full
    return KARAOKE_MODEL


def free_vram_mb() -> Optional[int]:
    exe = shutil.which("nvidia-smi")
    if not exe:
        return None
    try:
        out = subprocess.run([exe, "--query-gpu=memory.free", "--format=csv,noheader,nounits"], capture_output=True, text=True, timeout=5)
        return int(out.stdout.split()[0]) if out.returncode == 0 else None
    except (OSError, ValueError, IndexError, subprocess.SubprocessError):
        return None


def wait_for_vram(model: str, *, cancelled: Callable[[], bool], on_wait: Callable[[], None],
                  sleep: Callable[[float], None] = time.sleep) -> None:
    """Returns once the card has room (or there is no card to ask). Raises when it stays busy."""
    need, waited, told = VRAM_NEEDED_MB.get(model, VRAM_NEEDED_DEFAULT_MB), 0.0, False
    while True:
        free = free_vram_mb()
        if free is None or free >= need:
            return
        if cancelled():
            raise Cancelled()
        if waited >= VRAM_WAIT_S:
            raise RuntimeError("the GPU is busy, try again later")
        if not told:
            told = True
            on_wait()
        sleep(5)
        waited += 5


def source_key(track_id: str, model: str) -> str:
    return f"{track_id}:{model}"


# ── capabilities ─────────────────────────────────────────────────────────────

def available() -> bool:
    """True when the separation engine (stems venv + worker) is installed."""
    return os.path.isfile(config.STEMS_PYTHON) and os.path.isfile(WORKER_SCRIPT)


_gpu_cache: tuple[float, bool] = (0.0, False)


def gpu_available() -> bool:
    global _gpu_cache
    if time.monotonic() - _gpu_cache[0] < 60:
        return _gpu_cache[1]
    ok = False
    exe = shutil.which("nvidia-smi")
    if exe:
        try:
            ok = subprocess.run([exe, "-L"], capture_output=True, timeout=5).returncode == 0
        except Exception:
            ok = False
    _gpu_cache = (time.monotonic(), ok)
    return ok


# ── DJ metadata (BPM / key) ──────────────────────────────────────────────────

_CAMELOT_MAJOR = {"C": 8, "G": 9, "D": 10, "A": 11, "E": 12, "B": 1, "F#": 2, "C#": 3,
                  "G#": 4, "D#": 5, "A#": 6, "F": 7}
_CAMELOT_MINOR = {"A": 8, "E": 9, "B": 10, "F#": 11, "C#": 12, "G#": 1, "D#": 2,
                  "A#": 3, "F": 4, "C": 5, "G": 6, "D": 7}
_FLATS = {"DB": "C#", "EB": "D#", "GB": "F#", "AB": "G#", "BB": "A#", "CB": "B", "FB": "E"}
_KEY_RE = re.compile(r"^\s*([A-Ga-g])\s*([#b♯♭]?)\s*(major|minor|maj|min|m)?\s*$", re.I)


def parse_key(text: str) -> Optional[tuple[str, str]]:
    """'A minor', 'Am', 'F# major', 'Db', 'C#m' -> ('A', 'minor') (sharps only); None if invalid."""
    m = _KEY_RE.match(text or "")
    if not m:
        return None
    note = m.group(1).upper()
    acc = {"♯": "#", "♭": "b"}.get(m.group(2), m.group(2))
    if acc == "#":
        note += "#"
    elif acc.lower() == "b":
        note = _FLATS.get(note + "B", "")
    if note not in _CAMELOT_MAJOR:
        return None
    mode = "minor" if (m.group(3) or "").lower() in ("minor", "min", "m") else "major"
    return note, mode


def camelot(key: Optional[str]) -> Optional[str]:
    p = parse_key(key or "")
    if not p:
        return None
    note, mode = p
    return f"{_CAMELOT_MINOR[note]}A" if mode == "minor" else f"{_CAMELOT_MAJOR[note]}B"


def normalize_key(key: Optional[str]) -> Optional[str]:
    p = parse_key(key or "")
    return f"{p[0]} {p[1]}" if p else None


def save_dj(track_id: str, bpm, key, confidence=None) -> Optional[dict]:
    try:
        bpm_v = float(bpm) if bpm is not None else None
    except (TypeError, ValueError):
        bpm_v = None
    if bpm_v is not None and not (20.0 <= bpm_v <= 300.0):
        bpm_v = None
    key_n = normalize_key(key)
    if bpm_v is None and key_n is None:
        return None
    with connect() as c:
        c.execute(
            """INSERT INTO v1_track_dj(track_id,bpm,key,camelot,confidence,analyzed_at) VALUES (?,?,?,?,?,?)
               ON CONFLICT(track_id) DO UPDATE SET bpm=excluded.bpm, key=excluded.key,
               camelot=excluded.camelot, confidence=excluded.confidence, analyzed_at=excluded.analyzed_at""",
            (track_id, bpm_v, key_n, camelot(key_n), confidence, _now()),
        )
    return get_dj(track_id)


def get_dj(track_id: str) -> Optional[dict]:
    with connect() as c:
        r = c.execute("SELECT bpm,key,camelot FROM v1_track_dj WHERE track_id=?", (track_id,)).fetchone()
    if not r:
        return None
    return {"bpm": r["bpm"], "key": r["key"], "camelot": r["camelot"]}


# ── storage / cache ──────────────────────────────────────────────────────────

def _files_complete(d: Path, model: Optional[str] = None) -> bool:
    return all((d / f"{n}.flac").is_file() for n in names_for(model))


def dir_size(d: Path) -> int:
    total = 0
    for root, _dirs, files in os.walk(d):
        for f in files:
            try:
                total += os.path.getsize(os.path.join(root, f))
            except OSError:
                pass
    return total


def get_ready(track_id: str, model: Optional[str] = None) -> Optional[dict]:
    model = model or config.STEMS_MODEL
    with connect() as c:
        r = c.execute("SELECT * FROM v1_stems WHERE track_id=? AND model=?", (track_id, model)).fetchone()
    if not r:
        return None
    if not _files_complete(sep_dir(track_id, model), model):
        with connect() as c:                       # files vanished (manual delete): forget the row
            c.execute("DELETE FROM v1_stems WHERE track_id=? AND model=?", (track_id, model))
        return None
    return dict(r)


_touch_at: dict[tuple[str, str], float] = {}


def touch(track_id: str, model: str) -> None:
    """LRU bookkeeping (at most once a minute per separation)."""
    k = (track_id, model)
    if time.monotonic() - _touch_at.get(k, 0) < 60:
        return
    _touch_at[k] = time.monotonic()
    with connect() as c:
        c.execute("UPDATE v1_stems SET last_used_at=? WHERE track_id=? AND model=?", (_now(), track_id, model))


def resolve_file(track_id: str, model: str, name: str, fmt: str = "flac") -> Optional[Path]:
    """Path of a stem in the requested format (wav/mp3 are transcoded once and cached)."""
    name = ALIASES.get(name, name)
    if name not in ALL_NAMES or fmt not in FORMATS or not safe_id(track_id) or not safe_id(model):
        return None
    d = sep_dir(track_id, model)
    src = d / f"{name}.flac"
    if not src.is_file():
        return None
    if fmt == "flac":
        return src
    out = d / "cache" / f"{name}.{fmt}"
    if out.is_file():
        return out
    with _convert_lock:
        if out.is_file():
            return out
        out.parent.mkdir(parents=True, exist_ok=True)
        tmp = out.with_name(f".{out.name}.{secrets.token_hex(4)}.tmp")
        cmd = ["ffmpeg", "-v", "error", "-nostdin", "-y", "-i", str(src), "-vn"]
        cmd += ["-c:a", "libmp3lame", "-b:a", "320k", "-f", "mp3"] if fmt == "mp3" else ["-c:a", "pcm_s16le", "-f", "wav"]
        cmd.append(str(tmp))
        try:
            p = subprocess.run(cmd, capture_output=True, timeout=300)
            if p.returncode != 0:
                logger.warning("stems: ffmpeg %s failed: %s", fmt, p.stderr[-200:])
                tmp.unlink(missing_ok=True)
                return None
            os.replace(tmp, out)
        except Exception:
            tmp.unlink(missing_ok=True)
            return None
    return out


_convert_lock = threading.Lock()


# ── one file with the four stems ─────────────────────────────────────────────
# 8 discrete channels (vocals, drums, bass, other; left + right each) in a single Opus stream: a player that
# splits the channels gets a mixer whose parts cannot drift apart, for about 12 MB a song.

MIX = "mix"


def _encode_mix(folder: Path) -> Optional[Path]:
    out = folder / "cache" / "mix.webm"
    if out.is_file():
        return out
    if not all((folder / f"{n}.flac").is_file() for n in STEM_NAMES):
        return None
    out.parent.mkdir(parents=True, exist_ok=True)
    tmp = out.with_name(f".mix.{secrets.token_hex(4)}.tmp")
    cmd = ["ffmpeg", "-v", "error", "-nostdin", "-y"]
    for n in STEM_NAMES:
        cmd += ["-i", str(folder / f"{n}.flac")]
    cmd += ["-filter_complex", "[0][1][2][3]amerge=inputs=4,aresample=48000[a]", "-map", "[a]", "-c:a", "libopus",
            "-mapping_family", "255", "-b:a", "448k", "-f", "webm", str(tmp)]
    try:
        p = subprocess.run(cmd, capture_output=True, timeout=300)
        if p.returncode == 0:
            os.replace(tmp, out)
            return out
        logger.warning("stems: mix encode failed: %s", p.stderr[-200:])
    except (OSError, subprocess.SubprocessError) as e:
        logger.warning("stems: mix encode failed: %s", type(e).__name__)
    tmp.unlink(missing_ok=True)
    return None


def resolve_mix(track_id: str, model: str) -> Optional[Path]:
    if not safe_id(track_id) or not safe_id(model):
        return None
    with _convert_lock:
        return _encode_mix(sep_dir(track_id, model))


def media_type(fmt: str) -> str:
    return _MIME.get(fmt, "application/octet-stream")


def safe_filename(text: str) -> str:
    t = re.sub(r'[\\/:*?"<>|\x00-\x1f]', "_", text or "").strip(" .")
    return t[:150] or "stems"


def display_name(track_id: str) -> str:
    """'Artist - Title' for download names."""
    try:
        import database as nova_db
        r = nova_db.get_track(track_id) or {}
    except Exception:
        r = {}
    artist = (r.get("artist") or "").split(";")[0].strip()
    title = (r.get("title") or "").strip()
    base = f"{artist} - {title}" if artist and title else (title or artist or track_id)
    return safe_filename(base)


# ── LRU eviction ─────────────────────────────────────────────────────────────

def usage() -> dict:
    root = Path(config.STEMS_DIR)
    used = dir_size(root) if root.is_dir() else 0
    with connect() as c:
        rows = c.execute("SELECT * FROM v1_stems ORDER BY last_used_at DESC").fetchall()
    items = []
    for r in rows:
        items.append({
            "trackId": r["track_id"], "model": r["model"],
            "sizeBytes": dir_size(sep_dir(r["track_id"], r["model"])),
            "createdAt": r["created_at"], "lastUsedAt": r["last_used_at"], "device": r["device"],
        })
    return {"usedBytes": used, "maxBytes": int(config.STEMS_MAX_GB * 1024 ** 3),
            "count": len(items), "items": items}


def delete_separation(track_id: str, model: Optional[str] = None) -> int:
    """Remove stored stems (one model or all). Returns how many separations were removed."""
    n = 0
    with connect() as c:
        if model:
            rows = c.execute("SELECT model FROM v1_stems WHERE track_id=? AND model=?", (track_id, model)).fetchall()
        else:
            rows = c.execute("SELECT model FROM v1_stems WHERE track_id=?", (track_id,)).fetchall()
        for r in rows:
            c.execute("DELETE FROM v1_stems WHERE track_id=? AND model=?", (track_id, r["model"]))
            n += 1
    if safe_id(track_id):
        if model and safe_id(model):
            shutil.rmtree(sep_dir(track_id, model), ignore_errors=True)
        elif not model:
            shutil.rmtree(Path(config.STEMS_DIR) / track_id, ignore_errors=True)
        parent = Path(config.STEMS_DIR) / track_id
        try:
            parent.rmdir()                       # only succeeds when empty
        except OSError:
            pass
    return n


def evict(max_bytes: Optional[int] = None, keep: Optional[tuple[str, str]] = None) -> list[tuple[str, str]]:
    """Delete least-recently-used separations until the store fits in ``max_bytes``."""
    limit = int(config.STEMS_MAX_GB * 1024 ** 3) if max_bytes is None else int(max_bytes)
    root = Path(config.STEMS_DIR)
    if not root.is_dir():
        return []
    used = dir_size(root)
    removed: list[tuple[str, str]] = []
    if used <= limit:
        return removed
    with connect() as c:
        rows = c.execute("SELECT track_id, model FROM v1_stems ORDER BY last_used_at ASC").fetchall()
    for r in rows:
        if used <= limit:
            break
        key = (r["track_id"], r["model"])
        if keep and key == tuple(keep):
            continue
        size = dir_size(sep_dir(*key))
        delete_separation(key[0], key[1])
        used -= size
        removed.append(key)
        logger.info("stems: evicted %s/%s (%d MB)", key[0], key[1], size // 1048576)
    return removed


# ── rate limit ───────────────────────────────────────────────────────────────

def check_rate_limit(account: dict) -> Optional[int]:
    """Seconds to wait if the user hit the daily limit (admins are unlimited), else None."""
    if account.get("role") == "admin" or config.STEMS_DAILY_LIMIT <= 0:
        return None
    since = (datetime.now(timezone.utc) - timedelta(hours=24)).isoformat()
    with connect() as c:
        rows = c.execute(
            "SELECT created_at FROM v1_stems_usage WHERE user_id=? AND created_at>? ORDER BY created_at ASC",
            (account["id"], since),
        ).fetchall()
    if len(rows) < config.STEMS_DAILY_LIMIT:
        return None
    oldest = _parse(rows[0]["created_at"]) or datetime.now(timezone.utc)
    wait = (oldest + timedelta(hours=24) - datetime.now(timezone.utc)).total_seconds()
    return max(1, int(wait) + 1)


def remaining_quota(account: dict) -> Optional[int]:
    if account.get("role") == "admin" or config.STEMS_DAILY_LIMIT <= 0:
        return None
    since = (datetime.now(timezone.utc) - timedelta(hours=24)).isoformat()
    with connect() as c:
        n = c.execute("SELECT COUNT(*) FROM v1_stems_usage WHERE user_id=? AND created_at>?",
                      (account["id"], since)).fetchone()[0]
    return max(0, config.STEMS_DAILY_LIMIT - n)


# ── jobs ─────────────────────────────────────────────────────────────────────

def _latest_job(track_id: str, model: str) -> Optional[dict]:
    with connect() as c:
        r = c.execute("SELECT * FROM v1_jobs WHERE kind=? AND source=? ORDER BY created_at DESC LIMIT 1",
                      (KIND, source_key(track_id, model))).fetchone()
    return dict(r) if r else None


def active_job(track_id: str, model: str) -> Optional[dict]:
    j = _latest_job(track_id, model)
    return j if j and j["status"] in ("queued", "running") else None


def status_wire(track_id: str, model: Optional[str] = None, *, sign: Optional[Callable[[str], str]] = None,
                touch_lru: bool = True) -> dict:
    """The GET /tracks/{id}/stems payload."""
    model = model or config.STEMS_MODEL
    ready = get_ready(track_id, model)
    dj = get_dj(track_id)
    out: dict = {"status": "none", "progress": 0, "model": model, "stems": [], "createdAt": None,
                 "dj": dj, "jobId": None, "error": None}
    if ready:
        if touch_lru:
            touch(track_id, model)
        d = sep_dir(track_id, model)
        stems = []
        for n in names_for(model):
            stems.append({"name": n, "format": "flac", "size": (d / f"{n}.flac").stat().st_size,
                          "url": sign(n) if sign else None})
        out.update(status="ready", progress=100, stems=stems, createdAt=ready["created_at"])
        return out
    job = _latest_job(track_id, model)
    if job:
        st = job["status"]
        out.update(jobId=job["id"], createdAt=job["created_at"], progress=int(job["progress"] or 0))
        if st in ("queued", "running"):
            out["status"] = st
        elif st in ("failed", "cancelled"):
            out.update(status="failed", error=job["error"] or ("cancelled" if st == "cancelled" else "failed"))
        elif st == "done":      # job finished but files were evicted/removed
            out.update(status="none", progress=0, jobId=None, createdAt=None)
    return out


def enqueue(track_id: str, account: dict, model: Optional[str] = None, title: str = "") -> tuple[dict, bool]:
    """Create (or reuse) the job. Returns (job_row, created)."""
    model = model or config.STEMS_MODEL
    act = active_job(track_id, model)
    if act:
        return act, False
    job_id = "job_" + secrets.token_hex(10)
    now = _now()
    with connect() as c:
        c.execute(
            "INSERT INTO v1_jobs(id,kind,source,title,status,progress,created_at,created_by,track_ids) "
            "VALUES(?,?,?,?,?,?,?,?,?)",
            (job_id, KIND, source_key(track_id, model), f"Stems: {title or track_id}", "queued", 0, now,
             account.get("id"), json.dumps([track_id])),
        )
        c.execute("INSERT INTO v1_stems_usage(user_id,track_id,created_at) VALUES(?,?,?)",
                  (account.get("id") or "", track_id, now))
    _queue.put(job_id)
    _ensure_thread()
    return {"id": job_id, "status": "queued", "created_at": now}, True


_queue: "queue.Queue[str]" = queue.Queue()
_thread: Optional[threading.Thread] = None
_thread_lock = threading.Lock()


def _ensure_thread() -> None:
    global _thread
    with _thread_lock:
        if _thread is None or not _thread.is_alive():
            _thread = threading.Thread(target=_worker_loop, name="stems-worker", daemon=True)
            _thread.start()


def _worker_loop() -> None:
    while True:
        try:
            job_id = _queue.get(timeout=3600)
        except queue.Empty:
            continue
        try:
            process_job(job_id)
        except Exception:                     # never let the loop die
            logger.exception("stems: unexpected error in job %s", job_id)


def _job_status(job_id: str) -> Optional[str]:
    with connect() as c:
        r = c.execute("SELECT status FROM v1_jobs WHERE id=?", (job_id,)).fetchone()
    return r["status"] if r else None


def _set_job(job_id: str, **cols) -> None:
    sets = ",".join(f"{k}=?" for k in cols)
    with connect() as c:
        c.execute(f"UPDATE v1_jobs SET {sets} WHERE id=?", (*cols.values(), job_id))


class Cancelled(Exception):
    pass


def run_worker(input_path: str, outdir: str, model: str, *, cancelled: Callable[[], bool],
               on_progress: Callable[[float, str], None], timeout: float,
               vocals_from: Optional[tuple[str, float]] = None) -> dict:
    """Run stems_worker.py in the stems venv and return its RESULT dict."""
    cmd = [config.STEMS_PYTHON, WORKER_SCRIPT, "--input", input_path, "--outdir", outdir,
           "--model", model, "--models-dir", config.STEMS_MODELS_DIR]
    if model in ("melband_htdemucs", KARAOKE_MODEL):
        cmd += ["--roformer-python", config.STEMS_ROFORMER_PYTHON]
    if vocals_from:
        cmd += ["--vocals-from", vocals_from[0], "--vocals-gain", repr(vocals_from[1])]
    env = dict(os.environ, PYTHONUNBUFFERED="1", OMP_NUM_THREADS="4", HF_HOME=os.path.join(config.STEMS_MODELS_DIR, "huggingface"),
               HF_HUB_DISABLE_TELEMETRY="1")
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
                            env=env, start_new_session=True)
    err_tail: list[str] = []

    def _drain():
        for line in proc.stderr:                       # type: ignore[union-attr]
            line = line.rstrip()
            if line:
                err_tail.append(line)
                del err_tail[:-30]
    threading.Thread(target=_drain, daemon=True).start()
    state = {"reason": None}
    t0 = time.monotonic()

    def _kill(reason: str):
        state["reason"] = reason
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except Exception:
            proc.kill()

    def _watch():
        while proc.poll() is None:
            if time.monotonic() - t0 > timeout:
                return _kill("timeout")
            if cancelled():
                return _kill("cancelled")
            time.sleep(1.0)
    threading.Thread(target=_watch, daemon=True).start()

    result: Optional[dict] = None
    stage = ""
    for line in proc.stdout:                           # type: ignore[union-attr]
        line = line.strip()
        if line.startswith("PROGRESS "):
            try:
                on_progress(float(line[9:]), stage)
            except ValueError:
                pass
        elif line.startswith("STATUS "):
            stage = line[7:]
            on_progress(-1, stage)
        elif line.startswith("RESULT "):
            try:
                result = json.loads(line[7:])
            except ValueError:
                result = None
    rc = proc.wait()
    if state["reason"] == "cancelled":
        raise Cancelled()
    if state["reason"] == "timeout":
        raise RuntimeError(f"timeout after {int(timeout)}s")
    if rc != 0 or result is None:
        msg = next((l for l in reversed(err_tail) if l.startswith("ERROR")), None) or (err_tail[-1] if err_tail else f"exit {rc}")
        raise RuntimeError(msg[:300])
    return result


# Replaceable in tests.
separator: Callable[..., dict] = run_worker


def process_job(job_id: str) -> None:
    with connect() as c:
        row = c.execute("SELECT * FROM v1_jobs WHERE id=?", (job_id,)).fetchone()
    if not row or row["status"] != "queued":
        return                                         # cancelled while waiting
    track_id, model = row["source"].rsplit(":", 1)
    _set_job(job_id, status="running", progress=1, message="starting")
    final = sep_dir(track_id, model)
    tmp = final.with_name(f"{model}.tmp-{secrets.token_hex(4)}")
    try:
        import database as nova_db
        t = nova_db.get_track(track_id)
        path = (t or {}).get("file_path") or ""
        if not t or not os.path.exists(path):
            raise RuntimeError("audio file not found")
        tmp.mkdir(parents=True, exist_ok=True)
        last = {"p": 0.0, "t": 0.0}

        def on_progress(p: float, stage: str) -> None:
            now = time.monotonic()
            if p < 0:
                _set_job(job_id, message=stage)
                return
            if p - last["p"] >= 1 and now - last["t"] >= 1.0 or p >= 100:
                last.update(p=p, t=now)
                _set_job(job_id, progress=min(99.0, p), message=stage or None)

        def cancelled() -> bool:
            return _job_status(job_id) == "cancelled"

        # A finished karaoke separation already holds the RoFormer's vocals: do not compute them twice.
        kar = get_ready(track_id, KARAOKE_MODEL) if model == "melband_htdemucs" else None
        extra = {"vocals_from": (str(sep_dir(track_id, KARAOKE_MODEL)), float(kar["gain"] or 1.0))} if kar else {}
        wait_for_vram(model, cancelled=cancelled, on_wait=lambda: _set_job(job_id, message="waiting for the GPU"))
        res = separator(path, str(tmp), model, cancelled=cancelled,
                        on_progress=on_progress, timeout=float(config.STEMS_TIMEOUT_S), **extra)
        if not _files_complete(tmp, model):
            raise RuntimeError("worker produced no stems")
        if model != KARAOKE_MODEL:
            _set_job(job_id, message="encoding the mix")
            _encode_mix(tmp)                          # best effort: made on demand if it fails here
        if final.exists():
            shutil.rmtree(final, ignore_errors=True)
        final.parent.mkdir(parents=True, exist_ok=True)
        os.replace(tmp, final)
        now = _now()
        with connect() as c:
            c.execute(
                """INSERT OR REPLACE INTO v1_stems(track_id,model,size_bytes,duration,device,gain,created_at,created_by,last_used_at)
                   VALUES (?,?,?,?,?,?,?,?,?)""",
                (track_id, model, dir_size(final), res.get("duration"), res.get("device"),
                 float(res.get("gain") or 1.0), now, row["created_by"], now),
            )
        save_dj(track_id, res.get("bpm"), res.get("key"), res.get("keyConfidence"))
        if _job_status(job_id) == "cancelled":
            delete_separation(track_id, model)
            return
        _set_job(job_id, status="done", progress=100, message=res.get("device"), finished_at=now,
                 error=None)
        try:
            evict(keep=(track_id, model))
        except Exception:
            logger.exception("stems: eviction failed")
    except Cancelled:
        shutil.rmtree(tmp, ignore_errors=True)
        _set_job(job_id, status="cancelled", finished_at=_now(), error="cancelled")
    except Exception as exc:
        shutil.rmtree(tmp, ignore_errors=True)
        logger.warning("stems: job %s failed: %s", job_id, exc)
        if _job_status(job_id) != "cancelled":
            _set_job(job_id, status="failed", finished_at=_now(), error=str(exc)[:300])


# ── ZIP streaming ────────────────────────────────────────────────────────────

class _Sink:
    """Unseekable write target for zipfile that collects bytes to be yielded."""

    def __init__(self) -> None:
        self.chunks: list[bytes] = []
        self.pos = 0

    def write(self, b) -> int:
        self.chunks.append(bytes(b))
        self.pos += len(b)
        return len(b)

    def tell(self) -> int:
        return self.pos

    def flush(self) -> None:
        pass

    def drain(self) -> bytes:
        data = b"".join(self.chunks)
        self.chunks = []
        return data


def zip_stream(track_id: str, model: str, fmt: str, readme: str = "") -> Iterator[bytes]:
    """Generate a ZIP of the stems (stored, no recompression of audio)."""
    sink = _Sink()
    base = display_name(track_id)
    files = []
    for n in names_for(model):
        p = resolve_file(track_id, model, n, fmt)
        if p is None:
            raise FileNotFoundError(n)
        files.append((n, p))
    zf = zipfile.ZipFile(sink, "w", zipfile.ZIP_STORED, allowZip64=True)  # type: ignore[arg-type]
    for n, p in files:
        arc = f"{base} ({n}).{fmt}"
        with zf.open(zipfile.ZipInfo(arc, time.localtime(p.stat().st_mtime)[:6]), "w", force_zip64=True) as dst, \
                open(p, "rb") as src:
            while True:
                buf = src.read(256 * 1024)
                if not buf:
                    break
                dst.write(buf)
                data = sink.drain()
                if data:
                    yield data
        data = sink.drain()
        if data:
            yield data
    if readme:
        zf.writestr("info.txt", readme)
    zf.close()
    data = sink.drain()
    if data:
        yield data
