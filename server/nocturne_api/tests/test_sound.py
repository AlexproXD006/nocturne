"""sound_worker.py (what it hears), sound.py (what is kept and sent) and what the radio and the mixes make of it."""
import base64
import json
import random
import subprocess
import sys
import wave
from collections import Counter

import pytest

np = pytest.importorskip("numpy")

import database as nova_db
from nocturne_api import autoplay, mapping, mixes, sound, sound_worker as W
from nocturne_api.db import connect

SR = W.SR


def tone(freqs, seconds, level=0.1):
    t = np.arange(int(SR * seconds)) / SR
    return (level * sum(np.sin(2 * np.pi * f * t) for f in freqs)).astype(np.float32)


def song(bpm=96.0, seconds=30.0, lead=1.0, level=0.2):
    """Silence, then a loop of chords in A minor over a kick and an off-beat snare."""
    chords = [(220.0, 261.63, 329.63), (146.83, 174.61, 220.0), (164.81, 196.0, 246.94), (220.0, 261.63, 329.63)]
    beat = 60 / bpm
    n = int(seconds / (4 * beat))
    music = np.concatenate([tone(chords[k % 4], 4 * beat, level / 4) for k in range(n)])
    rng = np.random.default_rng(1)
    for k in range(n * 4):
        a = int(k * beat * SR)
        t = np.arange(int(0.12 * SR)) / SR
        kick = level * 2 * np.sin(2 * np.pi * 60 * t) * np.exp(-t * 30)
        music[a:a + len(kick)] += kick[:len(music) - a].astype(np.float32)
        b = a + int(0.75 * beat * SR)                       # what a dembow does
        snare = (level * rng.standard_normal(len(t)) * np.exp(-t * 60)).astype(np.float32)
        music[b:b + len(snare)] += snare[:max(0, len(music) - b)]
    return np.concatenate([np.zeros(int(lead * SR), np.float32), music, np.zeros(SR * 2, np.float32)])


def save(path, x):
    with wave.open(str(path), "wb") as w:
        w.setparams((1, 2, SR, 0, "NONE", ""))
        w.writeframes((np.clip(x, -1, 1) * 32767).astype("<i2").tobytes())
    return str(path)


# ── what it hears ──────────────────────────────────────────────────────────

@pytest.fixture(scope="module")
def heard(tmp_path_factory):
    return W.listen(save(tmp_path_factory.mktemp("s") / "a.wav", song()))


def test_hears_the_tempo_key_and_edges(heard):
    ratio = heard["bpm"] / 96
    assert min(abs(ratio - r) for r in (0.5, 1, 2)) < 0.02          # not 128, which its off-beats suggest
    assert W._near(heard["key"], "A minor")
    assert abs(heard["start"] - 1000) <= 100
    assert abs(heard["end"] - 31000) <= 400
    assert heard["start"] - 60 <= heard["beatIn"] < heard["beatOut"] <= heard["end"]
    assert heard["outro"] <= heard["end"]


def test_loudness_follows_the_volume_and_the_vector_does_not(tmp_path, heard):
    quiet = W.listen(save(tmp_path / "q.wav", song(level=0.1)))
    assert heard["lufs"] - quiet["lufs"] == pytest.approx(6, abs=0.5)
    a, b = (np.frombuffer(base64.b64decode(s["vector"]), "<f2") for s in (heard, quiet))
    assert len(a) == 3 * W.COEFFS
    assert np.abs(a - b).max() < 0.3        # of values up to 20


def test_silence_and_scraps_say_nothing(tmp_path):
    assert W.listen(save(tmp_path / "s.wav", np.zeros(SR * 6, np.float32))) == {}
    assert W.listen(save(tmp_path / "t.wav", song(seconds=5)[SR:SR * 2])) == {}


def test_the_process_answers_every_line_and_survives_a_bad_file(tmp_path):
    bad = tmp_path / "bad.mp3"
    bad.write_bytes(b"not music")
    jobs = [{"id": "x", "path": str(bad)}, {"id": "y", "path": save(tmp_path / "y.wav", song(seconds=12))}]
    out = subprocess.run([sys.executable, str(sound.WORKER)], input="".join(json.dumps(j) + "\n" for j in jobs),
                         capture_output=True, text=True, timeout=60, check=True).stdout.splitlines()
    first, second = map(json.loads, out)
    assert first == {"id": "x", "error": "CalledProcessError"}
    assert second["id"] == "y" and second["sound"]["lufs"] < 0


