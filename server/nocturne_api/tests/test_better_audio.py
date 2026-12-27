"""A poor download is changed for the label's version: only for the same recording, and only if that one sounds right."""
import os
import shutil
import subprocess

import numpy as np
import pytest

from nocturne_api import better_audio as ba, config

RATE = 48000


def _song(seed: int, seconds: int = 90) -> np.ndarray:
    """Beats of noise and notes, different in each ear."""
    rng = np.random.default_rng(seed)
    n = RATE * seconds
    out = np.zeros((n, 2), np.float32)
    at = 0
    while at < n:
        size = min(int(RATE * rng.uniform(0.12, 0.5)), n - at)
        t = np.arange(size) / RATE
        note = np.sin(2 * np.pi * rng.uniform(80, 3000) * t) + rng.normal(0, 0.5, size)
        for ear in (0, 1):
            out[at:at + size, ear] += (note * rng.uniform(0.3, 1) + rng.normal(0, 0.3, size)) * np.exp(-t * 8) * 0.2
        at += size
    return out


def _write(path, sound: np.ndarray, *tags: str) -> str:
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-f", "f32le", "-ar", str(RATE), "-ac", "2", "-i", "-", *tags, "-b:a", "128k", str(path)],
                   input=sound.astype(np.float32).tobytes(), check=True)
    return str(path)


def _mono(sound):
    return np.repeat(sound.mean(1, keepdims=True), 2, axis=1)


def _cut(sound):
    f = np.fft.rfft(sound, axis=0)
    f[np.fft.rfftfreq(len(sound), 1 / RATE) > 12000] = 0
    return np.fft.irfft(f, len(sound), axis=0)


@pytest.fixture(scope="module")
def songs(tmp_path_factory):
    if not shutil.which("ffmpeg"):
        pytest.skip("needs ffmpeg")
    d = tmp_path_factory.mktemp("songs")
    one, other = _song(1), _song(2)
    intro = np.concatenate([_song(3, 15), one])
    return {name: _write(d / f"{name}.opus", s) for name, s in
            {"good": one, "other": other, "mono": _mono(intro), "cut": _cut(one), "good_other": other}.items()}


@pytest.fixture
def label(monkeypatch, songs):
    """What YouTube Music answers: {video id: song}."""
    offers, asked = {}, []

    def search(title, artist):
        asked.append((title, artist))
        return [{"id": i, "title": t} for i, (t, _) in offers.items()]

    def fetch(video_id, folder, codec):
        new = os.path.join(folder, f"{video_id}.{codec}")
        subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", songs[offers[video_id][1]], *(["-c", "copy"] if codec == "opus" else []), new], check=True)
        return new

    monkeypatch.setattr(ba, "search", search)
    monkeypatch.setattr(ba, "fetch", fetch)
    return offers, asked


def _copy(songs, name, tmp_path, ext="opus"):
    path = tmp_path / f"song.{ext}"
    tags = ["-metadata", "title=My song", "-metadata:s:a:0", "title=My song"]
    subprocess.run(["ffmpeg", "-v", "error", "-y", "-i", songs[name], *(["-c", "copy"] if ext == "opus" else []), *tags, str(path)], check=True)
    return str(path)


def test_hears_what_is_wrong(songs):
    assert [ba.fault(songs[n]) for n in ("good", "other", "mono", "cut")] == [None, None, "mono", "cut"]


def test_knows_the_same_recording_with_an_intro_and_worse_sound(songs):
    assert ba.same_recording(songs["mono"], songs["good"])
    assert ba.same_recording(songs["cut"], songs["good"])
    assert not ba.same_recording(songs["mono"], songs["other"])


