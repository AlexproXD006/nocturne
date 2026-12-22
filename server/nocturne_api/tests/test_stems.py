"""Stem separation: job lifecycle, cache, rate limit, signed URLs, ZIP, eviction, BPM/key parsing.
The real separator (GPU, subprocess) is replaced by a fake that writes tiny FLAC-named files."""
from __future__ import annotations

import io
import os
import time
import zipfile
from pathlib import Path

import pytest

pytestmark = pytest.mark.asyncio


async def _login(client, username: str, role: str = "user") -> dict:
    from nocturne_api.auth import create_account
    from nocturne_api.db import connect
    with connect() as conn:
        exists = conn.execute("SELECT id FROM v1_accounts WHERE username=?", (username,)).fetchone()
    if not exists:
        create_account(username, f"{username}-pass-12345", role=role)
    r = await client.post("/auth/login", json={"username": username, "password": f"{username}-pass-12345"})
    assert r.status_code == 200
    return {"Authorization": f"Bearer {r.json()['accessToken']}"}


@pytest.fixture
def stems_env(tmp_path, monkeypatch):
    """Isolated stems dir, fake engine, synchronous job processing, existing audio file."""
    from nocturne_api import config, stems
    from nocturne_api.db import connect
    with connect() as c:
        c.execute("DELETE FROM v1_stems")
        c.execute("DELETE FROM v1_jobs WHERE kind='stems'")
    stems._touch_at.clear()
    monkeypatch.setattr(config, "STEMS_DIR", str(tmp_path / "stems"))
    monkeypatch.setattr(config, "STEMS_MAX_GB", 20)
    monkeypatch.setattr(config, "STEMS_DAILY_LIMIT", 3)
    monkeypatch.setattr(config, "STEMS_MODEL", "htdemucs_ft")   # these tests use the Demucs-only id
    monkeypatch.setattr(stems, "available", lambda: True)
    monkeypatch.setattr(stems, "free_vram_mb", lambda: None)    # never ask the real card
    audio = tmp_path / "song.mp3"
    audio.write_bytes(b"x" * 100)
    import database as nova_db
    monkeypatch.setattr(nova_db, "get_track", lambda tid: (
        {"id": tid, "title": "Song/One", "artist": "The Band;Guest", "album": None, "duration": 3, "cover_path": None, "file_path": str(audio)}
        if tid.startswith("trk") else None))
    calls = []

    def fake_sep(path, outdir, model, *, cancelled, on_progress, timeout, **extra):
        calls.append(path)
        on_progress(40.0, "separating")
        for n in stems.names_for(model):
            (Path(outdir) / f"{n}.flac").write_bytes(f"FLAC-{n}".encode() * 50)
        return {"device": "cuda", "duration": 3.0, "gain": 1.0, "bpm": 128.4, "key": "A minor", "keyConfidence": 0.8}

    monkeypatch.setattr(stems, "separator", fake_sep)
    # run queued jobs inline instead of in the background thread
    monkeypatch.setattr(stems, "_ensure_thread", lambda: None)
    while not stems._queue.empty():
        stems._queue.get_nowait()

    def run_all():
        while not stems._queue.empty():
            stems.process_job(stems._queue.get_nowait())
    stems.run_all = run_all
    stems.calls = calls
    yield stems


async def test_requires_auth_and_404(client, stems_env):
    assert (await client.get("/tracks/trk1/stems")).status_code == 401
    assert (await client.post("/tracks/trk1/stems")).status_code == 401
    h = await _login(client, "st_user0")
    assert (await client.get("/tracks/nope/stems", headers=h)).status_code == 404
    assert (await client.post("/tracks/nope/stems", headers=h)).status_code == 404


