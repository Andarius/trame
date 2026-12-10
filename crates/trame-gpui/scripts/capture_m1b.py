import ctypes
import json
import re
import statistics
import subprocess
import time
from collections.abc import Callable
from pathlib import Path

from PIL import Image


class GalleryDriver:
    def __init__(
        self, log: Path, origin: tuple[int, int], shots: Path, snapshot: Callable[[], tuple[bytes, Image.Image]]
    ):
        self.log = log
        self.origin = origin
        self.shots = shots
        self.snapshot = snapshot
        self.x = ctypes.CDLL("libX11.so.6")
        self.test = ctypes.CDLL("libXtst.so.6")
        ptr, num, uint, ulong = ctypes.c_void_p, ctypes.c_int, ctypes.c_uint, ctypes.c_ulong
        self.x.XOpenDisplay.argtypes = [ctypes.c_char_p]
        self.x.XOpenDisplay.restype = ptr
        self.x.XCloseDisplay.argtypes = [ptr]
        self.x.XSync.argtypes = [ptr, num]
        self.x.XStringToKeysym.argtypes = [ctypes.c_char_p]
        self.x.XStringToKeysym.restype = ulong
        self.x.XKeysymToKeycode.argtypes = [ptr, ulong]
        self.x.XKeysymToKeycode.restype = uint
        self.test.XTestFakeMotionEvent.argtypes = [ptr, num, num, num, ulong]
        self.test.XTestFakeButtonEvent.argtypes = [ptr, uint, num, ulong]
        self.test.XTestFakeKeyEvent.argtypes = [ptr, uint, num, ulong]
        self.display = self.x.XOpenDisplay(None)
        if not self.display:
            raise RuntimeError("Cannot open the private X11 display")

    def close(self) -> None:
        self.x.XCloseDisplay(self.display)

    def logs(self) -> str:
        return self.log.read_text(errors="replace")

    def rects(self) -> dict[str, list[float]]:
        rows = re.findall(r"^trame_bounds=(\{.*\})$", self.logs(), re.M)
        return json.loads(rows[-1]) if rows else {}

    def wait(self, predicate: Callable[[], bool], description: str) -> None:
        deadline = time.monotonic() + 5
        while not predicate():
            if time.monotonic() > deadline:
                raise RuntimeError(f"Timed out waiting for {description}")
            time.sleep(0.025)

    def event(self, name: str, after: int = 0, value: str | None = None) -> None:
        def seen() -> bool:
            for match in re.finditer(r"^trame_event=\d+ " + name + r" (.+)$", self.logs()[after:], re.M):
                if value is None or json.loads(match[1]).get("target", {}).get("value") == value:
                    return True
            return False

        self.wait(seen, f"{name} {value or ''}")

    def move(self, x: float, y: float) -> None:
        self.test.XTestFakeMotionEvent(self.display, -1, self.origin[0] + round(x), self.origin[1] + round(y), 0)
        self.x.XSync(self.display, False)

    def center(self, name: str) -> tuple[float, float]:
        self.wait(lambda: name in self.rects(), name)
        x, y, w, h = self.rects()[name]
        return x + w / 2, y + h / 2

    def button(self, number: int, down: bool) -> None:
        self.test.XTestFakeButtonEvent(self.display, number, down, 0)
        self.x.XSync(self.display, False)

    def click(self, name: str, number: int = 1) -> None:
        self.move(*self.center(name))
        self.button(number, True)
        self.button(number, False)
        time.sleep(0.09)

    def _send(self, name: str, down: bool) -> None:
        symbol = self.x.XStringToKeysym(name.encode())
        code = self.x.XKeysymToKeycode(self.display, symbol)
        if not code:
            raise RuntimeError(f"No X11 keycode for {name}")
        self.test.XTestFakeKeyEvent(self.display, code, down, 0)

    def key(self, key: str, *modifiers: str, settle: float = 0.025) -> None:
        for mod in modifiers:
            self._send(mod, True)
        self._send(key, True)
        self._send(key, False)
        for mod in reversed(modifiers):
            self._send(mod, False)
        self.x.XSync(self.display, False)
        if settle:
            time.sleep(settle)

    def click_at(self, x: float, y: float, *modifiers: str) -> None:
        """A left click at window coordinates with the modifiers held."""
        self.move(x, y)
        time.sleep(0.05)
        for mod in modifiers:
            self._send(mod, True)
        self.x.XSync(self.display, False)
        time.sleep(0.05)
        self.button(1, True)
        self.button(1, False)
        for mod in reversed(modifiers):
            self._send(mod, False)
        self.x.XSync(self.display, False)
        time.sleep(0.09)

    def shot(self, name: str, region: str | None = None) -> None:
        time.sleep(0.15)
        _, image = self.snapshot()
        x, y = self.origin
        path = self.shots / f"m1b-{name}.png"
        if region:
            rx, ry, rw, rh = self.rects()[region]
            image = image.crop((x + rx - 8, y + ry - 8, x + rx + rw + 8, y + ry + rh + 8))
        else:
            image = image.crop((x, y, x + 900, y + 560))
        image.save(path)
        print(path, flush=True)

    def wheel(self, count: int) -> None:
        self.move(*self.center("records"))
        for _ in range(count):
            self.button(5, True)
            self.button(5, False)
            time.sleep(0.0125)


