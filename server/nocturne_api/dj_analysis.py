"""BPM + musical key estimation (runs in the stems worker venv: numpy + librosa).

bpm: beat tracking on the isolated drums stem (cleaner than the full mix), folded into
     the DJ-friendly 70..175 range.
key: Krumhansl-Schmuckler profiles over the time-averaged CQT chroma of the full mix.
"""
from __future__ import annotations

import numpy as np

NOTES = ["C", "C#", "D", "D#", "E", "F", "F#", "G", "G#", "A", "A#", "B"]
_MAJOR = np.array([6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88])
_MINOR = np.array([6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17])


def fold_bpm(bpm: float, lo: float = 70.0, hi: float = 175.0) -> float:
    if bpm <= 0:
        return 0.0
    while bpm < lo:
        bpm *= 2
    while bpm >= hi:
        bpm /= 2
    return bpm


def key_from_chroma(chroma: np.ndarray) -> tuple[str, float]:
    """chroma: 12-vector (C..B). Returns ("A minor", confidence 0..1)."""
    c = np.asarray(chroma, dtype=float)
    best, best_r, second = ("C major", -2.0), -2.0, -2.0
    for mode, prof in (("major", _MAJOR), ("minor", _MINOR)):
        for tonic in range(12):
            r = float(np.corrcoef(c, np.roll(prof, tonic))[0, 1])
            if r > best_r:
                second, best_r, best = best_r, r, (f"{NOTES[tonic]} {mode}", r)
            elif r > second:
                second = r
    return best[0], float(max(0.0, min(1.0, (best_r - second) * 5 + 0.3))) if best_r > 0 else 0.0


def analyse(drums_mono: np.ndarray, mix_mono: np.ndarray, sr: int) -> dict:
    import librosa
    target = 22050
    d = librosa.resample(drums_mono.astype(np.float32), orig_sr=sr, target_sr=target)
    m = librosa.resample(mix_mono.astype(np.float32), orig_sr=sr, target_sr=target)
    out: dict = {}
    if np.abs(d).max() > 1e-4:
        tempo, _ = librosa.beat.beat_track(y=d, sr=target, start_bpm=120.0)
        t = float(np.atleast_1d(tempo)[0])
    else:
        t = 0.0
    if t <= 0:
        tempo, _ = librosa.beat.beat_track(y=m, sr=target, start_bpm=120.0)
        t = float(np.atleast_1d(tempo)[0])
    if t > 0:
        out["bpm"] = round(fold_bpm(t), 1)
    chroma = librosa.feature.chroma_cqt(y=m, sr=target, n_chroma=12).mean(axis=1)
    key, conf = key_from_chroma(chroma)
    out["key"] = key
    out["keyConfidence"] = round(conf, 2)
    return out