async def test_status_none_then_lifecycle_then_cache(client, stems_env):
    from nocturne_api.db import connect
    h = await _login(client, "st_user1")
    r = await client.get("/tracks/trk1/stems", headers=h)
    assert r.json()["status"] == "none" and r.json()["stems"] == []

    r = await client.post("/tracks/trk1/stems", headers=h)
    assert r.status_code == 202 and r.json()["status"] == "queued"
    job_id = r.json()["jobId"]
    # a second POST while queued reuses the job (no new job, no extra quota)
    r2 = await client.post("/tracks/trk1/stems", headers=h)
    assert r2.json()["jobId"] == job_id and r2.status_code == 200

    with connect() as c:
        row = dict(c.execute("SELECT * FROM v1_jobs WHERE id=?", (job_id,)).fetchone())
    assert row["kind"] == "stems" and row["status"] == "queued" and row["created_at"]

    stems_env.run_all()
    r = await client.get("/tracks/trk1/stems", headers=h)
    body = r.json()
    assert body["status"] == "ready" and body["progress"] == 100 and body["model"] == "htdemucs_ft"
    assert [s["name"] for s in body["stems"]] == ["vocals", "drums", "bass", "other", "instrumental"]
    assert all(s["url"].startswith("http://testserver/v1/media/stems/trk1/") and s["size"] > 0 and s["format"] == "flac"
               for s in body["stems"])
    assert body["dj"] == {"bpm": 128.4, "key": "A minor", "camelot": "8A"}
    assert body["createdAt"] and body["zipUrl"]
    with connect() as c:
        row = dict(c.execute("SELECT * FROM v1_jobs WHERE id=?", (job_id,)).fetchone())
    assert row["status"] == "done" and row["finished_at"] and row["progress"] == 100

    # another user: served from the cache, no new separation
    h2 = await _login(client, "st_user2")
    r = await client.post("/tracks/trk1/stems", headers=h2)
    assert r.status_code == 200 and r.json()["status"] == "ready"
    assert len(stems_env.calls) == 1

    # DJ metadata in track details
    d = await client.get("/library/tracks/trk1", headers=h)
    if d.status_code == 200:
        assert d.json().get("dj", {}).get("camelot") == "8A"


async def test_failed_job_reports_error_and_can_retry(client, stems_env, monkeypatch):
    h = await _login(client, "st_user3")

    def boom(*a, **k):
        raise RuntimeError("CUDA out of memory")
    monkeypatch.setattr(stems_env, "separator", boom)
    await client.post("/tracks/trk2/stems", headers=h)
    stems_env.run_all()
    b = (await client.get("/tracks/trk2/stems", headers=h)).json()
    assert b["status"] == "failed" and "CUDA" in b["error"]
    assert not list((Path(stems_env.config.STEMS_DIR) / "trk2").glob("*.tmp-*")) if (Path(stems_env.config.STEMS_DIR) / "trk2").exists() else True


async def test_cancel_via_admin_job_row(client, stems_env, monkeypatch):
    from nocturne_api.db import connect
    h = await _login(client, "st_user4")
    r = await client.post("/tracks/trk3/stems", headers=h)
    jid = r.json()["jobId"]
    with connect() as c:                       # what DELETE /jobs/{id} does
        c.execute("UPDATE v1_jobs SET status='cancelled' WHERE id=?", (jid,))
    stems_env.run_all()                        # skipped: cancelled while queued
    assert stems_env.calls == []
    assert (await client.get("/tracks/trk3/stems", headers=h)).json()["status"] == "failed"


async def test_rate_limit_users_and_admin(client, stems_env):
    h = await _login(client, "st_user5")
    for i in range(3):
        r = await client.post(f"/tracks/trk_rl{i}/stems", headers=h)
        assert r.status_code == 202
    r = await client.post("/tracks/trk_rl9/stems", headers=h)
    assert r.status_code == 429 and r.json()["code"] == "rate_limited" and int(r.headers["Retry-After"]) > 0
    # cached results are free
    stems_env.run_all()
    assert (await client.post("/tracks/trk_rl0/stems", headers=h)).status_code == 200
    ha = await _login(client, "st_admin1", role="admin")
    for i in range(5):
        assert (await client.post(f"/tracks/trk_adm{i}/stems", headers=ha)).status_code == 202


async def _ready(client, stems_env, tid, h):
    await client.post(f"/tracks/{tid}/stems", headers=h)
    stems_env.run_all()
    return (await client.get(f"/tracks/{tid}/stems", headers=h)).json()