def run_gallery(driver: GalleryDriver) -> None:
    d = driver
    d.click("name")
    for key in "native layout":
        d.key(key if key != " " else "space")
    d.event("onChange", value="native layout")
    for _ in "layout":
        d.key("Left", "Shift_L")
    d.shot("input")
    d.key("c", "Control_L")
    selected = subprocess.check_output(["xsel", "--clipboard", "--output"], timeout=3).decode()
    if selected != "layout":
        raise RuntimeError(f"Expected selected 'layout', got {selected!r}")
    d.key("x", "Control_L")
    d.event("onChange", value="native ")
    d.key("z", "Control_L")
    x, y, width, height = d.rects()["name"]
    d.move(x + 2, y + height / 2)
    d.button(1, True)
    d.move(x + width / 2, y + height / 2)
    d.button(1, False)
    d.key("c", "Control_L")
    if subprocess.check_output(["xsel", "--clipboard", "--output"], timeout=3) != b"native layout":
        raise RuntimeError("Mouse selection did not cover the field value")
    d.click("copy")
    d.click("paste")
    if subprocess.check_output(["xsel", "--clipboard", "--output"], timeout=3) != b"native layout":
        raise RuntimeError("Clipboard shim did not write the restored controlled value")
    d.click("name")
    d.key("Tab")
    d.shot("focus")
    d.key("Tab", "Shift_L")
    d.key("End")
    after = len(d.logs())
    d.key("dead_acute")
    d.key("e")
    d.event("onCompositionStart", after)
    d.event("onCompositionUpdate", after)
    d.event("onCompositionEnd", after)
    d.event("onChange", after, value="native layouté")
    d.key("Return")
    d.event("onBlur", after)
    d.click("tab-Collection")
    d.wait(lambda: "records" in d.rects(), "list layout")
    d.click("last")
    d.wait(lambda: "last-row" in d.rects(), "scrollIntoView of row 2,000")
    d.click("first")
    d.wait(lambda: "last-row" not in d.rects(), "scrollTo first row")
    d.wheel(150)
    d.shot("scroll")
    samples = [
        tuple(map(int, m))
        for m in re.findall(r"trame_scroll_frame_us=(\d+) input_to_paint_us=(\d+) frame_interval_us=(\d+)", d.logs())
    ]
    if len(samples) < 10:
        raise RuntimeError(f"Only {len(samples)} wheel-driven paints recorded")
    for name, series in zip(("draw", "input_to_paint", "paint_interval"), zip(*samples), strict=True):
        values = sorted(v / 1000 for v in series if v > 0)
        print(
            f"scroll_{name} n={len(values)} p50_ms={statistics.median(values):.2f} p95_ms={values[int(0.95 * (len(values) - 1))]:.2f}"
        )
    d.click("tab-Media")
    d.center("cover")
    d.shot("image")
    d.shot("icons", "icons")
    d.click("tab-Layers")
    d.click("menu-trigger")
    d.center("sort-menu")
    trigger, menu = (d.rects()[key] for key in ("menu-trigger", "sort-menu"))
    if abs(trigger[0] - menu[0]) > 1 or abs(trigger[1] + trigger[3] + 5 - menu[1]) > 1:
        raise RuntimeError(f"Menu not anchored to its trigger: {trigger}, {menu}")
    d.shot("menu")
    d.click("sort-Recently updated")
    d.wait(lambda: "sort-menu" not in d.rects(), "menu selection")
    d.click("context-zone", 3)
    d.center("sort-menu")
    d.click("theme")
    d.wait(lambda: "sort-menu" not in d.rects(), "outside click")
    d.move(*d.center("tooltip-trigger"))
    d.center("tooltip")
    d.click("modal-trigger")
    d.center("dialog")
    d.shot("modal")
    d.key("Escape")
    d.wait(lambda: "dialog" not in d.rects(), "Escape dismissing modal")
    d.click("tab-Board")
    start, end = d.center("card"), d.center("column-1")
    d.move(*start)
    d.button(1, True)
    after = len(d.logs())
    for i in range(1, 16):
        d.move(*(a + (b - a) * i / 15 for a, b in zip(start, end, strict=True)))
        time.sleep(0.035)
    d.event("onDragEnter", after)
    d.shot("drag")
    d.button(1, False)
    d.event("onDrop", after)
    d.event("onDragEnd", after)
    d.wait(lambda: d.rects().get("card", [0])[0] > 450, "card in destination column")

    d.click("tab-Styles")
    d.center("sticky-heading")
    y = d.rects()["sticky-heading"][1]
    first_y = d.rects()["sticky-first"][1]
    d.move(*d.center("sticky-scroll"))
    d.button(5, True)
    d.button(5, False)
    time.sleep(0.15)
    d.wait(lambda: d.rects()["sticky-first"][1] < first_y - 5, "scroll past the sticky heading")
    if abs(d.rects()["sticky-heading"][1] - y) > 2:
        raise RuntimeError("Sticky heading moved with scroll content")
    first_x = d.rects()["horizontal-first"][0]
    d.move(*d.center("horizontal-scroll"))
    d.button(7, True)
    d.button(7, False)
    d.wait(lambda: d.rects()["horizontal-first"][0] < first_x - 5, "horizontal wheel input")
    d.click("theme")
    d.shot("styles")
