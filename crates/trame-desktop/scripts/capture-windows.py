import argparse
import ctypes
import importlib
import json
import os
import re
import subprocess
import time
from pathlib import Path
from typing import cast
from urllib.request import ProxyHandler, Request, build_opener

from PIL import Image, ImageChops, ImageGrab

import capture
from capture import ROOT, SHOTS, Box, running, wait_for_wm
from capture_m1b import GalleryDriver
from capture_workspace import SIZE, open_api, seeded_board, settled_bounds, settled_image, wait_for

dock = importlib.import_module("capture-dock")
OUT = ROOT / ".scratch" / "parity-windows"
DISPLAY = (2400, 1000)
POPUP = (900, 560)


class Windows(GalleryDriver):
    """Drives the main window and the windows React opens beside it, on the private display."""

    def __init__(self, log: Path, origin: tuple[int, int]):
        super().__init__(log, origin, SHOTS, capture.snapshot)
        x, ulong, num = self.x, ctypes.c_ulong, ctypes.c_int
        x.XMoveWindow.argtypes = [ctypes.c_void_p, ulong, num, num]
        x.XDefaultRootWindow.argtypes = [ctypes.c_void_p]
        x.XDefaultRootWindow.restype = ulong
        x.XInternAtom.argtypes = [ctypes.c_void_p, ctypes.c_char_p, num]
        x.XInternAtom.restype = ulong

    def window(self, title: str) -> tuple[int, Box] | None:
        info = subprocess.run(["xwininfo", "-name", title], capture_output=True, text=True, timeout=3)
        if info.returncode or "Map State: IsViewable" not in info.stdout:
            return None
        wid = int(re.search(r"Window id: (0x[0-9a-f]+)", info.stdout)[1], 16)
        v = dict(re.findall(r"^\s*(Absolute upper-left [XY]|Width|Height):\s*(-?\d+)$", info.stdout, re.M))
        left, top = int(v["Absolute upper-left X"]), int(v["Absolute upper-left Y"])
        return wid, (left, top, left + int(v["Width"]), top + int(v["Height"]))

    def place(self, title: str, x: int, y: int) -> Box:
        """Waits for the window, moves it to x, y and returns its settled bounds."""
        wid, _ = wait_for(self.app, f"the {title!r} window", lambda: self.window(title))
        self.x.XMoveWindow(self.display, wid, x, y)
        self.x.XSync(self.display, False)
        previous = None

        def settled() -> Box | None:
            nonlocal previous
            found = self.window(title)
            box = found and found[1]
            # the window manager places its frame there, the client inside it
            stable = box is not None and box == previous and abs(box[0] - x) < 20 and abs(box[1] - y) < 60
            previous = box
            return box if stable else None

        return wait_for(self.app, f"the {title!r} window at {x},{y}", settled)

    def close_window(self, title: str) -> None:
        """Asks the window manager to close a window, as its title bar's close button does."""
        wid, _ = wait_for(self.app, f"the {title!r} window", lambda: self.window(title))

        class ClientMessage(ctypes.Structure):
            _fields_ = [("type", ctypes.c_int), ("serial", ctypes.c_ulong), ("send_event", ctypes.c_int),
                        ("display", ctypes.c_void_p), ("window", ctypes.c_ulong), ("message_type", ctypes.c_ulong),
                        ("format", ctypes.c_int), ("data", ctypes.c_long * 5)]

        class Event(ctypes.Union):
            _fields_ = [("client", ClientMessage), ("pad", ctypes.c_long * 24)]

        event = Event()
        event.client.type = 33  # ClientMessage
        event.client.window = wid
        event.client.message_type = self.x.XInternAtom(self.display, b"_NET_CLOSE_WINDOW", 0)
        event.client.format = 32
        event.client.data[0] = 0
        event.client.data[1] = 2  # from a pager or taskbar
        self.x.XSendEvent.argtypes = [ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int, ctypes.c_long, ctypes.c_void_p]
        root = self.x.XDefaultRootWindow(self.display)
        self.x.XSendEvent(self.display, root, 0, (1 << 20) | (1 << 19), ctypes.byref(event))
        self.x.XSync(self.display, False)
        wait_for(self.app, f"the {title!r} window to close", lambda: True if self.window(title) is None else None)

    def window_rects(self, title: str) -> dict[str, list[float]]:
        rows = re.findall(r"^trame_window_bounds=" + re.escape(title) + r"\t(\{.*\})$", self.logs(), re.M)
        return json.loads(rows[-1]) if rows else {}

    def click_in(self, title: str, name: str) -> None:
        _, (left, top, _, _) = wait_for(self.app, title, lambda: self.window(title))
        x, y, w, h = wait_for(self.app, f"{name} in {title!r}", lambda: self.window_rects(title).get(name))
        self.test.XTestFakeMotionEvent(self.display, -1, round(left + x + w / 2), round(top + y + h / 2), 0)
        self.button(1, True)
        self.button(1, False)
        time.sleep(0.09)

    def drag(self, start: tuple[float, float], end: tuple[float, float], absolute: bool = False, steps: int = 12) -> None:
        """Press at `start`, move to `end` in steps, release; window coordinates unless `absolute`."""
        ox, oy = (0, 0) if absolute else self.origin
        self.test.XTestFakeMotionEvent(self.display, -1, round(ox + start[0]), round(oy + start[1]), 0)
        self.button(1, True)
        for i in range(1, steps + 1):
            x = start[0] + (end[0] - start[0]) * i / steps
            y = start[1] + (end[1] - start[1]) * i / steps
            self.test.XTestFakeMotionEvent(self.display, -1, round(ox + x), round(oy + y), 0)
            self.x.XSync(self.display, False)
            time.sleep(0.03)
        self.button(1, False)
        time.sleep(0.1)


