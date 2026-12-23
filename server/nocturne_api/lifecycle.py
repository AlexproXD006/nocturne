"""
Stops the server in seconds, with apps connected.

uvicorn waits for every connection to close before it tells the application, and each app keeps an
event stream open for ever. `install()` patches uvicorn so that the application hears first.
"""
from __future__ import annotations

import asyncio
import logging
import os
import threading
import time
from contextlib import contextmanager
from typing import Callable, Iterator

logger = logging.getLogger("nocturne.lifecycle")

# Background threads check this between items and wait on it instead of sleeping.
stop_event = threading.Event()

_DROP_AFTER_S = 2.0
_STOP_TIMEOUT_S = 4.0
_HOLD_MAX_S = 60.0

_callbacks: list[Callable[[], None]] = []
_tasks: set[asyncio.Task] = set()
_holds = 0
_holds_changed = threading.Condition()


def is_stopping() -> bool:
    return stop_event.is_set()


def on_stop(callback: Callable[[], None]) -> None:
    """Runs `callback` once, on the event loop, when the stop starts."""
    _callbacks.append(callback)


def track(task: asyncio.Task) -> asyncio.Task:
    """Cancels `task` when the stop starts."""
    if is_stopping():
        task.cancel()
    else:
        _tasks.add(task)
        task.add_done_callback(_tasks.discard)
    return task


@contextmanager
def hold() -> Iterator[None]:
    """Work that must not be cut half way: the forced exit waits for it (up to _HOLD_MAX_S)."""
    global _holds
    with _holds_changed:
        _holds += 1
    try:
        yield
    finally:
        with _holds_changed:
            _holds -= 1
            _holds_changed.notify_all()


def begin_stop() -> None:
    """Idempotent; a failing callback never stops the others."""
    if stop_event.is_set():
        return
    stop_event.set()
    for callback in _callbacks:
        try:
            callback()
        except Exception:
            logger.exception("stop callback failed")
    for task in list(_tasks):
        task.cancel()


def _start_exit_guard() -> None:
    """Ends the process if threads (downloads, lyrics) still hold it. Their jobs are marked as
    interrupted on the next start."""
    timeout = float(os.getenv("NOCTURNE_STOP_TIMEOUT", "") or _STOP_TIMEOUT_S)

    def _exit() -> None:
        time.sleep(timeout)
        with _holds_changed:
            _holds_changed.wait_for(lambda: not _holds, timeout=_HOLD_MAX_S)
        logging.shutdown()
        os._exit(0)

    threading.Thread(target=_exit, name="exit-guard", daemon=True).start()


def _drop_connections(server) -> None:
    # A song half sent: the app asks for it again.
    for connection in list(server.server_state.connections):
        connection.transport.abort()


def install() -> None:
    """Patch uvicorn's Server.shutdown (idempotent; does nothing without uvicorn)."""
    try:
        from uvicorn.server import Server
    except ImportError:
        return
    if getattr(Server.shutdown, "_nocturne", False):
        return
    original = Server.shutdown

    async def shutdown(self, sockets=None):
        begin_stop()
        _start_exit_guard()
        for server in self.servers:
            server.close()
        await asyncio.sleep(0)                          # lets the event streams finish
        for connection in list(self.server_state.connections):
            connection.shutdown()                       # idle ones close now, busy ones after their answer
        cut = asyncio.get_running_loop().call_later(_DROP_AFTER_S, _drop_connections, self)
        try:
            await original(self, sockets)
        finally:
            cut.cancel()

    shutdown._nocturne = True
    Server.shutdown = shutdown
