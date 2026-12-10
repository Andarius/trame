import argparse
import importlib
import os
import time
from pathlib import Path

from PIL import Image, ImageChops

import capture
from capture import ROOT, SHOTS, running, wait_for_wm
from capture_m1b import GalleryDriver

board = importlib.import_module("capture-board")
idle = importlib.import_module("capture-idle")
terminal = importlib.import_module("capture-terminal")


def phases(bounds: capture.Box, seconds: float) -> list[Image.Image]:
    """Distinct pane images seen while a focused shell sits idle, sampled every 150 ms."""
    left, top, right, bottom = bounds
    seen: list[Image.Image] = []
    end = time.monotonic() + seconds
    while time.monotonic() < end:
        _, shot = capture.snapshot()
        pane = shot.crop((left, top, right, bottom))
        if not any(ImageChops.difference(pane, other).getbbox() is None for other in seen):
            seen.append(pane)
        time.sleep(0.15)
    return seen


def run(app, log: Path, args: argparse.Namespace) -> None:
    bounds = board.settled_bounds(app)
    _, api = board.open_api(app, Path(os.environ["TRAME_LOCAL_DIR"]) / "demo/port.json")
    board.wait_for(app, "demo seed", lambda: board.seeded_board(api))
    driver = GalleryDriver(log, bounds[:2], SHOTS, capture.snapshot)
    trace = terminal.Trace(log, app)
    try:
        board.wait_for(app, "board", lambda: board.painted_board(driver, bounds, board.CARD))
        driver.click("agents-toggle")
        driver.click("term-new")
        driver.center("term-open-here")
        driver.click("term-open-here")
        trace.wait(0, terminal.re.compile(rb'onConnection \{"state":"connected"\}'), "native PTY attach")
        pane = next(name for name in driver.rects() if name.startswith("term-shell-"))
        driver.click(pane)
        time.sleep(3)
        seen = phases(bounds, 4)
        for index, image in enumerate(seen[:2]):
            path = SHOTS / f"caret-phase-{index}.png"
            image.save(path)
            print(path, flush=True)
        print(f"caret_distinct_pane_images={len(seen)}", flush=True)
        idle.sample(app.pid, args.seconds, log)
    finally:
        driver.close()


def main() -> None:
    capture.WINDOW_TITLE = "Trame"
    capture.WINDOW_SIZE = board.SIZE
    capture.DISPLAY_SIZE = (1600, 1000)
    parser = argparse.ArgumentParser(description="Show both caret phases of a focused idle shell and its idle CPU.")
    parser.add_argument("--binary", type=Path, default=ROOT.parents[1] / "target/release/trame-desktop")
    parser.add_argument("--seconds", type=float, default=20)
    args = parser.parse_args()
    SHOTS.mkdir(parents=True, exist_ok=True)
    log = SHOTS / "caret.log"
    with running(["kwin_x11", "--replace"], SHOTS / "caret-kwin.log") as wm:
        wait_for_wm(wm)
        with running([args.binary.resolve()], log) as app:
            run(app, log, args)


if __name__ == "__main__":
    main()
