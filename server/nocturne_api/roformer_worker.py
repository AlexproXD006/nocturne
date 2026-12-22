#!/usr/bin/env python
"""Vocal / instrumental separation with Mel-Band RoFormer. Runs as a SUBPROCESS inside the dedicated
RoFormer venv (``config.STEMS_ROFORMER_PYTHON``), started by ``stems_worker.py``; never imported by the API.

    python roformer_worker.py --input MIX.npy --outdir DIR --models-dir DIR [--device auto|cuda|cpu]

Input: float32 array (2, n) at 44.1 kHz saved with numpy. Output: ``vocals.npy`` and ``instrumental.npy``
(same shape) in DIR. Protocol on stdout: ``PROGRESS <0..100>`` lines, then ``RESULT <json>``.

Model: "Mel-Band RoFormer vocals" by Kimberley Jensen (MIT licence,
https://huggingface.co/KimberleyJSN/melbandroformer). Architecture: Mel-Band RoFormer by Phil Wang /
lucidrains (MIT, https://github.com/lucidrains/BS-RoFormer), loaded from the copy bundled in
python-audio-separator (MIT, https://github.com/nomadkaraoke/python-audio-separator). The package's
top-level ``__init__`` is NOT imported (it pulls onnxruntime, which we neither need nor install).
"""
from __future__ import annotations

import argparse
import importlib.util
import json
import os
import sys
import types

MODEL_FILE = "vocals_mel_band_roformer.ckpt"
CONFIG_FILE = "vocals_mel_band_roformer.yaml"


def say(kind: str, payload) -> None:
    print(f"{kind} {payload}", flush=True)


def load_model_class():
    """MelBandRoformer from audio_separator's bundled roformer code, without running the package __init__."""
    spec = importlib.util.find_spec("audio_separator")
    if spec is None or not spec.submodule_search_locations:
        raise RuntimeError("audio-separator is not installed in this venv")
    root = list(spec.submodule_search_locations)[0]
    for name, rel in (("audio_separator", ""), ("audio_separator.separator", "separator"),
                      ("audio_separator.separator.uvr_lib_v5", "separator/uvr_lib_v5"),
                      ("audio_separator.separator.uvr_lib_v5.roformer", "separator/uvr_lib_v5/roformer")):
        if name not in sys.modules:
            pkg = types.ModuleType(name)
            pkg.__path__ = [os.path.join(root, rel)] if rel else [root]
            sys.modules[name] = pkg
    from audio_separator.separator.uvr_lib_v5.roformer.mel_band_roformer import MelBandRoformer
    return MelBandRoformer


def chunk_starts(n: int, chunk: int, step: int) -> list[int]:
    """Chunk schedule covering the input; the last chunk is aligned to the end (no repeated tail)."""
    starts: list[int] = []
    for off in range(0, n, step):
        if off + chunk >= n:
            tail = max(n - chunk, 0)
            if not starts or starts[-1] != tail:
                starts.append(tail)
            break
        starts.append(off)
    return starts


def infer(model, part, half: bool):
    """One chunk. Half precision is about 2.4x faster on a consumer card and differs from full precision by
    around -70 dB (inaudible); a chunk that overflows is computed again in full precision."""
    import torch
    if half:
        with torch.autocast("cuda", dtype=torch.float16):
            y = model(part).float()
        if bool(torch.isfinite(y).all()):
            return y
    return model(part).float()


def separate_vocals(mix, model, chunk: int, overlap: int, device, progress=None):
    """Hamming-weighted overlap-add over chunks (same scheme as python-audio-separator's MDXC/RoFormer path,
    so results match the version validated by ear). mix: float32 (2, n). Returns vocals (2, n)."""
    import numpy as np
    import torch
    from scipy import signal
    x = torch.from_numpy(np.ascontiguousarray(mix)).float()
    n = x.shape[-1]
    step = max(1, chunk // max(1, overlap))
    window = torch.tensor(signal.windows.hamming(chunk), dtype=torch.float32)
    out = torch.zeros_like(x)
    weight = torch.zeros(n)
    starts = chunk_starts(n, chunk, step)
    with torch.inference_mode():
        for k, i in enumerate(starts):
            part = x[:, i:i + chunk]
            length = part.shape[-1]
            y = infer(model, part[None].to(device), device.type == "cuda")[0].cpu().reshape(-1, 2, part.shape[-1])[0]
            safe = min(length, y.shape[-1], chunk)
            out[:, i:i + safe] += y[:, :safe] * window[:safe]
            weight[i:i + safe] += window[:safe]
            if progress:
                progress((k + 1) / len(starts))
    return (out / weight.clamp_min(1e-10)).numpy()


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--input", required=True)
    ap.add_argument("--outdir", required=True)
    ap.add_argument("--models-dir", required=True)
    ap.add_argument("--device", default="auto")
    ap.add_argument("--overlap", type=int, default=2)
    a = ap.parse_args()

    import numpy as np
    import torch
    import yaml

    device = a.device
    if device == "auto":
        device = "cuda" if torch.cuda.is_available() else "cpu"
    mdir = os.path.join(a.models_dir, "roformer")
    with open(os.path.join(mdir, CONFIG_FILE), "r", encoding="utf-8") as f:
        cfg = yaml.load(f, Loader=yaml.FullLoader)
    MelBandRoformer = load_model_class()
    model = MelBandRoformer(**cfg["model"])
    state = torch.load(os.path.join(mdir, MODEL_FILE), map_location="cpu", weights_only=True)
    if isinstance(state, dict) and "state_dict" in state:
        state = state["state_dict"]
    model.load_state_dict(state)
    model.eval().to(device)
    if device == "cuda":
        torch.backends.cuda.matmul.allow_tf32 = True
        torch.backends.cudnn.allow_tf32 = True
    say("PROGRESS", "5")

    mix = np.load(a.input).astype("float32")
    # Chunk length from the model's STFT hop and inference dim_t (as audio-separator does): 441 * 1100 = 11 s.
    hop = int(cfg["model"].get("stft_hop_length") or cfg["audio"]["hop_length"])
    chunk = hop * (int(cfg.get("inference", {}).get("dim_t") or 256) - 1)
    # Same input normalisation as audio-separator (peak at most 0.9); undone on the outputs.
    peak = float(np.abs(mix).max()) if mix.size else 0.0
    scale = 0.9 / peak if peak > 0.9 else 1.0
    mix_in = mix * scale
    last = {"p": 5.0}

    def prog(frac: float) -> None:
        p = 5 + 90 * frac
        if p - last["p"] >= 2:
            last["p"] = p
            say("PROGRESS", f"{p:.0f}")

    vocals = separate_vocals(mix_in, model, chunk, a.overlap, torch.device(device), prog) / scale
    peak_vram = int(torch.cuda.max_memory_allocated()) if device == "cuda" else 0
    os.makedirs(a.outdir, exist_ok=True)
    np.save(os.path.join(a.outdir, "vocals.npy"), vocals.astype("float32"))
    np.save(os.path.join(a.outdir, "instrumental.npy"), (mix - vocals).astype("float32"))
    say("PROGRESS", "100")
    say("RESULT", json.dumps({"device": device, "peakVramBytes": peak_vram, "model": "mel_band_roformer_kj"}))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as exc:
        print(f"ERROR: {type(exc).__name__}: {exc}", file=sys.stderr, flush=True)
        sys.exit(2)
