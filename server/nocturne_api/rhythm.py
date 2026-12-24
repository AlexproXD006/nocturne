"""
Beats and bass of a song out of its samples: numpy only, so that pulse.py uses it inside the server and
sound_worker.py outside.
"""
from __future__ import annotations

import base64

SR = 8000
HOP = 160           # 20 ms
WIN = 1024
HZ = SR // HOP      # 50 frames per second


def _spectrogram(x):
    """Magnitudes (frames x bins); frame i is centred on i * HOP samples."""
    import numpy as np
    pad = np.pad(x, (WIN // 2, WIN // 2))
    n = 1 + (len(pad) - WIN) // HOP
    win = np.hanning(WIN).astype(np.float32)
    out = np.empty((n, WIN // 2 + 1), dtype=np.float32)
    for a in range(0, n, 2000):
        b = min(n, a + 2000)
        idx = np.arange(WIN)[None, :] + HOP * np.arange(a, b)[:, None]
        out[a:b] = np.abs(np.fft.rfft(pad[idx] * win, axis=1))
    return out


def _local(onset):
    """Onsets over what is usual around them, in units of their spread."""
    import numpy as np
    onset = np.maximum(0, onset - np.convolve(onset, np.ones(HZ) / HZ, mode="same"))
    std = float(onset.std())
    return onset / std if std > 1e-9 else np.zeros_like(onset)


def _repeats(onset):
    """How much it resembles itself after each number of frames (1 = the same)."""
    import numpy as np
    x = onset - onset.mean()
    size = 1 << int(np.ceil(np.log2(2 * len(x))))
    ac = np.fft.irfft(np.abs(np.fft.rfft(x, size)) ** 2)[:len(x)]
    if ac[0] <= 0:
        return np.zeros(len(x))
    return ac / np.arange(len(x), 0, -1) * len(x) / ac[0]


def _tempo(bands) -> tuple[float, float]:
    """
    Frames per beat, and how clearly it beats any other tempo that is not its half or double.

    A beat also repeats after two, four and more of them, up to several bars. Looking that far is what tells it
    from the off-beats of a dembow, which repeat strongly after three quarters of a beat but not after eight times that.
    """
    import numpy as np
    ac = sum(_repeats(b) for b in bands) / len(bands)
    bpm = np.arange(55, 200, 0.25)
    lags = 60 * HZ / bpm
    if len(ac) < 2 * lags[0]:
        return 0.0, 0.0
    weights = ((1, 0.3), (2, 0.5), (4, 1), (8, 1), (16, 1), (32, 1))
    fits = [(m, w) for m, w in weights if lags[0] * m < len(ac) * 0.7]
    level = sum(w * np.interp(lags * m, np.arange(len(ac)), ac) for m, w in fits) / sum(w for _, w in fits)
    best = int(np.argmax(level * np.exp(-0.5 * (np.log2(bpm / 115) / 0.9) ** 2)))   # settles octave ties
    ratio = bpm / bpm[best]
    rivals = np.all([np.abs(ratio / m - 1) > 0.04 for m in (0.25, 0.5, 1, 2, 4)], axis=0)
    if level[best] <= 0:
        return 0.0, 0.0
    return float(lags[best]), float(level[best] - level[rivals].max(initial=0))


def _track_beats(onset, period: float, tightness: float = 100.0) -> list[int]:
    """Dynamic-programming beat tracking (Ellis 2007): strong onsets, evenly spaced."""
    import numpy as np
    n = len(onset)
    lo, hi = max(1, int(round(period / 2))), int(round(period * 2))
    steps = np.arange(-hi, -lo + 1)
    cost = -tightness * np.log(-steps / period) ** 2
    score, back = onset.astype(np.float64).copy(), np.full(n, -1)
    for i in range(lo, n):
        prev = i + steps
        ok = prev >= 0
        if not ok.any():
            continue
        cand = score[prev[ok]] + cost[ok]
        j = int(np.argmax(cand))
        if cand[j] > 0:
            score[i] += cand[j]
            back[i] = prev[ok][j]
    i = max(0, n - hi) + int(np.argmax(score[max(0, n - hi):]))
    beats = []
    while i >= 0:
        beats.append(int(i))
        i = int(back[i])
    return beats[::-1]


def analyze(samples) -> dict:
    import numpy as np
    empty = {"bpm": None, "sure": 0, "beats": [], "hz": HZ // 2, "bass": ""}
    if len(samples) < SR * 2 or float(np.abs(samples).max(initial=0)) < 1e-4:
        return empty
    mag = _spectrogram(samples)
    freqs = np.fft.rfftfreq(WIN, 1 / SR)
    low = mag[:, (freqs >= 30) & (freqs <= 160)].mean(axis=1)
    top = np.percentile(low, 98) or 1.0
    bass = np.clip(low / top, 0, 1) ** 0.8
    logm = np.log1p(10 * mag / (np.percentile(mag, 99) or 1.0))
    flux = np.maximum(0, np.diff(logm, axis=0, prepend=logm[:1]))
    # Kicks lead (they are what one feels); the rest of the spectrum fills in for songs without them.
    lowf, full = flux[:, (freqs >= 30) & (freqs <= 180)].mean(axis=1), flux.mean(axis=1)
    onset = _local(lowf / (lowf.std() or 1.0) + 0.35 * full / (full.std() or 1.0))
    if not onset.any():
        return empty
    parts = [flux[:, (freqs >= a) & (freqs < b)].mean(axis=1) for a, b in ((30, 180), (180, 1000), (1000, SR / 2))]
    period, sure = _tempo([_local(p) for p in parts])
    beats = _track_beats(onset, period) if period else []
    # Drop the evenly spaced beats the tracker lays over silence at either end.
    level = np.convolve(mag.sum(axis=1), np.ones(5) / 5, mode="same")
    gate = 0.02 * float(np.percentile(level, 95))
    while beats and level[beats[0]] < gate:
        beats.pop(0)
    while beats and level[beats[-1]] < gate:
        beats.pop()
    pairs = bass[:len(bass) // 2 * 2].reshape(-1, 2).max(axis=1)
    return {
        "bpm": round(60 * HZ / period, 1) if period and len(beats) > 3 else None,
        "sure": round(sure, 3),
        "beats": [round(b * 1000 / HZ) for b in beats] if len(beats) > 3 else [],
        "hz": HZ // 2,
        "bass": base64.b64encode((pairs * 255).astype(np.uint8).tobytes()).decode(),
    }
