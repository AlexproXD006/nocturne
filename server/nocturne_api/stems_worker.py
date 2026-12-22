#!/usr/bin/env python
"""Stem separation worker. Runs as a SUBPROCESS inside the dedicated stems venv
(torch + demucs + librosa), never imported by the API server.

    python stems_worker.py --input FILE --outdir DIR --model htdemucs_ft \
        --models-dir DIR [--device auto|cuda|cpu]

Protocol on stdout, one line each:
    PROGRESS <0..100>
    STATUS <text>
    RESULT <json>      (final line: files, sizes, device, bpm/key, gain, peak VRAM)
Errors: non-zero exit code, message on stderr (last line is shown to admins).

Outputs 16-bit 44.1 kHz stereo FLAC: vocals, drums, bass, other, instrumental
(instrumental = mix - vocals; "acapella" is the vocals file).
"""
from __future__ import annotations

import argparse
import json
import os
import subprocess
import sys

SR = 44100
STEMS = ("vocals", "drums", "bass", "other")


def say(kind: str, payload) -> None:
    print(f"{kind} {payload}", flush=True)


def decode(path: str):
    import numpy as np
    cmd = ["ffmpeg", "-v", "error", "-nostdin", "-i", path, "-vn", "-f", "f32le",
           "-acodec", "pcm_f32le", "-ac", "2", "-ar", str(SR), "-"]
    p = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if p.returncode != 0 or not p.stdout:
        raise RuntimeError("ffmpeg decode failed: " + p.stderr.decode("utf8", "replace")[-300:])
    a = np.frombuffer(p.stdout, dtype="<f4").reshape(-1, 2).T.copy()  # (2, n)
    return a


def write_flac(path: str, audio) -> None:
    import numpy as np
    pcm = (np.clip(audio, -1.0, 1.0).T * 32767.0).round().astype("<i2")
    cmd = ["ffmpeg", "-v", "error", "-nostdin", "-y", "-f", "s16le", "-ar", str(SR), "-ac", "2",
           "-i", "-", "-c:a", "flac", "-compression_level", "5", path]
    p = subprocess.run(cmd, input=pcm.tobytes(), stderr=subprocess.PIPE)
    if p.returncode != 0:
        raise RuntimeError("ffmpeg encode failed: " + p.stderr.decode("utf8", "replace")[-300:])


def separate(mix, model_name: str, models_dir: str, device: str, p0: float = 5, span: float = 80):
    import torch
    os.environ["HF_HOME"] = os.path.join(models_dir, "huggingface")
    os.environ["TORCH_HOME"] = models_dir
    from demucs.pretrained import get_model
    from demucs.apply import apply_model

    model = get_model(model_name)
    model.eval()
    ref = mix.mean(0)
    wav = torch.from_numpy(mix.copy())
    wav = (wav - ref.mean()) / (ref.std() + 1e-8)
    n_models = len(model.models) if hasattr(model, "models") else 1
    length = wav.shape[-1]
    state = {"done": 0.0}

    def cb(info):
        if info.get("state") != "end":
            return
        m = info.get("model_idx_in_bag", 0)
        off = info.get("segment_offset", 0)
        frac = (m + min(1.0, (off + 0) / max(1, length))) / n_models
        pct = p0 + span * frac
        if pct - state["done"] >= 1.0:
            state["done"] = pct
            say("PROGRESS", f"{pct:.1f}")

    dev = torch.device(device)
    model.to(dev)
    seg_kw = {}
    try:
        out = apply_model(model, wav[None], device=dev, shifts=1, split=True, overlap=0.25,
                          progress=False, callback=cb, **seg_kw)[0]
    except torch.cuda.OutOfMemoryError:
        torch.cuda.empty_cache()
        say("STATUS", "cuda OOM, retrying on smaller chunks")
        out = apply_model(model, wav[None], device=dev, shifts=1, split=True, overlap=0.1,
                          progress=False, segment=4, callback=cb)[0]
    out = out * ref.std() + ref.mean()
    sources = list(model.sources)
    return {s: out[i].cpu().numpy() for i, s in enumerate(sources)}


DEMUCS_FOR = {"melband_htdemucs": "htdemucs_ft"}
KARAOKE = "melband_karaoke"          # vocals + instrumental only: one model, about half the time


def roformer_vocals(mix, a, device: str, p0: float, span: float):
    """Vocals + instrumental from Mel-Band RoFormer (roformer_worker.py in its own venv). None on failure."""
    import numpy as np
    import shutil
    import tempfile
    exe = getattr(a, "roformer_python", None)
    if not exe or not os.path.isfile(exe):
        print("WARNING: RoFormer venv missing, using Demucs vocals", file=sys.stderr, flush=True)
        return None
    tmp = tempfile.mkdtemp(prefix="roformer-", dir=a.outdir)
    try:
        np.save(os.path.join(tmp, "mix.npy"), mix.astype("float32"))
        script = os.path.join(os.path.dirname(os.path.abspath(__file__)), "roformer_worker.py")
        cmd = [exe, script, "--input", os.path.join(tmp, "mix.npy"), "--outdir", tmp,
               "--models-dir", a.models_dir, "--device", device]
        proc = subprocess.Popen(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
                                env=dict(os.environ, PYTHONUNBUFFERED="1"))
        for line in proc.stdout:                       # type: ignore[union-attr]
            kind, _, val = line.strip().partition(" ")
            if kind == "PROGRESS":
                try:
                    say("PROGRESS", f"{p0 + span * float(val) / 100:.1f}")
                except ValueError:
                    pass
        err = proc.stderr.read() if proc.stderr else ""
        if proc.wait() != 0:
            print(f"WARNING: RoFormer failed, using Demucs vocals: {err.strip().splitlines()[-1:] or ''}",
                  file=sys.stderr, flush=True)
            return None
        return np.load(os.path.join(tmp, "vocals.npy")), np.load(os.path.join(tmp, "instrumental.npy"))
    finally:
        shutil.rmtree(tmp, ignore_errors=True)