def grab(app: subprocess.Popen[bytes], box: Box) -> Image.Image:
    """The settled pixels of a screen box."""
    previous = None
    changed = time.monotonic()

    def sample() -> Image.Image | None:
        nonlocal previous, changed
        image = ImageGrab.grab(bbox=box, xdisplay=os.environ["DISPLAY"])
        now = time.monotonic()
        if previous is None or ImageChops.difference(previous, image).getbbox() is not None:
            previous, changed = image, now
        elif now - changed >= 0.3:
            return image
        return None

    return wait_for(app, "stable pixels", sample)


def save_pair(native: Image.Image, reference: Path, name: str) -> None:
    web = Image.open(reference).convert("RGB")
    native.save(OUT / f"{name}-native.png")
    pair = Image.new("RGB", (native.width + web.width + 12, max(native.height, web.height)), (128, 128, 128))
    pair.paste(native.convert("RGB"), (0, 0))
    pair.paste(web, (native.width + 12, 0))
    pair.save(OUT / f"{name}.png")
    print(OUT / f"{name}.png", flush=True)


def run(app: subprocess.Popen[bytes], log: Path, args: argparse.Namespace) -> None:
    title = capture.WINDOW_TITLE
    bounds = settled_bounds(app)
    origin, api = open_api(app, Path(os.environ["TRAME_LOCAL_DIR"]) / "demo/port.json")
    board = wait_for(app, "demo seed", lambda: seeded_board(api))
    home = Path(os.environ["HOME"])
    terms = dock.seed_agents(origin, board, home)
    project = next(s["client_id"] for s in board["sessions"] if s["client_id"])
    name = next(p["name"] for p in board["projects"] if p["id"] == project)
    group_title = f"{name} · agents"
    driver = Windows(log, bounds[:2])
    driver.app = app
    theme = args.theme
    main_box = bounds
    shots: dict[str, Image.Image] = {}
    try:
        # the main window on the left of the wide display, its own windows beside it
        main_box = driver.place(title, 0, 50)
        driver.origin = main_box[:2]
        # Settings › Terminals: the Copy / Reply bubble on
        driver.click("rail-settings")
        wait_for(app, "the terminals settings", lambda: driver.rects().get("settings-nav-terminals"))
        driver.click("settings-nav-terminals")
        wait_for(app, "the bubble setting", lambda: driver.rects().get("settings-terminal-bubble"))
        for _ in range(60):
            if driver.rects()["settings-terminal-bubble"][1] < SIZE[1] - 60:
                break
            driver.move(SIZE[0] / 2, SIZE[1] / 2)
            driver.button(5, True)
            driver.button(5, False)
            time.sleep(0.05)
        time.sleep(0.4)
        driver.click("settings-terminal-bubble")
        time.sleep(0.4)
        driver.click("agents-toggle")
        wait_for(app, "the fake agents' rows", lambda: all(f"term-agent-{t}" in driver.rects() for t in terms) or None)
        for term in terms:
            time.sleep(0.8)
            driver.click(f"term-agent-{term}")
        time.sleep(0.8)
        driver.click(f"term-agent-{terms[0]}")
        time.sleep(2.5)

        # the Copy / Reply bubble over a selection in the agent's shell
        x, y, w, h = wait_for(app, "the agent's shell", lambda: driver.rects().get(f"term-shell-{terms[0]}"))
        driver.drag((x + 12, y + 14), (x + 260, y + 14))
        time.sleep(0.6)
        box = (round(x), round(y), round(x + 520), round(y + 120))
        shots["bubble"] = grab(app, (main_box[0] + box[0], main_box[1] + box[1], main_box[0] + box[2], main_box[1] + box[3]))
        subprocess.run(["xsel", "-b", "-c"], check=False, timeout=3)
        driver.click(f"term-copy-{terms[0]}")
        copied = wait_for(app, "the copied selection",
                          lambda: subprocess.run(["xsel", "-b", "-o"], capture_output=True, text=True, timeout=3).stdout or None)
        print(f"bubble_copied={copied!r}", flush=True)
        time.sleep(0.4)

        # a project's agents move to a window of their own, with the dock's tabs and splits
        driver.move(*driver.center(f"term-popout-{project}"))
        time.sleep(0.3)
        driver.click(f"term-popout-{project}")
        group_box = driver.place(group_title, main_box[2] + 20, 50)
        wait_for(app, "the window's agents", lambda: all(
            f"term-window-agent-{t}" in driver.window_rects(group_title) for t in terms[:2]) or None)
        before = {t["id"] for t in cast(list[dict[str, str]], dock_terms(origin))}
        driver.click_in(group_title, f"term-window-agent-{terms[1]}")
        time.sleep(0.6)
        driver.click_in(group_title, "term-split-right")
        shell = wait_for(app, "the split shell", lambda: next(
            (t["id"] for t in dock_terms(origin) if t["id"] not in before), None))
        wait_for(app, "the split shell's pane", lambda: driver.window_rects(group_title).get(f"term-shell-{shell}"))
        time.sleep(2.0)
        shots["group-window"] = grab(app, group_box)
        shots["group-main"] = grab(app, main_box)
        shots["both"] = grab(app, (0, 0, DISPLAY[0], DISPLAY[1]))

        # Reply in the second window: the selection quoted at the prompt of a shell taking bracketed paste
        sx, sy, sw, sh = driver.window_rects(group_title)[f"term-shell-{shell}"]
        gx, gy = group_box[:2]
        driver.drag((gx + sx + 10, gy + sy + 14), (gx + sx + 120, gy + sy + 14), absolute=True)
        time.sleep(0.6)
        shots["reply-bubble"] = grab(app, group_box)
        driver.click_in(group_title, f"term-reply-{shell}")
        time.sleep(1.0)
        shots["reply-pasted"] = grab(app, group_box)
        # keys typed in the second window reach its focused shell
        driver.key("c", "Control_L")
        for key in "echo":
            driver.key(key)
        driver.key("space")
        for key in "typed-here":
            driver.key({"-": "minus"}.get(key, key))
        driver.key("Return")
        time.sleep(1.0)
        shots["keys"] = grab(app, group_box)

        # closing the window brings its shells back to the main dock, still running
        driver.close_window(group_title)
        time.sleep(1.5)
        shots["group-closed"] = grab(app, main_box)
        live = {t["id"] for t in dock_terms(origin) if not t.get("exited")}
        print(f"after_close_live={sorted(live & set(terms[:2] + [shell]))}", flush=True)

        # the Agents rail icon dragged out of the window: every agent in a window of their own
        ax, ay = driver.center("agents-toggle")
        driver.drag((ax, ay), (main_box[2] - main_box[0] + 60, ay))
        all_box = driver.place("Agents", main_box[2] + 20, 50)
        wait_for(app, "the agents window's rows", lambda: all(
            f"term-window-agent-{t}" in driver.window_rects("Agents") for t in terms) or None)
        time.sleep(2.0)
        shots["all-window"] = grab(app, all_box)
        shots["all-main"] = grab(app, main_box)
        driver.click_in("Agents", "term-window-back")
        wait_for(app, "the agents window to close", lambda: True if driver.window("Agents") is None else None)
        time.sleep(1.5)
        shots["all-closed"] = grab(app, main_box)
        for key, image in shots.items():
            image.save(OUT / f"{key}-{theme}-native.png")

        # the web reference splits its own window: the native split shell ends first
        term_call(origin, f"/api/term/{shell}", "DELETE")
        ref = OUT / f"ref-{theme}"
        ref.mkdir(exist_ok=True)
        subprocess.run(["node", "scripts/capture-windows-reference.mjs", str(args.reference), origin, terms[0], project,
                        str(ref), theme], check=True, timeout=180)
        for key in ("bubble", "group-window", "group-main", "group-closed", "all-window", "all-main"):
            save_pair(shots[key], ref / f"{key}.png", f"{key}-{theme}")
    except Exception:
        grab(app, (0, 0, DISPLAY[0], DISPLAY[1])).save(OUT / f"failed-{theme}.png")
        raise
    finally:
        driver.close()


