#!/usr/bin/env python3
"""What the simulator test (.github/workflows/ios-sim.yml) needs around it. Standard library only.

  sim.py songs <dir>             three songs, one tone each
  sim.py prepare <ios/App/App>   CI only: adds the probe and allows plain http in the copy that gets built
  sim.py device                  prints the id of an iPhone with Dynamic Island and iOS 26 or later
  sim.py listen <dir>            keeps what the page and the test say; pictures too
  sim.py report <dir>            one annotation per check; fails if one failed or never ran
"""
from __future__ import annotations

import json
import math
import os
import plistlib
import re
import shutil
import subprocess
import sys
import threading
import time
import wave
from array import array
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, urlparse

PORT = 8099
SONGS = {"Tone One": 440, "Tone Two": 550, "Tone Three": 660}
SONG_SECONDS = 90
RATE = 22050

# The same names as in SimTests.swift.
CHECKS = {
    "sign-in": "Signs in with the form",
    "zoom": "The page is neither zoomed nor moved right after",
    "bar": "The native tab bar is there and changes the page",
    "sides": "Touches beside the tab bar reach the page",
    "menu": "An option of the menu of a song does not play it",
    "dialog": "A dialog stays above the keyboard and closes",
    "tap": "One tap on a song plays it",
    "player": "The native small player shows the song",
    "locked": "The song goes on with the screen locked",
}

# iPhones with Dynamic Island, the most common first.
IPHONES = ("iPhone 17", "iPhone 17 Pro", "iPhone 17 Pro Max", "iPhone Air", "iPhone 16", "iPhone 16 Pro", "iPhone 15")


def songs(folder: Path) -> None:
    folder.mkdir(parents=True, exist_ok=True)
    for name, hz in SONGS.items():
        # One second of tone holds whole waves, so it can be repeated without clicks.
        second = array("h", (int(6000 * math.sin(2 * math.pi * hz * i / RATE)) for i in range(RATE)))
        if sys.byteorder == "big":
            second.byteswap()
        with wave.open(str(folder / f"{name}.wav"), "wb") as out:
            out.setnchannels(1)
            out.setsampwidth(2)
            out.setframerate(RATE)
            out.writeframes(second.tobytes() * SONG_SECONDS)


def prepare(app: Path) -> None:
    if os.environ.get("CI") != "true":
        sys.exit("prepare changes the app that gets built: it only runs in CI, on a copy")
    page = app / "public" / "index.html"
    html = page.read_text(encoding="utf-8")
    if "<head>" not in html:
        sys.exit(f"no <head> in {page}")
    page.write_text(html.replace("<head>", '<head><script src="./sim-probe.js"></script>', 1), encoding="utf-8")
    shutil.copy(Path(__file__).with_name("probe.js"), page.with_name("sim-probe.js"))
    info = app / "Info.plist"
    plist = plistlib.loads(info.read_bytes())
    plist["NSAppTransportSecurity"] = {"NSAllowsArbitraryLoads": True}
    info.write_bytes(plistlib.dumps(plist))


def choose(listing: dict) -> tuple[str, str] | None:
    """The newest iOS first, then the order of IPHONES. Returns (id, description)."""
    found = []
    for runtime, devices in listing["devices"].items():
        version = re.search(r"\.iOS-(\d+)-(\d+)", runtime)
        if not version or int(version[1]) < 26:
            continue
        for device in devices:
            if device.get("isAvailable") and device["name"] in IPHONES:
                ios = (int(version[1]), int(version[2]))
                found.append((ios, -IPHONES.index(device["name"]), device["udid"], f"{device['name']}, iOS {ios[0]}.{ios[1]}"))
    return max(found)[2:] if found else None


def device() -> None:
    listing = subprocess.run(["xcrun", "simctl", "list", "devices", "available", "-j"], check=True, capture_output=True, text=True).stdout
    chosen = choose(json.loads(listing))
    if not chosen:
        sys.exit("no iPhone with Dynamic Island and iOS 26 or later in this image")
    print(chosen[1], file=sys.stderr)
    print(chosen[0])


def listen(out: Path) -> None:
    out.mkdir(parents=True, exist_ok=True)
    lock = threading.Lock()
    last: dict = {}

    def append(name: str, row: dict) -> None:
        with (out / name).open("a", encoding="utf-8") as file:
            file.write(json.dumps(row) + "\n")

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            with lock:
                state = {**last, "age": time.time() - last["at"]} if last else {}
            self.answer(json.dumps(state).encode())

        def do_POST(self) -> None:
            url = urlparse(self.path)
            query = {key: values[0] for key, values in parse_qs(url.query).items()}
            body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
            with lock:
                if url.path == "/state":
                    last.clear()
                    last.update(json.loads(body), at=time.time())
                    append("states.jsonl", last)
                elif url.path == "/check":
                    append("checks.jsonl", {"name": query["name"], "ok": query["ok"] == "1", "detail": body.decode()})
                elif url.path == "/picture":
                    (out / f"{Path(query['name']).name}.png").write_bytes(body)
                elif url.path == "/text":
                    (out / f"{Path(query['name']).name}.txt").write_bytes(body)
            self.answer(b"{}")

        def answer(self, body: bytes) -> None:
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, *_: object) -> None:
            pass

    ThreadingHTTPServer(("127.0.0.1", PORT), Handler).serve_forever()


def escape(text: str) -> str:
    """As the workflow commands of GitHub Actions want it."""
    return text.replace("%", "%25").replace("\r", "%0D").replace("\n", "%0A")


def report(out: Path) -> int:
    file = out / "checks.jsonl"
    rows = [json.loads(line) for line in file.read_text(encoding="utf-8").splitlines()] if file.exists() else []
    if not rows:
        print("::error title=The app::no check ran: see the steps before")
        return 1
    done = {row["name"]: row for row in rows}
    failed = 0
    for name, title in CHECKS.items():
        row = done.get(name, {"ok": False, "detail": "never ran: the test stopped before"})
        failed += not row["ok"]
        print(f"::{'notice' if row['ok'] else 'error'} title={escape(title)}::{'yes' if row['ok'] else 'NO'}. {escape(row['detail'])}")
    log = out / "server.log"
    if failed and log.exists():
        lines = [line for line in log.read_text(encoding="utf-8", errors="replace").splitlines() if line.strip()]
        print(f"::notice title=Last words of the server::{escape(chr(10).join(lines[-8:]))}")
    return 1 if failed else 0


def main(args: list[str]) -> int:
    match args:
        case ["songs", folder]:
            songs(Path(folder))
        case ["prepare", app]:
            prepare(Path(app))
        case ["device"]:
            device()
        case ["listen", out]:
            listen(Path(out))
        case ["report", out]:
            return report(Path(out))
        case _:
            print(__doc__, file=sys.stderr)
            return 2
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
