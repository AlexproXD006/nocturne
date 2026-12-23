"""A real uvicorn with apps connected stops in seconds."""
from __future__ import annotations

import asyncio
import os
import signal
import socket
import subprocess
import sys
import threading
import time
from pathlib import Path

import httpx
import pytest

from nocturne_api import lifecycle

_SERVER_ROOT = Path(__file__).resolve().parents[2]
_USER, _PASSWORD = "stopadmin", "stopadmin12345!"

# Same server, plus a job in a thread that would hold the process for a minute.
_SLOW_APP = """
import asyncio
import time

from main import app


@app.on_event("startup")
async def _slow_job():
    asyncio.get_running_loop().run_in_executor(None, time.sleep, 60)
"""


def _free_port() -> int:
    with socket.socket() as s:
        s.bind(("127.0.0.1", 0))
        return s.getsockname()[1]


def _env(tmp_path: Path) -> dict:
    missing = str(tmp_path / "missing")
    return {
        **os.environ,
        "PYTHONDONTWRITEBYTECODE": "1",
        "PYTHONPATH": str(tmp_path),
        "MUSIC_DIR": str(tmp_path / "music"),
        "NOCTURNE_DB_PATH": str(tmp_path / "nocturne.db"),
        "NOCTURNE_DATA_DIR": str(tmp_path / "data"),
        "NOCTURNE_WEB_DIR": missing,
        "NOCTURNE_LANDING_DIR": missing,
        "NOCTURNE_DOWNLOADS_DIR": missing,
        "NOCTURNE_ADMIN_USER": _USER,
        "NOCTURNE_ADMIN_PASS": _PASSWORD,
        "NOCTURNE_STOP_TIMEOUT": "4",
    }


def _wait_until_up(process: subprocess.Popen, base: str) -> None:
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        assert process.poll() is None, "the server did not start"
        try:
            httpx.get(base + "/v1/me", timeout=1)
            return
        except httpx.TransportError:
            time.sleep(0.05)
    pytest.fail("the server did not answer")


@pytest.mark.parametrize("target", ["main:app", "slowapp:app"])
def test_stops_with_apps_connected(tmp_path, target):
    (tmp_path / "music").mkdir()
    (tmp_path / "slowapp.py").write_text(_SLOW_APP)
    port = _free_port()
    base = f"http://127.0.0.1:{port}"
    log = tmp_path / "server.log"
    with log.open("w") as out:
        process = subprocess.Popen(
            [sys.executable, "-m", "uvicorn", target, "--host", "127.0.0.1", "--port", str(port)],
            cwd=_SERVER_ROOT / "backend", env=_env(tmp_path), stdout=out, stderr=subprocess.STDOUT)
    try:
        _wait_until_up(process, base)
        with httpx.Client(base_url=base, timeout=10) as client:
            login = client.post("/v1/auth/login", json={"username": _USER, "password": _PASSWORD})
            assert login.status_code == 200
            auth = {"Authorization": f"Bearer {login.json()['accessToken']}"}
            session = client.post("/v1/connect/sessions", headers=auth,
                                  json={"name": "Test player", "platform": "web"})
            assert session.status_code == 201, session.text
            url = f"/v1/connect/sessions/{session.json()['id']}/events"
            with client.stream("GET", url, headers=auth) as events, \
                    socket.create_connection(("127.0.0.1", port)):
                lines = events.iter_lines()
                assert next(lines) == ": connected"
                started = time.monotonic()
                process.send_signal(signal.SIGTERM)
                code = process.wait(timeout=20)
                elapsed = time.monotonic() - started
        print(f"{target}: stopped in {elapsed:.2f} s")
        assert code == 0, log.read_text()
        assert elapsed < 5, log.read_text()
    finally:
        if process.poll() is None:
            process.kill()
            process.wait()


async def test_stop_cancels_tasks_and_survives_a_failing_callback(monkeypatch):
    monkeypatch.setattr(lifecycle, "stop_event", type(lifecycle.stop_event)())
    monkeypatch.setattr(lifecycle, "_callbacks", [])
    calls: list[str] = []
    lifecycle.on_stop(lambda: 1 / 0)
    lifecycle.on_stop(lambda: calls.append("second"))
    task = lifecycle.track(asyncio.create_task(asyncio.sleep(3600)))

    lifecycle.begin_stop()
    lifecycle.begin_stop()

    with pytest.raises(asyncio.CancelledError):
        await task
    assert calls == ["second"]
    late = lifecycle.track(asyncio.create_task(asyncio.sleep(3600)))
    with pytest.raises(asyncio.CancelledError):
        await late


@pytest.fixture
def exit_guard(monkeypatch):
    """Runs the exit guard with tiny times; the returned event stands for os._exit."""
    exited = threading.Event()
    monkeypatch.setenv("NOCTURNE_STOP_TIMEOUT", "0.01")
    monkeypatch.setattr(lifecycle.os, "_exit", lambda code: exited.set())
    monkeypatch.setattr(lifecycle.logging, "shutdown", lambda: None)
    return exited


def test_the_forced_exit_waits_for_everyone_holding_it(exit_guard, monkeypatch):
    monkeypatch.setattr(lifecycle, "_HOLD_MAX_S", 30.0)
    with lifecycle.hold():
        with lifecycle.hold():
            lifecycle._start_exit_guard()
            assert not exit_guard.wait(0.2)
        assert not exit_guard.wait(0.2)
    assert exit_guard.wait(5)


def test_the_forced_exit_gives_up_on_a_hold_that_never_ends(exit_guard, monkeypatch):
    monkeypatch.setattr(lifecycle, "_HOLD_MAX_S", 0.1)
    with lifecycle.hold():
        lifecycle._start_exit_guard()
        assert exit_guard.wait(5)


async def test_stop_wakes_full_event_queues():
    from nocturne_api import routes_connect

    queue: asyncio.Queue = asyncio.Queue(maxsize=1)
    queue.put_nowait({"type": "pause"})
    routes_connect._listeners["test-full"] = {queue}
    try:
        routes_connect._wake_listeners()
    finally:
        routes_connect._listeners.pop("test-full")
    assert queue.get_nowait() is None
