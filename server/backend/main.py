"""
Entry point of the music server: starts the FastAPI app, mounts the Nocturne /v1 API
and the hosted web app, and scans the music folder at startup.
"""

import asyncio
import logging
import os
import sys
from pathlib import Path

# Allow nocturne_api to be imported from the parent directory
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from dotenv import load_dotenv
from fastapi import FastAPI
from fastapi.middleware.cors import CORSMiddleware

import database as db
import downloader as dl
from nocturne_api import lifecycle
from nocturne_api.compress import CompressMiddleware

# ─────────────────────────────────────────────────────────────────────────────
# Initialisation
# ─────────────────────────────────────────────────────────────────────────────

load_dotenv()

logging.basicConfig(
    level=logging.INFO,
    format="%(asctime)s  %(levelname)-8s  %(name)s  %(message)s",
)
logger = logging.getLogger(__name__)

lifecycle.install()   # stop in seconds, with apps still connected

MUSIC_DIR = os.getenv("MUSIC_DIR", "./music")
PORT      = int(os.getenv("PORT", "8000"))


def _ensure_runtime_env() -> None:
    """Provide writable HOME/XDG dirs for service users without a real home."""
    app_root = Path(__file__).resolve().parent.parent
    runtime_home = Path(os.getenv("HOME") or app_root)

    # If HOME points to a non-writable location (e.g. /home/musicserver), fall back.
    try:
        runtime_home.mkdir(parents=True, exist_ok=True)
        test_file = runtime_home / ".write_test"
        test_file.touch(exist_ok=True)
        test_file.unlink(missing_ok=True)
    except Exception:
        runtime_home = app_root
        runtime_home.mkdir(parents=True, exist_ok=True)

    cache_dir = runtime_home / ".cache"
    config_dir = runtime_home / ".config"
    cache_dir.mkdir(parents=True, exist_ok=True)
    config_dir.mkdir(parents=True, exist_ok=True)

    os.environ["HOME"] = str(runtime_home)
    os.environ.setdefault("XDG_CACHE_HOME", str(cache_dir))
    os.environ.setdefault("XDG_CONFIG_HOME", str(config_dir))


_ensure_runtime_env()

app = FastAPI(title="Music Server", version="1.0.0", openapi_url=None, docs_url=None, redoc_url=None)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)
app.add_middleware(CompressMiddleware)

download_manager = dl.DownloadManager()

# ─────────────────────────────────────────────────────────────────────────────
# Startup
# ─────────────────────────────────────────────────────────────────────────────


@app.on_event("startup")
async def startup() -> None:
    db.init_db()
    logger.info("Database initialised at %s", db.DB_PATH)

    # Scan existing files in a thread so we don't block the event loop
    loop = asyncio.get_running_loop()
    added = await loop.run_in_executor(None, dl.scan_and_upsert, MUSIC_DIR)
    logger.info("Startup scan complete — %d new track(s) imported", len(added))

    # Mount Nocturne /v1 API and the hosted SPA at /
    try:
        from nocturne_api.app import setup_nocturne
        setup_nocturne(app, mount_web=True)
    except Exception as _nc_err:
        logger.error("Nocturne API startup failed: %s", _nc_err)
        raise


# ─────────────────────────────────────────────────────────────────────────────
# Dev entry-point
# ─────────────────────────────────────────────────────────────────────────────

if __name__ == "__main__":
    import uvicorn

    uvicorn.run("main:app", host="0.0.0.0", port=PORT, reload=True)
