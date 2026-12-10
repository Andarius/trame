import json
import os
import subprocess
import time
from collections.abc import Callable, Mapping
from pathlib import Path
from typing import Protocol, TypedDict, cast
from urllib.request import ProxyHandler, Request, build_opener

from PIL import Image, ImageChops, ImageGrab

import capture
from capture import Box

SIZE = (1440, 900)


class Session(TypedDict):
    id: str
    title: str
    status: str
    client_id: str | None
    specs_page_id: str | None


class Status(TypedDict):
    key: str


class Project(TypedDict):
    id: str
    name: str


class Board(TypedDict):
    sessions: list[Session]
    statuses: list[Status]
    projects: list[Project]


class Demo(TypedDict):
    active: bool
    seeded: bool
    phase: str
    error: str | None


class Api(Protocol):
    def __call__(self, path: str, payload: Mapping[str, object] | None = None, /) -> object: ...


def wait_for[T](app: subprocess.Popen[bytes], description: str, sample: Callable[[], T | None]) -> T:
    deadline = time.monotonic() + 55
    while app.poll() is None and time.monotonic() < deadline:
        result = sample()
        if result is not None:
            return result
        time.sleep(0.01)
    raise RuntimeError(f"Timed out waiting for {description} (app status {app.poll()})")


def settled_bounds(app: subprocess.Popen[bytes]) -> Box:
    previous = None

    def both_checks() -> Box | None:
        nonlocal previous
        extents = subprocess.run(
            ["xprop", "-name", capture.WINDOW_TITLE, "_NET_FRAME_EXTENTS"],
            capture_output=True, text=True, timeout=3,
        )
        if "_NET_FRAME_EXTENTS(CARDINAL)" not in extents.stdout:
            return None
        bounds = capture.window_bounds()
        stable = bounds is not None and bounds == previous
        previous = bounds
        return bounds if stable else None

    return wait_for(app, "the positioned 1440x900 Trame client", both_checks)


def screenshot(bounds: Box) -> Image.Image:
    current = capture.window_bounds()
    if current != bounds:
        raise RuntimeError(f"Trame moved on the private display: {bounds} → {current}")
    return ImageGrab.grab(bbox=current, xdisplay=os.environ["DISPLAY"])


def settled_image(app: subprocess.Popen[bytes], bounds: Box) -> Image.Image:
    previous = None
    started = changed = time.monotonic()

    def sample() -> Image.Image | None:
        nonlocal previous, changed
        image = screenshot(bounds)
        now = time.monotonic()
        # a spinning live marker never settles: take the frame after a while
        if now - started >= 6:
            return image
        if previous is None or ImageChops.difference(previous, image).getbbox() is not None:
            previous, changed = image, now
        elif now - changed >= 0.2:
            return image
        return None

    return wait_for(app, "stable window pixels", sample)


def visible_rect(rects: dict[str, list[float]], name: str) -> Box | None:
    rect = rects.get(name)
    if rect:
        x, y, w, h = rect
        if w > 0 and h > 0 and 0 <= x < x + w <= SIZE[0] and 0 <= y < y + h <= SIZE[1]:
            return round(x), round(y), round(x + w), round(y + h)
    return None


def open_api(app: subprocess.Popen[bytes], port_file: Path, *, child_pids: set[int] | None = None) -> tuple[str, Api]:
    wait_for(app, "isolated port file", lambda: True if port_file.exists() else None)
    owner = json.loads(port_file.read_text())
    port = owner["port"]
    owned = owner["pid"] == app.pid or owner["pid"] in (child_pids or ())
    if not owned or not (1 <= port <= 65535) or port in (8787, 5181):
        raise RuntimeError("Invalid isolated backend owner or port")
    origin = f"http://127.0.0.1:{port}"
    opener = build_opener(ProxyHandler({}))

    def api(path: str, payload: Mapping[str, object] | None = None) -> object:
        request = Request(origin + path)
        if payload is not None:
            request.data = json.dumps(payload).encode()
            request.add_header("Content-Type", "application/json")
        with opener.open(request, timeout=5) as response:
            return json.load(response)

    return origin, api


def get_board(api: Api) -> Board:
    return cast(Board, api("/api/board"))


def seeded_board(api: Api) -> Board | None:
    demo = cast(Demo, api("/api/demo"))
    if demo["phase"] == "failed":
        raise RuntimeError(demo["error"])
    if demo["active"] and demo["seeded"]:
        board = get_board(api)
        if board["sessions"]:
            return board
    return None
