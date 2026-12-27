"""Pulse map: beat times and bass level computed from audio with a known tempo."""
from __future__ import annotations

import base64
import gzip
import json
import shutil
import wave

import pytest

np = pytest.importorskip("numpy")

from nocturne_api import pulse


def drums(bpm: float, seconds: float = 24.0, start: float = 0.5, sr: int = pulse.SR):
    """Kick on every beat, quiet hi-hat on the off-beats. Returns (samples, beat times)."""
    x = np.zeros(int(sr * seconds), dtype=np.float32)
    rng = np.random.default_rng(1)
    t = np.arange(int(sr * 0.18)) / sr
    kick = np.sin(2 * np.pi * (55 * t + 2.2 * (1 - np.exp(-t * 40)))) * np.exp(-t * 18)
    hat = rng.normal(size=int(sr * 0.03)) * np.exp(-np.arange(int(sr * 0.03)) / sr * 120)
    beats = np.arange(start, seconds - 1.0, 60 / bpm)
    for b in beats:
        i = int(b * sr)
        x[i:i + len(kick)] += 0.8 * kick
        j = int((b + 30 / bpm) * sr)
        x[j:j + len(hat)] += 0.12 * hat
    return x, beats


@pytest.mark.parametrize("bpm", [82, 100, 125, 140])
def test_finds_tempo_and_beat_times(bpm):
    x, truth = drums(bpm)
    out = pulse.analyze(x)
    assert abs(out["bpm"] - bpm) < 1.5
    got = np.array(out["beats"]) / 1000
    nearest = np.array([np.abs(got - b).min() for b in truth])
    assert (nearest < 0.05).mean() > 0.95                       # within 50 ms: in time to the eye
    assert abs(len(got) - len(truth)) <= 2                       # no double or half tempo


def test_bass_curve_peaks_on_the_kick():
    x, truth = drums(100)
    out = pulse.analyze(x)
    bass = np.frombuffer(base64.b64decode(out["bass"]), dtype=np.uint8) / 255
    at = lambda s: bass[int(s * out["hz"])]
    assert np.mean([at(b + 0.04) for b in truth]) > 0.6 > 0.3 > np.mean([at(b + 0.42) for b in truth])


def test_silence_and_very_short_audio_have_no_beats():
    for x in (np.zeros(pulse.SR * 5, dtype=np.float32), np.ones(100, dtype=np.float32), np.zeros(0, dtype=np.float32)):
        out = pulse.analyze(x)
        assert out["beats"] == [] and out["bpm"] is None


def test_outline_follows_the_loudness_of_the_song():
    x, _ = drums(120, 20)
    x[: len(x) // 2] *= 0.2                                      # quiet half, loud half
    bars = np.frombuffer(pulse.outline(x), dtype=np.uint8)
    assert len(bars) == pulse.WAVE_BARS and bars.max() == 255
    assert bars[:190].mean() * 3 < bars[210:380].mean()
    assert pulse.outline(np.zeros(pulse.SR, dtype=np.float32)) == b""
    assert pulse.outline(np.zeros(10, dtype=np.float32)) == b""


@pytest.fixture
def song(tmp_path, monkeypatch):
    if not shutil.which("ffmpeg"):
        pytest.skip("ffmpeg not installed")
    x, _ = drums(120, 8)
    p = tmp_path / "song.wav"
    with wave.open(str(p), "wb") as w:
        w.setparams((1, 2, pulse.SR, 0, "NONE", ""))
        w.writeframes((x * 30000).astype("<i2").tobytes())
    monkeypatch.setattr(pulse, "CACHE_DIR", tmp_path / "cache")
    monkeypatch.setattr(pulse.config, "MUSIC_ROOT", str(tmp_path))
    monkeypatch.setattr(pulse.nova_db, "get_track", lambda i: {"id": i, "file_path": str(p)} if i == "song" else None)
    return p


@pytest.mark.asyncio
async def test_endpoint_computes_once_and_caches(client, user_token, song, monkeypatch):
    h = {"Authorization": f"Bearer {user_token}"}
    calls = []
    real = pulse.analyze
    monkeypatch.setattr(pulse, "analyze", lambda x: calls.append(1) or real(x))
    assert (await client.get("/tracks/song/pulse")).status_code == 401
    for _ in range(2):
        r = await client.get("/tracks/song/pulse", headers=h)
        assert r.status_code == 200 and r.json()["bpm"] == pytest.approx(120, abs=1.5)
        assert len(base64.b64decode(r.json()["wave"])) == pulse.WAVE_BARS
    assert len(calls) == 1
    files = list(pulse.CACHE_DIR.iterdir())
    assert len(files) == 1 and json.loads(gzip.decompress(files[0].read_bytes()))["hz"] == 25
    assert (await client.get("/tracks/other/pulse", headers=h)).status_code == 404


@pytest.mark.asyncio
async def test_unreadable_audio_is_404_not_500(client, user_token, song):
    song.write_bytes(b"not audio")
    r = await client.get("/tracks/song/pulse", headers={"Authorization": f"Bearer {user_token}"})
    assert r.status_code == 404