def term_call(origin: str, path: str, method: str = "GET") -> object:
    opener = build_opener(ProxyHandler({}))
    with opener.open(Request(origin + "/api/term/token"), timeout=5) as response:
        token = json.load(response)["token"]
    request = Request(origin + path, method=method)
    request.add_header("x-trame-term", token)
    with opener.open(request, timeout=5) as response:
        return json.load(response) if response.status != 204 else None


def dock_terms(origin: str) -> list[dict[str, object]]:
    return cast(list[dict[str, object]], term_call(origin, "/api/term"))


def main() -> None:
    parser = argparse.ArgumentParser(description="Capture windows of their own (a project's agents, every agent) and the "
                                                 "terminal selection bubble beside the web reference.")
    parser.add_argument("--binary", type=Path, default=ROOT.parents[1] / "target/release/trame-desktop")
    parser.add_argument("--reference", type=Path, required=True, help="Built Trame app/web checkout")
    parser.add_argument("--theme", choices=("light", "dark"), default="light")
    args = parser.parse_args()
    if (os.environ.get("TRAME_ISOLATED"), os.environ.get("TRAME_DEMO"), os.environ.get("TRACKER_PORT")) != ("1", "1", "0"):
        parser.error("use scripts/headless.sh --windows")
    args.reference = args.reference.resolve()
    if not (args.reference / "dist/index.html").is_file():
        parser.error("--reference needs a Vite build")
    os.environ["TRAME_WEB_DIR"] = str(args.reference / "dist")
    # the seed's running sub-agent spins forever, and grab waits for still pixels
    os.environ["TRAME_DESKTOP_FREEZE_SPINNERS"] = "1"
    home = Path(os.environ["XDG_STATE_HOME"]) / "home"
    home.mkdir()
    os.environ["HOME"] = str(home)
    root = Path(os.environ["TRAME_LOCAL_DIR"])
    root.mkdir(parents=True, exist_ok=True)
    (root / "gpui-preferences.json").write_text(json.dumps({"trame:native-appearance": json.dumps({"theme": args.theme, "scale": 1})}))
    capture.WINDOW_TITLE = "Trame"
    capture.WINDOW_SIZE, capture.DISPLAY_SIZE = SIZE, DISPLAY
    SHOTS.mkdir(parents=True, exist_ok=True)
    OUT.mkdir(parents=True, exist_ok=True)
    log = SHOTS / f"windows-{args.theme}.log"
    with running(["kwin_x11", "--replace"], SHOTS / "windows-kwin.log") as wm:
        wait_for_wm(wm)
        with running([args.binary.resolve()], log) as app:
            run(app, log, args)


if __name__ == "__main__":
    main()
