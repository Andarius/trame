import argparse
import contextlib
import importlib
import json
import math
import os
import shutil
import signal
import statistics
import subprocess
import tempfile
import time
from collections.abc import Callable
from dataclasses import dataclass
from pathlib import Path
from typing import TypedDict, cast
from unittest.mock import patch

import capture
from capture_m1b import GalleryDriver
from capture_workspace import SIZE, Api, Board, Box, open_api, seeded_board, settled_bounds, settled_image, wait_for
from PIL import Image, ImageChops

board = importlib.import_module("capture-board")
editing = importlib.import_module("capture-editing")
terminal = importlib.import_module("capture-terminal")
idle = importlib.import_module("capture-idle")
OUT = capture.ROOT / ".scratch" / "compare"
SHOTS = capture.SHOTS


class Page(TypedDict):
    id: str
    title: str
    content: list[dict[str, str]]


type Rect = tuple[float, float, float, float]
type Point = tuple[float, float]
type PixelReference = tuple[Rect, bytes]


@dataclass
class Locations:
    card: PixelReference
    card_point: Point
    drawer: Rect
    field: Rect
    pane: Rect


def idle_tree(pid: int) -> dict[int, tuple[int, int, int]]:
    rows = {}
    for child in {pid, *idle.descendants(pid)}:
        proc = Path("/proc") / str(child)
        try:
            args = (proc / "cmdline").read_bytes().split(b"\0")
            if b"__postgres-supervisor" in args or (proc / "comm").read_text().strip() == "postgres":
                continue
            values = dict(line.split(":", 1) for line in (proc / "smaps_rollup").read_text().splitlines()[1:])
            rows[child] = (idle.stat(proc / "stat")[1], *(int(values[k].split()[0]) for k in ("Rss", "Pss")))
        except FileNotFoundError:
            continue
    return rows


def click(driver: GalleryDriver, point: Point) -> None:
    driver.move(*point)
    driver.button(1, True)
    driver.button(1, False)


def probe(driver: editing.EditorDriver, box: Rect) -> Callable[[], Image.Image]:
    x, y, w, h = box
    return driver.region_reader(round(x + driver.origin[0]), round(y + driver.origin[1]), round(w), round(h))


def changed(before: Image.Image, after: Image.Image, width: int, pixels: int) -> bool:
    delta = ImageChops.difference(before, after).convert("L").point(lambda v: 255 if v > 24 else 0)
    box = delta.getbbox()
    return bool(box and box[2] - box[0] >= width and delta.histogram()[255] >= pixels)


def visible_change(
    read: Callable[[], Image.Image], inject: Callable[[], None], width: int = 3, pixels: int = 4
) -> float:
    before = read()
    started = time.monotonic()
    inject()
    while time.monotonic() - started < 4:
        if changed(before, read(), width, pixels):
            return 1000 * (time.monotonic() - started)
        time.sleep(0.001)
    raise RuntimeError("No visible response in the measured region")


def summary(samples: list[float]) -> dict[str, float | list[float]]:
    return {
        "samples_ms": samples,
        "median_ms": statistics.median(samples),
        "p95_ms": sorted(samples)[math.ceil(0.95 * len(samples)) - 1],
    }


def visual_keys(driver: GalleryDriver, read: Callable[[], Image.Image], keys: str) -> dict[str, float | list[float]]:
    def measure_key(key: str) -> float:
        return visible_change(read, lambda: driver.key(key, settle=0))

    return summary([measure_key(key) for key in keys])


def new_page(api: Api) -> str:
    blocks = [{"id": f"speed-{i}", "type": "text", "text": f"Paragraph {i + 1}"} for i in range(500)]
    return cast(Page, api("/api/pages", {"title": "Typing sample", "content": blocks}))["id"]


def open_page(binary: Path, page: str) -> None:
    subprocess.run([binary, f"trame-desktop://page/{page}"], timeout=10, check=True)