def load_vocals(folder: str, gain: float):
    """Vocals + instrumental of an earlier karaoke separation (saves running the RoFormer again)."""
    try:
        k = 1.0 / gain if gain else 1.0
        return decode(os.path.join(folder, "vocals.flac")) * k, decode(os.path.join(folder, "instrumental.flac")) * k
    except Exception as e:
        print(f"WARNING: could not reuse the karaoke separation: {e}", file=sys.stderr, flush=True)
        return None


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--input", required=True)
    ap.add_argument("--outdir", required=True)
    ap.add_argument("--model", default="htdemucs_ft")
    ap.add_argument("--models-dir", required=True)
    ap.add_argument("--device", default="auto")
    ap.add_argument("--no-analysis", action="store_true")
    ap.add_argument("--roformer-python", default=None)
    ap.add_argument("--vocals-from", default=None, help="folder of a finished karaoke separation of the same file")
    ap.add_argument("--vocals-gain", type=float, default=1.0, help="gain that separation was saved with")
    a = ap.parse_args()

    import numpy as np
    import torch

    device = a.device
    if device == "auto":
        device = "cuda" if torch.cuda.is_available() else "cpu"
    if device == "cpu":
        print("WARNING: no CUDA device, separating on CPU (slow)", file=sys.stderr, flush=True)
        say("STATUS", "cpu-fallback")
    os.makedirs(a.outdir, exist_ok=True)

    say("STATUS", "decoding")
    mix = decode(a.input)
    duration = mix.shape[1] / SR
    say("PROGRESS", "3")
    karaoke = a.model == KARAOKE
    hybrid = karaoke or a.model in DEMUCS_FOR
    demucs_model = DEMUCS_FOR.get(a.model, "htdemucs_ft" if karaoke else a.model)
    vocal_model, rof, stems, peak_vram = demucs_model, None, {}, 0
    if karaoke:
        say("STATUS", "separating vocals")
        rof = roformer_vocals(mix, a, device, 5, 80)
    if rof is None:                               # every other model, and karaoke when the RoFormer fails
        say("STATUS", "separating")
        stems = separate(mix, demucs_model, a.models_dir, device, 5, 50 if hybrid else 80)
        if device == "cuda":
            peak_vram = int(torch.cuda.max_memory_allocated())
            torch.cuda.empty_cache()
    if hybrid and not karaoke:
        say("STATUS", "separating vocals")
        rof = load_vocals(a.vocals_from, a.vocals_gain) if a.vocals_from else None
        if rof is None:
            rof = roformer_vocals(mix, a, device, 56, 29)
    if rof is not None:
        vocal_model = "mel_band_roformer_kj"
    say("PROGRESS", "86")

    n = min(mix.shape[1], *(s.shape[1] for s in stems.values()), *((r.shape[1] for r in rof) if rof else ()))
    mix = mix[:, :n]
    stems = {k: v[:, :n] for k, v in stems.items()}
    if rof is not None:
        # Cleaner vocals and instrumental from the RoFormer; drums/bass/other stay from Demucs.
        stems["vocals"] = rof[0][:, :n]
        instrumental = rof[1][:, :n]
    else:
        instrumental = mix - stems["vocals"]
    outs = {"vocals": stems["vocals"]} if karaoke else dict(stems)
    outs["instrumental"] = instrumental
    peak = max(float(np.abs(v).max()) for v in outs.values())
    gain = 0.99 / peak if peak > 0.99 else 1.0
    say("STATUS", "encoding")
    files = {}
    names = ["vocals", "instrumental"] if karaoke else list(STEMS) + ["instrumental"]
    for i, name in enumerate(names):
        p = os.path.join(a.outdir, f"{name}.flac")
        write_flac(p, outs[name] * gain)
        files[name] = os.path.getsize(p)
        say("PROGRESS", f"{86 + 9 * (i + 1) / len(names):.1f}")

    dj = {}
    if not a.no_analysis and not karaoke:         # tempo and key are read from the drums stem
        say("STATUS", "analysing")
        try:
            from dj_analysis import analyse
            dj = analyse(stems["drums"].mean(0), mix.mean(0), SR)
        except Exception as e:  # analysis is optional
            print(f"WARNING: bpm/key analysis failed: {e}", file=sys.stderr, flush=True)
    say("PROGRESS", "100")
    say("RESULT", json.dumps({
        "files": files, "device": device, "duration": duration, "gain": gain,
        "peakVramBytes": peak_vram, "model": a.model, "vocalModel": vocal_model, **dj,
    }))
    return 0


if __name__ == "__main__":
    sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
    try:
        sys.exit(main())
    except Exception as exc:
        print(f"ERROR: {type(exc).__name__}: {exc}", file=sys.stderr, flush=True)
        sys.exit(2)