@pytest.mark.parametrize("ext", ["opus", "mp3"])
def test_takes_the_labels_version_and_keeps_name_and_tags(songs, label, tmp_path, ext):
    from mutagen import File
    offers, asked = label
    offers.update(wrong=("My Song", "other"), right=("My song", "good"))
    path = _copy(songs, "mono", tmp_path, ext)
    assert ba.improve(path, "ARTIST - My Song (Official Video)", "ArtistVEVO") == "right"
    assert asked == [("ARTIST - My Song", "")]
    assert ba.fault(path) is None
    assert os.listdir(tmp_path) == [os.path.basename(path)]      # nothing left behind
    tags = str(File(path).tags)
    assert "My song" in tags and "watch?v=right" in tags


@pytest.mark.parametrize("offer", [None, ("My song", "other"), ("My song", "cut"), ("My song (Slowed)", "good"), ("My song (Remix)", "good"), ("Another", "good")])
def test_stays_as_it_came_when_there_is_nothing_better(songs, label, tmp_path, offer):
    if offer:
        label[0]["x"] = offer
    path = _copy(songs, "mono", tmp_path)
    before = open(path, "rb").read()
    assert ba.improve(path, "My song", "Artist") is None
    assert open(path, "rb").read() == before and os.listdir(tmp_path) == ["song.opus"]


def test_a_good_song_is_not_looked_up(songs, label, tmp_path):
    assert ba.improve(_copy(songs, "good", tmp_path), "My song", "Artist") is None
    assert label[1] == []


def test_trouble_never_stops_a_download(songs, label, tmp_path, monkeypatch):
    def fails(*_a, **_k):
        raise RuntimeError("Sign in to confirm")
    path = _copy(songs, "mono", tmp_path)
    label[0]["x"] = ("My song", "good")
    monkeypatch.setattr(ba, "fetch", fails)
    assert ba.improve(path, "My song", "Artist") is None
    monkeypatch.setattr(ba, "search", fails)
    assert ba.improve(path, "My song", "Artist") is None
    assert ba.improve(str(tmp_path / "gone.opus"), "My song", "Artist") is None
    assert os.listdir(tmp_path) == ["song.opus"]


def test_can_be_turned_off(songs, label, tmp_path, monkeypatch):
    label[0]["x"] = ("My song", "good")
    monkeypatch.setattr(config, "BETTER_AUDIO", False)
    assert ba.improve(_copy(songs, "mono", tmp_path), "My song", "Artist") is None


@pytest.mark.parametrize("known", [False, True])
def test_every_new_download_is_checked_before_it_is_added(tmp_path, monkeypatch, known):
    import database as db
    import downloader
    import yt_dlp

    song = tmp_path / "Artist - My song.opus"
    if known:
        song.write_bytes(b"x")

    class FakeYDL:
        def __init__(self, options):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *_):
            return False

        def extract_info(self, url, download):
            song.write_bytes(b"x")
            return {"title": "Artist - My song", "channel": "Artist", "requested_downloads": [{"filepath": str(song)}]}

        def prepare_filename(self, info):
            return str(song)

    checked = []

    def improve(path, title, artist, *, cancelled):
        assert db.get_track(downloader._stable_id(path)) is None      # its length is read afterwards
        checked.append((os.path.basename(path), title, artist, cancelled()))

    monkeypatch.setattr(yt_dlp, "YoutubeDL", FakeYDL)
    monkeypatch.setattr(downloader, "MUSIC_DIR", str(tmp_path))
    monkeypatch.setattr(downloader.better_audio, "improve", improve)
    monkeypatch.setattr(downloader, "_read_tags", lambda _p: {"title": "x", "artist": None, "album": None, "duration": 1})
    added = []
    monkeypatch.setattr(db, "upsert_track", added.append)

    manager = downloader.DownloadManager()
    manager.download_queue["j"] = {"id": "j", "title": "u", "artist": "", "status": "pending"}
    manager._run_yt_download_sync("j", "https://example.invalid/v", "My song", "Artist, Another")
    assert checked == ([] if known else [(song.name, "My song", "Artist", False)])
    assert len(added) == 1