def calibrate(
    driver: editing.EditorDriver,
    app: subprocess.Popen[bytes],
    bounds: Box,
    seed: Board,
    api: Api,
    binary: Path,
    appimage: bool,
) -> Locations | None:
    stage = "appimage" if appimage else "deb"
    wait_for(app, "painted card", lambda: board.painted_board(driver, bounds, board.CARD))
    wait_for(
        app,
        "all sessions painted",
        lambda: True if f"debug: sessions_board {len(seed['sessions'])}" in driver.logs() else None,
    )
    release = next(p for p in cast(list[Page], api("/api/pages")) if p["title"].startswith("Release plan"))
    driver.center("page-tree-" + release["id"])
    for database in cast(list[dict[str, str]], api("/api/udb")):
        if not database["page_id"]:
            driver.center("sidebar-db-" + database["id"])
    image = settled_image(app, bounds)
    image.save(SHOTS / f"m9-{stage}.png")
    if appimage:
        return None
    session = next(s for s in seed["sessions"] if "Checkout redesign" in s["title"])
    card = board.CARD + session["id"]
    cx, cy, _, _ = driver.rects()[card]

    def reference(box: Rect) -> PixelReference:
        return box, probe(driver, box)().tobytes()

    title = reference((cx + 6, cy + 6, 110, 20))
    point = board.card_title_point(driver, card)
    click(driver, point)
    driver.center("drawer-close")
    dx, dy, _, _ = driver.rects()["card-drawer"]
    drawer = (int(dx + 50), int(dy + 95), 300, 660)
    driver.click("drawer-close")
    open_page(binary, release["id"])
    driver.center("page-view-" + release["id"])
    driver.center("page-title")
    settled_image(app, bounds).save(SHOTS / "m9-page.png")
    page_id = new_page(api)
    open_page(binary, page_id)
    driver.hit("block-speed-0")
    driver.center("editor-speed-0")
    field = tuple(driver.rects()["editor-speed-0"])
    driver.key("grave", "Control_L")
    driver.wait(lambda: any(k.startswith("term-shell-") for k in driver.rects()), "terminal")
    pane = next(k for k in driver.rects() if k.startswith("term-shell-"))
    return Locations(title, point, drawer, field, tuple(driver.rects()[pane]))


def measure(
    driver: editing.EditorDriver,
    app: subprocess.Popen[bytes],
    api: Api,
    binary: Path,
    pid: int,
    pilot: Locations,
    home: Path,
    measurements: dict[str, object],
) -> None:
    time.sleep(2)
    before = idle_tree(pid)
    clock = time.monotonic()
    time.sleep(30)
    after = idle_tree(pid)
    elapsed = time.monotonic() - clock
    if before.keys() != after.keys():
        raise RuntimeError("Process tree changed during idle sample")
    ticks = sum(row[0] - before[p][0] for p, row in after.items())
    measurements.update(
        idle_seconds=elapsed,
        cpu_one_core_pct=100 * ticks / os.sysconf("SC_CLK_TCK") / elapsed,
        rss_kib=sum(v[1] for v in after.values()),
        pss_kib=sum(v[2] for v in after.values()),
        idle_pids=list(after),
    )
    read = probe(driver, pilot.drawer)
    closed = read()
    samples = []
    for _ in range(5):
        driver.move(*pilot.card_point)
        # Past GPUI's 400 ms double-click window: a second click opens the card in full.
        time.sleep(0.5)
        samples.append(visible_change(read, lambda: click(driver, pilot.card_point), width=30, pixels=500))
        driver.key("Escape")
        # The open drawer reflows the board: click again only once it has closed.
        wait_for(app, "drawer closed", lambda: None if changed(closed, read(), 30, 500) else True)
    measurements["drawer"] = summary(samples)
    page_id = new_page(api)
    open_page(binary, page_id)
    time.sleep(1)
    x, y, w, h = pilot.field
    click(driver, (x + 20, y + h / 2))
    time.sleep(0.3)
    driver.key("End")
    measurements["typing"] = visual_keys(driver, probe(driver, (x, y, w, h)), "r" * 100)
    wait_for(
        app,
        "100 typed glyphs saved",
        lambda: (
            True
            if cast(Page, api("/api/pages/" + page_id))["content"][0]["text"] == "Paragraph 1" + "r" * 100
            else None
        ),
    )
    driver.key("grave", "Control_L")
    time.sleep(1)
    x, y, _, _ = pilot.pane
    click(driver, (x + 30, y + 30))
    terminal.send(driver, "clear; touch ready; cat > echo.txt")
    wait_for(app, "canonical echo reader", lambda: True if (home / "ready").exists() else None)
    time.sleep(0.3)
    keys = "x" * 24
    measurements["terminal"] = visual_keys(driver, probe(driver, (x + 5, y + 5, 500, 22)), keys)
    driver.key("Return")
    driver.key("d", "Control_L")
    wait_for(app, "echo input", lambda: True if (home / "echo.txt").read_text() == keys + "\n" else None)


