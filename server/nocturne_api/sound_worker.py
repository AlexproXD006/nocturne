#!/usr/bin/env python3
"""
Listens to songs for sound.py, in a process of its own so that the server keeps answering meanwhile.

Reads one JSON line per song from stdin, {"id": ..., "path": ...}, and answers with one:
{"id": ..., "sound": {...}} or {"id": ..., "error": "..."}. Needs ffmpeg and numpy.
"""
from __future__ import annotations

import base64
import json
import os
import re
import subprocess
import sys

import numpy as np

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))

import dj_analysis  # noqa: E402
import rhythm  # noqa: E402

SR = 22050
MAX_SECONDS = 20 * 60
WIN, HOP = 2048, 1024
KEY_WIN = 8192             # at the rate of rhythm.py
MELS, COEFFS = 40, 20
LEVEL_S = 0.05            # one level every 50 ms
SILENCE_DB = -45.0        # below the loud parts of the song
OUTRO_DB = -9.0
SURE_TEMPO = 0.07          # right (or its half or double) nine times out of ten, against published tempos
MAX_OUTRO_S = 20.0
_SUMMARY = re.compile(r"I:\s+(-?[\d.]+|-?inf|nan) LUFS.*?Peak:\s+(-?[\d.]+|-?inf|nan) dBFS", re.S)


def decode(path: str) -> tuple[np.ndarray, float | None, float | None]:
    """Mono samples, integrated loudness (LUFS) and true peak (dBTP), in one pass over the file."""
    done = subprocess.run(
        ["ffmpeg", "-hide_banner", "-nostats", "-nostdin", "-i", path, "-t", str(MAX_SECONDS), "-filter_complex",
         f"[0:a:0]asplit[a][b];[a]ebur128=peak=true:framelog=quiet[loud];[b]aresample={SR},aformat=sample_fmts=flt:channel_layouts=mono[mono]",
         "-map", "[loud]", "-t", str(MAX_SECONDS), "-f", "null", "-", "-map", "[mono]", "-t", str(MAX_SECONDS), "-f", "f32le", "pipe:1"],
        capture_output=True, timeout=300, check=True)
    found = _SUMMARY.findall(done.stderr.decode(errors="replace"))
    lufs, peak = (float(v) for v in found[-1]) if found else (float("nan"), float("nan"))
    # -70 is what the meter says of silence.
    return (np.frombuffer(done.stdout, dtype=np.float32),
            lufs if np.isfinite(lufs) and lufs > -69 else None, peak if np.isfinite(peak) else None)


