"""
OpenSubsonic API at /rest, so that other music apps can use the library with each person's account
(they sign in with an app password: nocturne_api/app_passwords.py).
"""
from __future__ import annotations

import logging
from typing import Any

from .routes import app


class _HideQuery(logging.Filter):
    """Those apps send their password, or what proves it, in the address: keep it out of the access log."""

    def filter(self, record: logging.LogRecord) -> bool:
        args = record.args
        if isinstance(args, tuple) and len(args) >= 3 and isinstance(args[2], str):
            path = args[2].split("?", 1)[0]
            if path == "/rest" or path.startswith("/rest/"):
                record.args = (*args[:2], path, *args[3:])
        return True


_FILTER = _HideQuery()


def mount(main_app: Any) -> None:
    logging.getLogger("uvicorn.access").addFilter(_FILTER)  # adding it twice does nothing
    main_app.mount("/rest", app)