def exercise(
    binary: Path,
    appimage: bool,
    data: Path,
    pilot: Locations | None,
    measurements: dict[str, object],
    home: Path,
    trial: int,
) -> Locations | None:
    stage = "appimage" if appimage else "deb" if pilot is None else f"benchmark-{trial}"
    log = OUT / f"gpui-{stage}.log"
    args = [binary, "--appimage-extract-and-run"] if appimage else [binary]
    template = None
    started = time.monotonic()
    with capture.running(args, log) as app, contextlib.ExitStack() as cleanup:
        bounds = settled_bounds(app)
        driver = editing.EditorDriver(log, bounds[:2], SHOTS, capture.snapshot)
        cleanup.callback(driver.close)
        port = data / "demo/port.json"
        _, api = open_api(app, port, child_pids=idle.descendants(app.pid))
        pid = json.loads(port.read_text())["pid"]

        def stop_owned_process() -> None:
            if app.poll() is None and pid in {app.pid, *idle.descendants(app.pid)}:
                os.kill(pid, signal.SIGTERM)

        cleanup.callback(stop_owned_process)
        seed = wait_for(app, "seeded board", lambda: seeded_board(api))
        if pilot is not None:
            box, expected = pilot.card
            read = probe(driver, box)
            wait_for(app, "seeded card title pixels", lambda: True if read().tobytes() == expected else None)
            measurements["startup_ms"] = round(1000 * (time.monotonic() - started), 2)
        pg_pid = int((data / "demo/postgres/postmaster.pid").read_text().splitlines()[0])
        pg = Path(f"/proc/{pg_pid}/exe").resolve()
        exe = Path(f"/proc/{pid}/exe").resolve()
        if pg != (exe.parent / "postgres/lib/postgresql/18/bin/postgres").resolve():
            raise RuntimeError(f"Server {pg} outside package {exe}")
        if cast(dict[str, object], api("/api/status"))["dataDir"] != str(data / "demo/postgres"):
            raise RuntimeError("Incorrect package data directory")
        print(f"{stage}: app={exe} postgres={pg} sessions={len(seed['sessions'])}", flush=True)

        if pilot is None:
            template = calibrate(driver, app, bounds, seed, api, binary, appimage)
        elif trial == 1:
            measure(driver, app, api, binary, pid, pilot, home, measurements)
        os.kill(pid, signal.SIGTERM)
        if app.wait(timeout=20) or port.exists() or Path(f"/proc/{pg_pid}").exists():
            raise RuntimeError("Packaged app did not shut down cleanly")
    return template


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--binary", required=True, type=Path)
    parser.add_argument("--appimage", action="store_true")
    args = parser.parse_args()
    if os.environ.get("TRAME_ISOLATED") != "1" or os.environ.get("TRAME_DEMO") != "1":
        parser.error("use scripts/headless.sh --package")
    bundle = Path(os.environ["TRAME_LOCAL_DIR"]) / "demo/bundle.json"
    OUT.mkdir(parents=True, exist_ok=True)
    SHOTS.mkdir(parents=True, exist_ok=True)
    capture.WINDOW_TITLE = "Trame"
    capture.WINDOW_SIZE, capture.DISPLAY_SIZE = SIZE, (1600, 1000)
    records: list[dict[str, object]] = []
    pilot = None
    with capture.running(["kwin_x11", "--replace"], OUT / "package-kwin.log") as wm:
        capture.wait_for_wm(wm)
        for trial in range(1 if args.appimage else 4):
            measurements: dict[str, object] = {}
            with tempfile.TemporaryDirectory(prefix="gpui-m9-") as private, patch.dict(os.environ):
                home = Path(private)
                data = home / ".local/share/trame-desktop"
                (data / "demo").mkdir(parents=True, mode=0o700)
                shutil.copyfile(bundle, data / "demo/bundle.json")
                os.environ.update(HOME=private, TRACKER_PORT_FILE=str(home / "foreign-port"), TRAME_OFFLINE="1")
                for key in ["TRAME_ISOLATED", "XDG_DATA_HOME", "TRAME_PG_BIN"]:
                    os.environ.pop(key, None)
                if pilot is not None:
                    for key in ["TRAME_DESKTOP_TRACE_XTEST", "TRAME_DESKTOP_TRACE_COMMITS"]:
                        os.environ.pop(key, None)
                locations = exercise(args.binary.absolute(), args.appimage, data, pilot, measurements, home, trial)
                if locations is not None:
                    pilot = locations
                if (home / "foreign-port").exists() or (home / ".local/share/trame").exists():
                    raise RuntimeError("Foreign workspace or port file created")
                if measurements:
                    records.append(measurements)
                    (OUT / "gpui.json").write_text(json.dumps(records, indent=2) + "\n")
                    print(json.dumps(measurements), flush=True)


if __name__ == "__main__":
    main()
