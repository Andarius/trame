import argparse
import json
import os
import re
import subprocess
from collections.abc import Callable
import time
from pathlib import Path

from PIL import ImageGrab

import capture
from capture import ROOT, SHOTS, running, wait_for_wm
from capture_m1b import GalleryDriver


def sample(app: int) -> tuple[int, int, int]:
    rows = {}
    for entry in Path("/proc").glob("[0-9]*/stat"):
        try:
            stat = entry.read_text()
            name, fields = stat.split("(", 1)[1].rsplit(")", 1)
            parts = fields.split()
            rows[int(entry.parent.name)] = (name, int(parts[1]), int(parts[11]) + int(parts[12]), int(parts[21]))
        except (FileNotFoundError, PermissionError, ProcessLookupError):
            continue
    group = {pid for pid, (name, parent, _, _) in rows.items() if parent == app and name == "trame-webview"}
    while descendants := {pid for pid, (_, parent, _, _) in rows.items() if parent in group} - group:
        group.update(descendants)
    group.add(app)
    rss = sum(rows[pid][3] for pid in group) * os.sysconf("SC_PAGE_SIZE")
    cpu = sum(rows[pid][2] for pid in group)
    processes = sum(rows[pid][0] == "WebKitWebProces" for pid in group)
    return rss, cpu, processes


def wait(check: Callable[[], object], message: str) -> None:
    deadline = time.monotonic() + 30
    while not check():
        if time.monotonic() > deadline:
            raise RuntimeError(f"Timed out waiting for {message}")
        time.sleep(0.05)


def settled(driver: GalleryDriver, name: str) -> list[float]:
    rect, since = driver.rects()[name], time.monotonic()
    deadline = since + 10
    while time.monotonic() < deadline:
        time.sleep(0.05)
        current = driver.rects()[name]
        if current != rect:
            rect, since = current, time.monotonic()
        elif time.monotonic() - since >= 0.5:
            return rect
    raise RuntimeError(f"{name} kept moving")