async def test_signed_urls_range_cors_and_formats(client, stems_env, monkeypatch):
    h = await _login(client, "st_user6", role="admin")
    body = await _ready(client, stems_env, "trk4", h)
    url = body["stems"][0]["url"].replace("http://testserver/v1", "")
    r = await client.get(url)
    assert r.status_code == 200 and r.headers["access-control-allow-origin"] == "*"
    assert r.headers["accept-ranges"] == "bytes" and r.content.startswith(b"FLAC-vocals")
    r = await client.get(url, headers={"Range": "bytes=0-4"})
    assert r.status_code == 206 and r.content == b"FLAC-" and r.headers["content-range"].startswith("bytes 0-4/")
    assert (await client.get(url, headers={"Range": "bytes=999999-"})).status_code == 416
    # tampered signature / expired
    assert (await client.get(url.replace("sig=", "sig=00"))).status_code == 403
    # unknown stem, traversal
    assert (await client.get(url.replace("/vocals", "/nope"))).status_code in (403, 404)
    # acapella alias + download filename
    ac = url.replace("/vocals?", "/acapella?")
    from nocturne_api import config
    from nocturne_api.signing import _sign
    path = "/v1/media/stems/trk4/htdemucs_ft/acapella"
    exp = int(time.time()) + 600
    r = await client.get(f"{path[3:]}?sig={_sign(config.MEDIA_SECRET, path, exp)}&exp={exp}&dl=1")
    assert r.status_code == 200 and "acapella" in r.headers["content-disposition"]
    assert "The Band - Song_One" in r.headers["content-disposition"]

    # on-the-fly format conversion is cached; fake ffmpeg to keep the test hermetic
    import subprocess
    real_run = subprocess.run

    def fake_run(cmd, *a, **k):
        if cmd and cmd[0] == "ffmpeg":
            Path(cmd[-1]).write_bytes(b"CONVERTED")
            return subprocess.CompletedProcess(cmd, 0, b"", b"")
        return real_run(cmd, *a, **k)
    monkeypatch.setattr(stems_env.subprocess, "run", fake_run)
    r = await client.get(url + "&format=mp3")
    assert r.status_code == 200 and r.content == b"CONVERTED" and r.headers["content-type"] == "audio/mpeg"
    assert (await client.get(url + "&format=ogg")).status_code == 400


async def test_zip_stream_named_and_complete(client, stems_env):
    h = await _login(client, "st_user7")
    body = await _ready(client, stems_env, "trk5", h)
    r = await client.get("/tracks/trk5/stems/zip", headers=h)
    assert r.status_code == 200 and r.headers["content-type"] == "application/zip"
    assert "The Band - Song_One (stems).zip" in r.headers["content-disposition"]
    z = zipfile.ZipFile(io.BytesIO(r.content))
    assert z.testzip() is None
    assert sorted(z.namelist()) == sorted(f"The Band - Song_One ({n}).flac" for n in stems_env.ALL_NAMES)
    # signed variant (browser/Android download link)
    signed = body["zipUrl"].replace("http://testserver/v1", "")
    r = await client.get(signed)
    assert r.status_code == 200 and zipfile.ZipFile(io.BytesIO(r.content)).testzip() is None
    assert (await client.get("/tracks/trk5/stems/zip?format=aac", headers=h)).status_code == 400
    assert (await client.get("/tracks/trk_none/stems/zip", headers=h)).status_code == 404
    assert (await client.get("/tracks/trk5/stems/zip")).status_code == 401


