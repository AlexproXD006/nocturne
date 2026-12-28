"""Draws a lyric video here, with the graphics card, instead of on the phone: seconds instead of a minute or more.

The picture is painted by the apps' own code (app/src/renderer/clip.html, part of the web player), opened in a headless
Chromium. The browser only talks to a small server of this module, which lives on the loopback for as long as the work:
it gives the page its files, the lines and the cover, and takes the video. It gets none of Nocturne's settings.

Optional: without the browser (NOCTURNE_CLIP_BROWSER) or without a card, the apps draw the video themselves.
"""
from __future__ import annotations

import json
import logging
import mimetypes
import os
import secrets
import shutil
import signal
import subprocess
import tempfile
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Optional
from urllib.parse import parse_qs, urlsplit

from . import config, stems

log = logging.getLogger("nocturne.clip_render")

PAGE = "clip.html"
TIMEOUT_S = 90.0
WAIT_S = 20.0              # for the video of somebody else to be finished
REST_S = 600.0             # after finding out that the card can't be used
MAX_VIDEO_BYTES = 80 * 1024 * 1024
_one = threading.Lock()
_rest_until = 0.0


class Unavailable(RuntimeError):
    """It can't be done here, or not now."""


def available() -> bool:
    return (time.monotonic() >= _rest_until and os.access(config.CLIP_BROWSER, os.X_OK)
            and os.path.isfile(os.path.join(config.WEB_DIR, PAGE)) and stems.gpu_available())


class _Work:
    def __init__(self, job: dict, cover: Optional[str], out: Path):
        self.key = secrets.token_hex(16)
        self.job, self.cover, self.out = job, cover, out
        self.web = Path(config.WEB_DIR).resolve()
        self.over = threading.Event()
        self.result: Optional[tuple[str, int]] = None
        self.error: Optional[str] = None


def _handler(work: _Work) -> type[BaseHTTPRequestHandler]:
    class Handler(BaseHTTPRequestHandler):
        timeout = 30

        def log_message(self, *_args):
            pass

        def _send(self, status: int, body: bytes = b"", kind: str = "text/plain"):
            self.send_response(status)
            self.send_header("Content-Type", kind)
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def _file(self, path: Optional[Path]):
            if not path or not path.is_file():
                return self._send(404)
            self._send(200, path.read_bytes(), mimetypes.guess_type(path.name)[0] or "application/octet-stream")

        def do_GET(self):
            path = urlsplit(self.path).path
            if path == f"/{work.key}/job":
                return self._send(200, json.dumps(work.job).encode(), "application/json")
            if path == f"/{work.key}/cover":
                return self._file(Path(work.cover) if work.cover else None)
            if path.startswith("/app/"):
                file = (work.web / path[5:]).resolve()
                return self._file(file if file.is_relative_to(work.web) else None)
            self._send(404)

        def do_POST(self):
            url = urlsplit(self.path)
            size = int(self.headers.get("Content-Length") or 0)
            if url.path == f"/{work.key}/failed":
                work.error = self.rfile.read(min(size, 500)).decode("utf-8", "replace")
            elif url.path == f"/{work.key}/done" and 0 < size <= MAX_VIDEO_BYTES:
                with open(work.out, "wb") as out:
                    shutil.copyfileobj(_Limited(self.rfile, size), out, 1 << 20)
                asked = parse_qs(url.query)
                if work.out.stat().st_size == size and asked.get("codec", [""])[0] in ("h264", "vp8"):
                    work.result = (asked["codec"][0], int(asked["fps"][0]))
            else:
                return self._send(404)
            self._send(204)
            work.over.set()

    return Handler


class _Limited:
    """The body of a request: reading past its end would wait for ever."""

    def __init__(self, source, left: int):
        self.source, self.left = source, left

    def read(self, n: int) -> bytes:
        data = self.source.read(min(n, self.left))
        self.left -= len(data)
        return data


def _browser(url: str, home: str) -> subprocess.Popen:
    return subprocess.Popen(
        ["nice", "-n", "5", config.CLIP_BROWSER, f"--user-data-dir={home}/profile", "--enable-gpu", "--ignore-gpu-blocklist",
         "--use-gl=angle", "--use-angle=gl-egl", "--mute-audio", "--no-first-run", "--disable-extensions",
         # Nothing but the server of this module.
         "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1", url],
        env={"HOME": home, "PATH": "/usr/local/bin:/usr/bin:/bin", "LANG": "C.UTF-8"},
        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True)


def render(job: dict, cover: Optional[str], out: Path) -> tuple[str, int]:
    """Leaves the picture of the video in `out`, raw. Returns its codec and its frames per second."""
    global _rest_until
    if not _one.acquire(timeout=WAIT_S):
        raise Unavailable("busy")
    server = browser = None
    began = time.monotonic()
    home = tempfile.mkdtemp(prefix="nocturne-clip-")
    try:
        work = _Work(job, cover, out)
        server = ThreadingHTTPServer(("127.0.0.1", 0), _handler(work))
        server.daemon_threads = True
        threading.Thread(target=server.serve_forever, name="clip-render", daemon=True).start()
        browser = _browser(f"http://127.0.0.1:{server.server_address[1]}/app/{PAGE}#{work.key}", home)
        while not work.over.wait(0.25):
            if browser.poll() is not None:
                raise Unavailable("the browser closed")
            if time.monotonic() - began > TIMEOUT_S:
                raise Unavailable("it took too long")
        if not work.result:
            if "no graphics card" in (work.error or ""):
                _rest_until = time.monotonic() + REST_S
            raise Unavailable(work.error or "the video did not arrive")
        log.info("a lyric video of %.0f s drawn in %.1f s", job["seconds"], time.monotonic() - began)
        return work.result
    except OSError as error:
        raise Unavailable(type(error).__name__) from None
    finally:
        if browser:
            try:
                os.killpg(browser.pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            browser.wait()
        if server:
            server.shutdown()
            server.server_close()
        shutil.rmtree(home, ignore_errors=True)
        _one.release()