# ── what is kept and sent ──────────────────────────────────────────────────

@pytest.mark.parametrize("lufs,peak,gain", [
    (-8.0, 1.5, -6.0),      # nearly every song today
    (-14.0, -2.0, 0.0),
    (-20.0, -9.0, 6.0),
    (-20.0, -4.0, 3.0),     # as far as its peaks let it
    (-20.0, 0.0, 0.0),
    (-20.0, None, 0.0),
])
def test_gain(lufs, peak, gain):
    assert sound.gain_db(lufs, peak) == gain


def made(lufs=-9.0, vector=None, **kw):
    v = np.asarray(vector if vector is not None else [0.0] * 60, dtype="<f2")
    return {"lufs": lufs, "peak": 0.5, "start": 0, "end": 100_000, "outro": 95_000, "bright": 2000, "attack": 100.0,
            "vector": base64.b64encode(v.tobytes()).decode(), "key": "A minor", "keySure": True,
            "bpm": 95.0, "bpmSure": True, "beatIn": 200, "beatOut": 99_000, **kw}


def keep(**sounds):
    with connect() as conn:
        conn.executemany("INSERT OR REPLACE INTO v1_sound(track_id,basis,sound,error,heard_at) VALUES (?,'b',?,NULL,'')",
                         [(i, json.dumps(s)) for i, s in sounds.items()])
    sound.forget()


@pytest.fixture(autouse=True)
def clean(app):
    yield
    with connect() as conn:
        conn.execute("DELETE FROM v1_sound")
    sound.forget()


def test_only_what_is_certain_is_sent():
    keep(sure=made(), unsure=made(bpmSure=False, keySure=False))
    wire = sound.current().wire
    assert wire["sure"] == {"gain": -5.0, "start": 0, "end": 100_000, "outro": 95_000,
                            "bpm": 95.0, "beatIn": 200, "beatOut": 99_000, "key": "8A", "energy": 100}
    assert wire["unsure"] == {"gain": -5.0, "start": 0, "end": 100_000, "outro": 95_000, "energy": 100}


def test_distance_knows_double_time_and_neighbouring_keys():
    d = sound.distance
    a = {"bpm": 90, "key": "8A"}
    assert d(a, {"bpm": 180, "key": "8B"}) == 0
    assert d(a, {"bpm": 90, "key": "7A"}) == 0
    assert d({"bpm": 90, "key": "12A"}, {"bpm": 90, "key": "1A"}) == 0
    assert d(a, {"bpm": 92, "key": "8A"}) < d(a, {"bpm": 100, "key": "8A"}) < d(a, {"bpm": 100, "key": "2B"})


def test_listens_to_what_is_new_or_changed(app, tmp_path, monkeypatch):
    monkeypatch.setattr(sound.config, "MUSIC_ROOT", str(tmp_path))
    good, bad = save(tmp_path / "a.wav", song(seconds=12)), str(tmp_path / "bad.mp3")
    open(bad, "wb").write(b"no")
    ids = ["snd-good", "snd-bad", "snd-gone"]
    with nova_db.connect() as conn:
        conn.executemany("INSERT INTO tracks(id,title,artist,file_path,added_at) VALUES (?,?,'Sound Test',?,'2026-01-01')",
                         [(i, i, f) for i, f in zip(ids, (good, bad, str(tmp_path / "gone.mp3")))])
    try:
        before = nova_db.library_version()
        assert {i for i, _, _ in sound.pending()} >= set(ids[:2]) and ids[2] not in {i for i, _, _ in sound.pending()}
        sound.listen_once()
        assert not {i for i, _, _ in sound.pending()} & set(ids)     # a bad file isn't tried for ever
        assert nova_db.library_version() != before                    # the apps' copies learn of it
        row = nova_db.get_track(ids[0])
        assert mapping.track_to_wire(row)["sound"]["gain"] == sound.current().wire[ids[0]]["gain"]
        assert "sound" not in mapping.track_to_wire(nova_db.get_track(ids[1]))
        state = sound.status()
        assert state["heard"] >= 1 and state["failed"] >= 1 and state["running"] is False
        save(tmp_path / "a.wav", song(seconds=14))
        assert ids[0] in {i for i, _, _ in sound.pending()}
        sound.refresh()
        assert ids[1] in {i for i, _, _ in sound.pending()}
    finally:
        sound._wake.clear()
        with nova_db.connect() as conn:
            conn.executemany("DELETE FROM tracks WHERE id=?", [(i,) for i in ids])