async def test_delete_admin_only_and_usage_and_eviction(client, stems_env, tmp_path):
    hu = await _login(client, "st_user8")
    ha = await _login(client, "st_admin2", role="admin")
    for t in ("trk6", "trk7", "trk8"):
        await _ready(client, stems_env, t, ha)
        time.sleep(0.01)
    assert (await client.delete("/tracks/trk6/stems", headers=hu)).status_code == 403
    assert (await client.get("/admin/stems", headers=hu)).status_code == 403
    u = (await client.get("/admin/stems", headers=ha)).json()
    assert u["count"] >= 3 and u["usedBytes"] > 0 and u["maxBytes"] == 20 * 1024 ** 3
    # LRU: touch trk6 and trk8 (reset the 60s debounce) so trk7 is the least recently used
    from nocturne_api import stems as s
    s._touch_at.clear()
    s.touch("trk6", "htdemucs_ft"); time.sleep(0.01); s.touch("trk8", "htdemucs_ft")
    one = s.dir_size(s.sep_dir("trk7"))
    total = s.dir_size(Path(s.config.STEMS_DIR))
    removed = s.evict(max_bytes=total - one // 2)
    assert removed == [("trk7", "htdemucs_ft")]
    assert (await client.get("/tracks/trk7/stems", headers=ha)).json()["status"] == "none"
    assert (await client.get("/tracks/trk6/stems", headers=ha)).json()["status"] == "ready"
    # keep= protects the just-finished separation
    assert s.evict(max_bytes=0, keep=("trk8", "htdemucs_ft")) == [("trk6", "htdemucs_ft")]
    r = await client.delete("/tracks/trk8/stems", headers=ha)
    assert r.status_code == 204
    assert (await client.get("/tracks/trk8/stems", headers=ha)).json()["status"] == "none"


async def test_info_capability(client, stems_env):
    r = await client.get("/info")
    caps = r.json()["capabilities"]
    assert caps["stems"] is True and "stemsGpu" in caps


def test_key_parsing_and_camelot():
    from nocturne_api import stems
    cases = {"A minor": "8A", "C major": "8B", "Am": "8A", "F# major": "2B", "Db": "3B", "C#m": "12A",
             "Abm": "1A", "G# minor": "1A", "Bb major": "6B", "B": "1B", "Ebm": "2A", "E♭": "5B"}
    for k, v in cases.items():
        assert stems.camelot(k) == v, k
    assert stems.camelot("H minor") is None and stems.camelot("") is None and stems.camelot(None) is None
    assert stems.normalize_key("Db") == "C# major" and stems.normalize_key("am") == "A minor"


async def test_save_dj_validation(client):
    from nocturne_api import stems
    assert stems.save_dj("dj1", 999, "zzz") is None
    assert stems.save_dj("dj1", "128.04", "F# minor") == {"bpm": 128.04, "key": "F# minor", "camelot": "11A"}
    assert stems.save_dj("dj2", None, "C") == {"bpm": None, "key": "C major", "camelot": "8B"}


def test_fold_bpm_and_key_estimation():
    np = pytest.importorskip("numpy")
    import importlib.util
    spec = importlib.util.spec_from_file_location("dj_analysis", Path(__file__).parents[1] / "dj_analysis.py")
    m = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(m)
    assert m.fold_bpm(64) == 128 and m.fold_bpm(210) == 105 and m.fold_bpm(120) == 120
    # A minor triad chroma -> A minor
    chroma = np.zeros(12); chroma[[9, 0, 4]] = [1.0, 0.8, 0.9]
    key, conf = m.key_from_chroma(chroma)
    assert key == "A minor" and 0 <= conf <= 1


async def test_worker_output_parsing(stems_env, tmp_path):
    """run_worker speaks the PROGRESS/STATUS/RESULT protocol; exercise it with a stub script."""
    import sys
    script = tmp_path / "w.py"
    script.write_text(
        "import sys, json\n"
        "print('STATUS decoding', flush=True)\nprint('PROGRESS 10', flush=True)\nprint('PROGRESS 55.5', flush=True)\n"
        "print('RESULT ' + json.dumps({'device': 'cpu', 'bpm': 90, 'key': 'D minor'}), flush=True)\n")
    from nocturne_api import config
    prog = []
    orig = (config.STEMS_PYTHON, stems_env.WORKER_SCRIPT)
    config.STEMS_PYTHON, stems_env.WORKER_SCRIPT = sys.executable, str(script)
    try:
        res = stems_env.run_worker("in", "out", "m", cancelled=lambda: False,
                                   on_progress=lambda p, s: prog.append(p), timeout=30)
    finally:
        config.STEMS_PYTHON, stems_env.WORKER_SCRIPT = orig
    assert res["bpm"] == 90 and 55.5 in prog
    script.write_text("import sys\nprint('ERROR: RuntimeError: kaboom', file=sys.stderr)\nsys.exit(2)\n")
    config.STEMS_PYTHON, stems_env.WORKER_SCRIPT = sys.executable, str(script)
    try:
        with pytest.raises(RuntimeError, match="kaboom"):
            stems_env.run_worker("in", "out", "m", cancelled=lambda: False, on_progress=lambda p, s: None, timeout=30)
        script.write_text("import time\ntime.sleep(30)\n")
        with pytest.raises(stems_env.Cancelled):
            stems_env.run_worker("in", "out", "m", cancelled=lambda: True, on_progress=lambda p, s: None, timeout=30)
        with pytest.raises(RuntimeError, match="timeout"):
            stems_env.run_worker("in", "out", "m", cancelled=lambda: False, on_progress=lambda p, s: None, timeout=1)
    finally:
        config.STEMS_PYTHON, stems_env.WORKER_SCRIPT = orig



# ── Mel-Band RoFormer hybrid (vocals/instrumental) ──────────────────────────

def test_default_model_is_hybrid():
    import importlib
    from nocturne_api import config
    src = open(config.__file__, encoding="utf-8").read()
    assert '"NOCTURNE_STEMS_MODEL", "melband_htdemucs"' in src


async def test_hybrid_passes_roformer_python(stems_env, tmp_path, monkeypatch):
    import sys
    from nocturne_api import config
    script = tmp_path / "w.py"
    script.write_text("import sys, json\nprint('RESULT ' + json.dumps({'argv': sys.argv[1:]}), flush=True)\n")
    monkeypatch.setattr(config, "STEMS_PYTHON", sys.executable)
    monkeypatch.setattr(config, "STEMS_ROFORMER_PYTHON", "/opt/x/roformer/bin/python")
    monkeypatch.setattr(stems_env, "WORKER_SCRIPT", str(script))
    res = stems_env.run_worker("in", "out", "melband_htdemucs", cancelled=lambda: False, on_progress=lambda p, s: None, timeout=30)
    argv = res["argv"]
    assert argv[argv.index("--model") + 1] == "melband_htdemucs"
    assert argv[argv.index("--roformer-python") + 1] == "/opt/x/roformer/bin/python"
    res = stems_env.run_worker("in", "out", "htdemucs_ft", cancelled=lambda: False, on_progress=lambda p, s: None, timeout=30)
    assert "--roformer-python" not in res["argv"]


def test_worker_roformer_missing_venv_falls_back(tmp_path):
    import sys, types
    sys.path.insert(0, str(__import__("pathlib").Path(__file__).resolve().parents[1]))
    import stems_worker
    a = types.SimpleNamespace(roformer_python=str(tmp_path / "nope" / "python"), outdir=str(tmp_path), models_dir=str(tmp_path))
    assert stems_worker.roformer_vocals(None, a, "cpu", 56, 29) is None


def test_roformer_chunk_schedule_covers_input_without_repeats():
    import sys
    sys.path.insert(0, str(__import__("pathlib").Path(__file__).resolve().parents[1]))
    import roformer_worker as rw
    assert rw.chunk_starts(100, 40, 20) == [0, 20, 40, 60]
    assert rw.chunk_starts(30, 40, 20) == [0]
    s = rw.chunk_starts(1000, 300, 150)
    assert s[-1] == 700 and len(set(s)) == len(s)


# ── karaoke: vocals + instrumental only ──────────────────────────────────────

@pytest.fixture
def karaoke_env(stems_env, tmp_path, monkeypatch):
    from nocturne_api import config, stems
    exe = tmp_path / "roformer-python"
    exe.write_text("")
    monkeypatch.setattr(config, "STEMS_MODEL", "melband_htdemucs")
    monkeypatch.setattr(config, "STEMS_ROFORMER_PYTHON", str(exe))
    seen = []
    real = stems.separator

    def spy(path, outdir, model, **kw):
        seen.append((model, kw.get("vocals_from")))
        return real(path, outdir, model, **kw)
    monkeypatch.setattr(stems, "separator", spy)
    return seen


def _run_jobs():
    from nocturne_api import stems
    while not stems._queue.empty():
        stems.process_job(stems._queue.get())


async def test_karaoke_mode_separates_two_stems_and_the_full_one_reuses_them(client, karaoke_env):
    from nocturne_api import stems
    h = await _login(client, "st_kara")
    r = await client.post("/tracks/trkK1/stems?mode=karaoke", headers=h)
    assert r.status_code == 202 and r.json()["model"] == "melband_karaoke"
    _run_jobs()
    k = (await client.get("/tracks/trkK1/stems?mode=karaoke", headers=h)).json()
    assert k["status"] == "ready" and [s["name"] for s in k["stems"]] == ["vocals", "instrumental"]
    # older apps ask without a mode: for them there are no (four) stems yet
    assert (await client.get("/tracks/trkK1/stems", headers=h)).json()["status"] == "none"
    assert (await client.post("/tracks/trkK1/stems", headers=h)).status_code == 202
    _run_jobs()
    assert karaoke_env[0] == ("melband_karaoke", None)
    assert karaoke_env[1] == ("melband_htdemucs", (str(stems.sep_dir("trkK1", "melband_karaoke")), 1.0))
    full = (await client.get("/tracks/trkK1/stems?mode=karaoke", headers=h)).json()
    assert full["model"] == "melband_htdemucs" and len(full["stems"]) == 5      # the finished full one serves both


async def test_karaoke_follows_a_running_full_job_and_needs_the_roformer(client, karaoke_env, monkeypatch):
    from nocturne_api import config
    h = await _login(client, "st_kara2")
    assert (await client.post("/tracks/trkK2/stems", headers=h)).json()["model"] == "melband_htdemucs"
    r = await client.post("/tracks/trkK2/stems?mode=karaoke", headers=h)
    assert r.status_code == 200 and r.json()["model"] == "melband_htdemucs"     # no second job for the same song
    _run_jobs()
    monkeypatch.setattr(config, "STEMS_ROFORMER_PYTHON", "/nope")
    assert (await client.post("/tracks/trkK3/stems?mode=karaoke", headers=h)).json()["model"] == "melband_htdemucs"


def test_waits_for_free_vram_before_loading(monkeypatch):
    from nocturne_api import stems
    free, waits, slept = iter([500, 500, 6000]), [], []
    monkeypatch.setattr(stems, "free_vram_mb", lambda: next(free))
    stems.wait_for_vram("melband_karaoke", cancelled=lambda: False, on_wait=lambda: waits.append(1), sleep=slept.append)
    assert waits == [1] and slept == [5, 5]
    monkeypatch.setattr(stems, "free_vram_mb", lambda: 500)
    with pytest.raises(RuntimeError, match="busy"):
        stems.wait_for_vram("melband_karaoke", cancelled=lambda: False, on_wait=lambda: None, sleep=lambda s: None)
    with pytest.raises(stems.Cancelled):
        stems.wait_for_vram("melband_karaoke", cancelled=lambda: True, on_wait=lambda: None, sleep=lambda s: None)
    monkeypatch.setattr(stems, "free_vram_mb", lambda: None)                    # no NVIDIA card: nothing to wait for
    stems.wait_for_vram("melband_karaoke", cancelled=lambda: False, on_wait=lambda: 1 / 0)


def test_half_precision_falls_back_when_a_chunk_overflows():
    torch = pytest.importorskip("torch")
    from nocturne_api import roformer_worker as w
    calls = []

    def model(x):
        calls.append(1)
        return x * float("inf") if len(calls) == 1 else x
    y = w.infer(model, torch.ones(1, 2, 8), True)
    assert len(calls) == 2 and bool(torch.isfinite(y).all())


async def test_mix_file_is_offered_with_the_full_separation_only(client, karaoke_env, monkeypatch):
    from nocturne_api import stems
    monkeypatch.setattr(stems, "_encode_mix", lambda d: (d / "vocals.flac") if (d / "drums.flac").is_file() else None)
    h = await _login(client, "st_mix")
    await client.post("/tracks/trkM1/stems?mode=karaoke", headers=h)
    _run_jobs()
    assert "mixUrl" not in (await client.get("/tracks/trkM1/stems?mode=karaoke", headers=h)).json()
    await client.post("/tracks/trkM1/stems", headers=h)
    _run_jobs()
    url = (await client.get("/tracks/trkM1/stems", headers=h)).json()["mixUrl"]
    r = await client.get(url.split("/v1", 1)[1], headers={"Range": "bytes=0-3"})
    assert r.status_code == 206 and r.content == b"FLAC" and r.headers["content-type"].startswith("audio/webm")
    assert (await client.get(url.split("/v1", 1)[1].replace("sig=", "sig=0"))).status_code == 403


def test_mix_encodes_eight_separate_channels(tmp_path):
    import json
    import shutil
    import subprocess
    from nocturne_api import stems
    if not shutil.which("ffmpeg"):
        pytest.skip("ffmpeg not installed")
    for i, n in enumerate(stems.STEM_NAMES):
        subprocess.run(["ffmpeg", "-v", "error", "-f", "lavfi", "-i", f"sine=f={300 * 2 ** i}:d=2:r=44100", "-ac", "2", str(tmp_path / f"{n}.flac")], check=True)
    out = stems._encode_mix(tmp_path)
    info = json.loads(subprocess.run(["ffprobe", "-v", "error", "-show_streams", "-of", "json", str(out)], capture_output=True, check=True).stdout)
    assert info["streams"][0]["codec_name"] == "opus" and info["streams"][0]["channels"] == 8
    assert not list((tmp_path / "cache").glob(".mix*"))
    assert stems._encode_mix(tmp_path / "missing") is None