def _frames(x: np.ndarray, win: int, hop: int) -> np.ndarray:
    """Magnitudes, frames x bins."""
    n = 1 + (len(x) - win) // hop
    window = np.hanning(win).astype(np.float32)
    out = np.empty((n, win // 2 + 1), dtype=np.float32)
    size = max(1, 1_000_000 // win)     # a few MB at a time
    for a in range(0, n, size):
        b = min(n, a + size)
        index = np.arange(win)[None, :] + hop * np.arange(a, b)[:, None]
        out[a:b] = np.abs(np.fft.rfft(x[index] * window, axis=1))
    return out


def _mel_bank() -> np.ndarray:
    def mel(f):
        return 2595 * np.log10(1 + np.asarray(f) / 700)
    edges = 700 * (10 ** (np.linspace(mel(40), mel(SR / 2 - 100), MELS + 2) / 2595) - 1)
    freqs = np.fft.rfftfreq(WIN, 1 / SR)
    up = (freqs[None, :] - edges[:-2, None]) / (edges[1:-1] - edges[:-2])[:, None]
    down = (edges[2:, None] - freqs[None, :]) / (edges[2:] - edges[1:-1])[:, None]
    bank = np.maximum(0, np.minimum(up, down))
    return (bank / np.maximum(bank.sum(axis=1, keepdims=True), 1e-9)).astype(np.float32)


_BANK = _mel_bank()
_DCT = np.cos(np.pi / MELS * (np.arange(MELS) + 0.5)[None, :] * np.arange(1, COEFFS + 1)[:, None])


def timbre(mag: np.ndarray, loud: np.ndarray) -> np.ndarray:
    """How it sounds, whatever its volume: means and spreads of its cepstrum and of how it changes."""
    bands = mag[loud] @ _BANK.T
    mels = np.log10(np.maximum(bands, bands.mean() * 1e-3))
    ceps = mels @ _DCT.T
    return np.concatenate([ceps.mean(axis=0), ceps.std(axis=0), np.abs(np.diff(ceps, axis=0)).mean(axis=0)])


def chroma(mag: np.ndarray, low: float, high: float, root: bool) -> np.ndarray:
    """Weight of the twelve notes at every moment (C first), from the peaks of the spectrum between two frequencies."""
    a, b, c = mag[:, :-2], mag[:, 1:-1], mag[:, 2:]
    curve = a - 2 * b + c
    offset = np.clip(0.5 * (a - c) / np.where(np.abs(curve) < 1e-9, 1, curve), -0.5, 0.5)
    freq = (np.arange(1, mag.shape[1] - 1) + offset) * rhythm.SR / KEY_WIN
    peaks = (b > a) & (b >= c) & (freq >= low) & (freq <= high) & (b > mag.max(axis=1, keepdims=True) * 0.02)
    when, where = np.nonzero(peaks)
    out = np.zeros((len(mag), 12))
    if not len(when):
        return out
    pitch = 12 * np.log2(freq[when, where] / 440.0) + 69
    weight = np.sqrt(b[when, where]) if root else b[when, where]
    # Not everything is tuned to 440 Hz.
    tuning = np.angle(np.sum(weight * np.exp(2j * np.pi * (pitch - np.round(pitch))))) / (2 * np.pi)
    np.add.at(out, (when, np.round(pitch - tuning).astype(int) % 12), weight)
    return out / np.maximum(out.sum(axis=1, keepdims=True), 1e-9)     # every moment counts the same


def key_of(x: np.ndarray) -> tuple[str, bool]:
    """The key, and whether both halves of the song agree on it or on a neighbouring one."""
    mag = _frames(x, KEY_WIN, KEY_WIN // 2)
    notes = chroma(mag, 130, 1500, True) + 0.5 * chroma(mag, 40, 260, False)
    half = len(notes) // 2
    whole, first, second = (dj_analysis.key_from_chroma(n.mean(axis=0) + 1e-9)[0] for n in (notes, notes[:half], notes[half:]))
    return whole, _near(first, second)


def _near(a: str, b: str) -> bool:
    """The same key, its relative or a fifth away: one step at most in the wheel DJs use."""
    def place(key: str) -> tuple[int, bool]:
        note, mode = key.split()
        minor = mode == "minor"
        return (dj_analysis.NOTES.index(note) + (3 if minor else 0)) * 7 % 12, minor
    (na, ma), (nb, mb) = place(a), place(b)
    return na == nb or (ma == mb and (na - nb) % 12 in (1, 11))


def edges(x: np.ndarray) -> tuple[int, int, int]:
    """Where the song really starts and ends, and where its ending begins (ms)."""
    size = int(SR * LEVEL_S)
    n = len(x) // size
    level = 20 * np.log10(np.maximum(np.sqrt(np.mean(x[:n * size].reshape(n, size) ** 2, axis=1)), 1e-7))
    top = np.percentile(level, 90)
    heard = np.flatnonzero(level > top + SILENCE_DB)
    first, last = int(heard[0]), int(heard[-1]) + 1
    second = int(1 / LEVEL_S)
    smooth = np.convolve(level, np.ones(second) / second, mode="same")
    strong = np.flatnonzero(smooth[:last] > top + OUTRO_DB)
    outro = max(int(strong[-1]) + 1 if len(strong) else last, last - int(MAX_OUTRO_S / LEVEL_S))
    return tuple(int(v * LEVEL_S * 1000) for v in (first, last, min(outro, last)))


def listen(path: str) -> dict:
    x, lufs, peak = decode(path)
    if len(x) < SR * 3 or lufs is None:
        return {}                                   # silence, or too short to say anything
    out: dict = {"lufs": round(lufs, 1), "peak": round(peak, 1) if peak is not None else None}
    out["start"], out["end"], out["outro"] = edges(x)

    mag = _frames(x, WIN, HOP)
    power = (mag ** 2).sum(axis=1)
    loud = power > np.percentile(power, 90) * 1e-4
    vector = timbre(mag, loud)
    freqs = np.fft.rfftfreq(WIN, 1 / SR)
    centre = (mag[loud] @ freqs) / np.maximum(mag[loud].sum(axis=1), 1e-9)
    logm = np.log1p(10 * mag / (np.percentile(mag, 99) or 1.0))
    out["bright"] = round(float(np.median(centre)))
    out["attack"] = round(float(np.maximum(0, np.diff(logm, axis=0)).mean()) * 1000, 2)
    out["vector"] = base64.b64encode(vector.astype("<f2").tobytes()).decode()

    # Notes and beats want 8 kHz.
    want = int(len(x) * rhythm.SR / SR)
    low = np.fft.irfft(np.fft.rfft(x)[:want // 2 + 1], want).astype(np.float32) * (want / len(x))
    out["key"], out["keySure"] = key_of(low)
    pulse = rhythm.analyze(low)
    if pulse["bpm"]:
        out["bpm"], out["bpmSure"] = pulse["bpm"], pulse["sure"] >= SURE_TEMPO
        out["beatIn"], out["beatOut"] = pulse["beats"][0], pulse["beats"][-1]
    return out


def main() -> None:
    for line in sys.stdin:
        job = json.loads(line)
        try:
            answer = {"id": job["id"], "sound": listen(job["path"])}
        except Exception as e:  # noqa: BLE001 - one odd file must not stop the others
            answer = {"id": job["id"], "error": type(e).__name__}
        print(json.dumps(answer), flush=True)


if __name__ == "__main__":
    main()
