"""
gzip for the web player and the JSON answers. Pure ASGI: whatever is not compressed (audio,
ranges, event streams, images) goes through message by message, never held in memory.
"""
from __future__ import annotations

import gzip
from collections import OrderedDict
from typing import Optional

from starlette.concurrency import run_in_threadpool
from starlette.datastructures import Headers, MutableHeaders

_TYPES = frozenset({
    "text/html", "text/css", "text/plain", "text/javascript", "application/javascript",
    "application/json", "application/manifest+json", "image/svg+xml",
})
_MIN_SIZE = 1024
_THREAD_SIZE = 100 * 1024
_FILE_LEVEL = 6
_DYNAMIC_LEVEL = 5
_CACHE_MAX = 16 * 1024 * 1024


def _accepts_gzip(header: str) -> bool:
    for part in header.lower().split(","):
        coding, _, params = part.strip().partition(";")
        if coding.strip() != "gzip":
            continue
        q = params.replace(" ", "")
        if not q.startswith("q="):
            return True
        try:
            return float(q[2:]) > 0
        except ValueError:
            return False
    return False


def _compressible(status: int, headers: Headers) -> bool:
    if status != 200 or "content-encoding" in headers or "set-cookie" in headers:
        return False
    if headers.get("content-type", "").split(";")[0].strip().lower() not in _TYPES:
        return False
    length = headers.get("content-length")
    return length is None or int(length) >= _MIN_SIZE


class CompressMiddleware:
    def __init__(self, app):
        self.app = app
        self._cache: OrderedDict[tuple[str, str], bytes] = OrderedDict()   # (path, ETag) -> gzip
        self._cache_size = 0

    async def __call__(self, scope, receive, send):
        if (scope["type"] != "http" or scope["method"] != "GET" or scope["path"].startswith("/v1/auth/")
                or not _accepts_gzip(Headers(scope=scope).get("accept-encoding", ""))):
            await self.app(scope, receive, send)
            return

        start: Optional[dict] = None        # held back while a compressible body is collected
        body = bytearray()

        async def send_compressed(message):
            nonlocal start
            if message["type"] == "http.response.start":
                if _compressible(message["status"], Headers(raw=message.get("headers", []))):
                    start = message
                    return
            elif start is not None and message["type"] == "http.response.body":
                body.extend(message.get("body", b""))
                if message.get("more_body", False):
                    return
                data = bytes(body)
                if len(data) >= _MIN_SIZE:
                    headers = MutableHeaders(scope=start)
                    data = await self._compress(scope["path"], headers.get("etag"), data)
                    headers["Content-Encoding"] = "gzip"
                    headers["Content-Length"] = str(len(data))
                    if "accept-encoding" not in headers.get("vary", "").lower():
                        headers.add_vary_header("Accept-Encoding")
                await send(start)
                start = None
                await send({"type": "http.response.body", "body": data, "more_body": False})
                return
            await send(message)

        await self.app(scope, receive, send_compressed)

    async def _compress(self, path: str, etag: Optional[str], data: bytes) -> bytes:
        # Only the web files are cached. An /v1 ETag may be shared by answers that differ by query or user.
        key = (path, etag) if etag and not path.startswith("/v1/") else None
        if key is not None and key in self._cache:
            return self._cache[key]
        level = _FILE_LEVEL if key is not None else _DYNAMIC_LEVEL
        if len(data) > _THREAD_SIZE:
            out = await run_in_threadpool(gzip.compress, data, level, mtime=0)
        else:
            out = gzip.compress(data, level, mtime=0)
        if key is not None and key not in self._cache and len(out) <= _CACHE_MAX:
            self._cache[key] = out
            self._cache_size += len(out)
            while self._cache_size > _CACHE_MAX:
                self._cache_size -= len(self._cache.popitem(last=False)[1])
        return out