def test_wayland(binary: Path) -> None:
    socket = "trame-m5w"
    log = SHOTS / "m5w-wayland.log"
    # KWin saves output settings, including the scale set below, in XDG_CONFIG_HOME.
    config = Path(os.environ.get("XDG_CONFIG_HOME", Path.home() / ".config")).resolve()
    if not config.is_relative_to(ROOT / ".scratch"):
        raise RuntimeError("Launch through scripts/headless.sh --webview --wayland")
    SHOTS.mkdir(parents=True, exist_ok=True)
    with running(["kwin_wayland", "--virtual", "--no-lockscreen", "--width", "1600", "--height", "1000",
                  "--socket", socket], SHOTS / "m5w-wayland-kwin.log") as wm:
        socket_path = Path(os.environ["XDG_RUNTIME_DIR"]) / socket
        wait(lambda: wm.poll() is not None or socket_path.is_socket(), "private Wayland display")
        if wm.poll() is not None:
            raise RuntimeError(f"Virtual KWin exited with {wm.returncode}")
        os.environ.update(WAYLAND_DISPLAY=socket, GDK_BACKEND="wayland", TRAME_DESKTOP_SCREEN="webview")
        # WebKit snapshots offscreen views at the monitor's scale.
        outputs = json.loads(subprocess.check_output(["kscreen-doctor", "-j"], text=True, timeout=10,
                                                     stderr=subprocess.DEVNULL))["outputs"]
        subprocess.run(["kscreen-doctor", f"output.{outputs[0]['name']}.scale.2"], check=True, timeout=10,
                       capture_output=True)
        with running([binary], log) as app:
            wait(lambda: app.poll() is not None or re.search(r"webview_first_paint_ms=|onUnavailable", log.read_text(errors="replace")), "Wayland paint")
            result = re.search(r"webview_first_paint_ms=[^\n]+|onUnavailable [^\n]+", log.read_text(errors="replace"))
            if not result:
                raise RuntimeError(f"GPUI exited with {app.returncode}")
            print(result[0], flush=True)
            if result[0].startswith("onUnavailable"):
                raise RuntimeError("Wayland used the source fallback")


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--binary", type=Path, default=ROOT.parents[1] / "target/release/trame-desktop")
    parser.add_argument("--fallback", action="store_true", help="Expect the native fallback (e.g. --no-default-features binary)")
    parser.add_argument("--wayland", action="store_true")
    args = parser.parse_args()
    if args.wayland:
        test_wayland(args.binary.resolve())
        return
    capture.WINDOW_SIZE = (1440, 900)
    capture.DISPLAY_SIZE = (1600, 1000)
    SHOTS.mkdir(parents=True, exist_ok=True)
    label = "fallback" if args.fallback else "webview"
    log = SHOTS / f"m5w-{label}.log"
    with running(["kwin_x11", "--replace"], SHOTS / f"m5w-{label}-kwin.log") as wm:
        wait_for_wm(wm)
        with running([args.binary.resolve()], log) as app:
            _, _, bounds = capture.wait_for_paint(app, log)
            driver = GalleryDriver(log, bounds[:2], SHOTS, capture.snapshot)
            try:
                def shot(name: str) -> None:
                    time.sleep(0.3)
                    current = capture.window_bounds()
                    if current != bounds:
                        raise RuntimeError(f"Window moved to {current}")
                    ImageGrab.grab(bbox=bounds, xdisplay=os.environ["DISPLAY"]).save(SHOTS / f"m5w-{name}.png")

                time.sleep(1)
                zero = sample(app.pid)[0]
                driver.click("tab-Webview")
                if args.fallback:
                    driver.wait(lambda: "webview-preview-1-open" in driver.rects(), "native source fallback")
                    shot("fallback")
                    return
                wait(lambda: "webview_first_paint_ms=" in driver.logs(), "first WebKit snapshot")
                time.sleep(1)
                one, ticks, count = sample(app.pid)
                start = time.monotonic()
                time.sleep(5)
                cpu = 100 * (sample(app.pid)[1] - ticks) / os.sysconf("SC_CLK_TCK") / (time.monotonic() - start)
                driver.click("webview-scroll")
                def clipped() -> bool:
                    rects = driver.rects()
                    block, port = rects["webview-preview-1"], rects["webview-scrollport"]
                    return block[1] < port[1] < block[1] + block[3]
                wait(clipped, "partially clipped diagram")
                shot("webview")
                driver.click("webview-overlay")
                driver.wait(lambda: "webview-dialog" in driver.rects(), "native overlay")
                menu = driver.rects()["webview-dialog"]
                block = driver.rects()["webview-preview-1"]
                port = driver.rects()["webview-scrollport"]
                if not (max(menu[0], block[0]) < min(menu[0]+menu[2], block[0]+block[2])
                        and max(menu[1], block[1], port[1]) < min(menu[1]+menu[3], block[1]+block[3])):
                    raise RuntimeError("Native menu misses visible diagram")
                shot("overlay")
                driver.click("webview-dismiss-overlay")
                driver.click("webview-scroll")
                driver.click("webview-count")
                wait(lambda: len(re.findall(r"^webview_first_paint_ms=", driver.logs(), re.M)) >= 5, "five painted diagrams")
                time.sleep(1)
                five, _, processes = sample(app.pid)
                if count != 1 or processes != 1:
                    raise RuntimeError(f"Expected one WebKit web process, found {count} and {processes}")
                result = dict(first_paint_ms=float(re.search(r"webview_first_paint_ms=([\d.]+)", driver.logs())[1]),
                              idle_percent=round(cpu, 2), rss_mib=[round(n / 2**20, 1) for n in (zero, one, five)],
                              delta_mib=[round((n - zero) / 2**20, 1) for n in (one, five)],
                              web_processes=processes)
                print(json.dumps(result), flush=True)
                driver.move(*driver.center("webview-scrollport"))
                for _ in range(20):
                    driver.button(5, True)
                    driver.button(5, False)
                def hidden() -> bool:
                    rects = driver.rects()
                    block = rects["webview-preview-1"]
                    return block[1] + block[3] <= rects["webview-scrollport"][1]
                wait(hidden, "diagram completely outside the scrollport")
                driver.click("webview-scroll")
                driver.click("webview-count")
                before = len(driver.logs())
                driver.click("webview-html")
                wait(lambda: "webview_first_paint_ms=" in driver.logs()[before:], "HTML snapshot")
                # the preview grows to its content after its first paint (as Trame's iframes do): aim at the settled box
                x, y, _, h = settled(driver, "webview-preview-1")
                driver.move(x + 48, y + h - 24)
                driver.button(1, True)
                driver.button(1, False)
                wait(lambda: 'onMessage {"message":{"steps":2}}' in driver.logs()[before:], "HTML button message")
                wait(lambda: driver.rects()["webview-preview-1"][3] > h, "auto height increase")
                driver.key("Return")
                wait(lambda: 'onMessage {"message":{"steps":3}}' in driver.logs()[before:], "focused HTML button key")
                driver.click("webview-excalidraw")
                wait(lambda: "webview-preview-1-open" not in driver.rects() and
                     driver.logs().count("webview_first_paint_ms=") >= 7, "Excalidraw snapshot")
                before = len(driver.logs())
                driver.click("webview-mermaid")
                wait(lambda: "webview_first_paint_ms=" in driver.logs()[before:], "Mermaid before theme change")
                x, y, w, h = driver.rects()["webview-preview-1"]
                point = (round(bounds[0] + x + w - 10), round(bounds[1] + y + h - 10))
                def background() -> tuple[int, ...]:
                    rect = (*point, point[0] + 1, point[1] + 1)
                    return ImageGrab.grab(bbox=rect, xdisplay=os.environ["DISPLAY"]).getpixel((0, 0))
                wait(lambda: background()[:3] == (255, 255, 255), "light WebKit background")
                before = len(driver.logs())
                driver.click("theme")
                wait(lambda: "webview_first_paint_ms=" in driver.logs()[before:] and
                     background()[:3] == (22, 24, 29), "dark WebKit background")
            finally:
                driver.close()


if __name__ == "__main__":
    main()