def test_a_stuck_worker_is_left_behind(monkeypatch, tmp_path):
    script = tmp_path / "stuck.py"
    script.write_text("import time\ntime.sleep(60)\n")
    monkeypatch.setattr(sound, "WORKER", script)
    monkeypatch.setattr(sound, "ANSWER_TIMEOUT_S", 0.3)
    worker = sound.Worker()
    with pytest.raises(OSError):
        worker.ask("a", "/x")
    worker.close()


@pytest.mark.asyncio
async def test_status_is_for_admins(client, admin_token, user_token):
    assert (await client.get("/admin/sound", headers={"Authorization": f"Bearer {user_token}"})).status_code == 403
    r = await client.get("/admin/sound", headers={"Authorization": f"Bearer {admin_token}"})
    assert r.status_code == 200 and set(r.json()) == {"enabled", "tracks", "heard", "failed", "pending", "running"}


async def test_the_stream_address_says_how_it_sounds(client, user_token, app, tmp_path, monkeypatch):
    from .. import config
    f = tmp_path / "s.mp3"
    f.write_bytes(b"ID3")
    monkeypatch.setattr(config, "MUSIC_ROOT", str(tmp_path.resolve()))
    monkeypatch.setattr("nocturne_api.media.nova_db.get_track", lambda i: {"id": i, "file_path": str(f)})
    ask = lambda: client.get("/tracks/heard1/stream", headers={"Authorization": f"Bearer {user_token}"})
    assert "sound" not in (await ask()).json()
    keep(heard1=made())
    assert (await ask()).json()["sound"] == sound.current().wire["heard1"]


# ── radio and mixes ────────────────────────────────────────────────────────

def vectors(n, seed=3):
    return np.random.default_rng(seed).normal(size=(n, 60))


def rows(ids, artist=None):
    return [{"id": i, "title": i, "artist": artist or f"Artist {i}", "artists": [artist or f"Artist {i}"], "album": None} for i in ids]


def test_the_radio_prefers_what_sounds_alike():
    v = vectors(12)
    v[1] = v[0] + 0.1 * v[5]
    keep(**{f"t{n}": made(vector=v[n]) for n in range(12)})
    close = sound.current().affinity("t0")
    assert max(close, key=lambda i: close[i] if i != "t0" else 0) == "t1"
    seed, *others = rows([f"t{n}" for n in range(12)])
    ranked = autoplay.rank(seed, others, exclude=set(), playlist_co=Counter(), play_co=Counter(), liked=set(),
                           recent=Counter(), limit=3, sounds=close)
    assert ranked[0]["id"] == "t1"
    assert sound.current().affinity("unknown") == {}


def test_mood_mixes_take_each_end_and_flow():
    n = 80
    keep(**{f"t{k}": made(vector=vectors(n)[k], attack=float(k), lufs=-20 + k / 10, bright=1000 + k,
                          bpm=90.0 if k % 2 else 126.0) for k in range(n)})
    heard = sound.current()
    all_rows = rows([f"t{k}" for k in range(n)])
    lively, calm = (mixes.build_mood(all_rows, lively=x, plays=Counter({"t70": 5}), liked={"t3"}, heard=heard,
                                     rng=random.Random(1)) for x in (True, False))
    assert {int(r["id"][1:]) for r in lively} <= set(range(59, 80)) and "t70" in {r["id"] for r in lively}
    assert {int(r["id"][1:]) for r in calm} <= set(range(0, 21)) and "t3" in {r["id"] for r in calm}
    tempos = [heard.wire[r["id"]]["bpm"] for r in lively]
    assert sum(a != b for a, b in zip(tempos, tempos[1:])) == 1      # one change of tempo, not one per song
    assert mixes.build_mood(all_rows, lively=True, plays=Counter(), liked=set(), heard=sound.Library({}), rng=random.Random(1)) == []


def test_replay_gain_for_other_apps():
    keep(a=made(lufs=-10.0, peak=0.0))
    assert sound.replay_gain("a") == {"trackGain": -8.0, "trackPeak": 1.0}
    assert sound.replay_gain("b") is None
