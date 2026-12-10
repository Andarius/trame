import argparse
import importlib
import math
import os
import re
import subprocess
import time
from collections import Counter
from pathlib import Path

import capture
from capture import ROOT, running, wait_for_wm, xclick
from capture_m1b import GalleryDriver

board = importlib.import_module("capture-board")
PROC = Path("/proc")


def stat(path: Path) -> tuple[str, int]:
    _, record = path.read_text().split("(", 1)
    name, rest = record.rsplit(")", 1)
    fields = rest.split()
    return name, int(fields[11]) + int(fields[12])


def descendants(pid: int) -> set[int]:
    children = set()
    for task in (PROC / str(pid) / "task").glob("*/children"):
        try:
            children.update(int(child) for child in task.read_text().split())
        except FileNotFoundError:
            continue
    return children.union(*(descendants(child) for child in children))


def sample(pid: int, seconds: float, log: Path) -> None:
    process = PROC / str(pid)
    files = sorted((process / "task").glob("*/stat"), key=lambda path: int(path.parent.name))
    files.extend(PROC / str(child) / "stat" for child in sorted(descendants(pid)))
    before = {}
    for path in files:
        try:
            before[path] = stat(path)[1]
        except FileNotFoundError:
            continue
    with log.open("rb") as reader:
        offset = reader.seek(0, os.SEEK_END)
        ticks = stat(process / "stat")[1]
        start = time.monotonic()
        time.sleep(seconds)
        elapsed = time.monotonic() - start
        difference = stat(process / "stat")[1] - ticks
        lines = reader.read(log.stat().st_size - offset).splitlines()
        scale = 100 / (os.sysconf("SC_CLK_TCK") * elapsed)
        rss = next(line.split()[1] for line in (process / "status").read_text().splitlines() if line.startswith("VmRSS:"))
        print(f"idle_seconds={elapsed:.3f} idle_ticks={difference} cpu_percent_one_core={difference * scale:.3f} rss_kib={rss}")
        for path, previous in before.items():
            try:
                name, ticks = stat(path)
            except FileNotFoundError:
                continue
            role = "child" if path.parent.parent == PROC else "thread"
            print(f"{role}={name!r} id={path.parent.name} ticks={ticks - previous} cpu_percent={(ticks - previous) * scale:.3f}")

        commits = paints = terminal_paints = 0
        requests: Counter[tuple[str, str]] = Counter()
        for line in lines:
            line = line.decode(errors="replace")
            commits += line.startswith("trame_commit=")
            paints += line.startswith("trame_bounds=")
            terminal_paints += line.startswith("trame_terminal_paint")
            if line.startswith("trame_event=0 __trameIoEvent "):
                response = re.search(r'"status":(\d+).*?"url":"http://127\.0\.0\.1:\d+([^"]+)"', line)
                if response:
                    requests[(response[2], response[1])] += 1
        responses = " ".join(f"{path}={count}x{status}" for (path, status), count in sorted(requests.items()))
        print(f"commits={commits} paints={paints} terminal_paints={terminal_paints} responses={responses}", flush=True)


def run_idle(app: subprocess.Popen[bytes], log: Path, port_file: Path, args: argparse.Namespace) -> None:
    bounds = board.settled_bounds(app)
    _, api = board.open_api(app, port_file)
    data = board.wait_for(app, "seeded board", lambda: board.seeded_board(api))
    driver = GalleryDriver(log, bounds[:2], log.parent, capture.snapshot)
    try:
        board.wait_for(
            app, "seeded board commit",
            lambda: f"debug: sessions_board {len(data['sessions'])}" in driver.logs().splitlines() or None,
        )
        board.wait_for(app, "board paint", lambda: board.painted_board(driver, bounds, board.CARD))
        for name in args.open_id:
            driver.click(name)
            board.settled_image(app, bounds)
        if args.ready_id:
            driver.wait(lambda: args.ready_id in driver.rects(), args.ready_id)
        for marker in args.ready_log:
            driver.wait(lambda: marker in driver.logs(), marker)
        board.settled_image(app, bounds)
        time.sleep(2)
        sample(app.pid, args.seconds, log)
        pg = int((port_file.parent / "postgres/postmaster.pid").read_text().splitlines()[0])
        supervisor = int((PROC / str(pg) / "status").read_text().split("PPid:")[1].split()[0])
        _, top, right, _ = bounds
        xclick(right - 12, top - 12)
        if app.wait(timeout=12) != 0 or port_file.exists() or any((PROC / str(pid)).exists() for pid in (pg, supervisor)):
            raise RuntimeError("The isolated app did not shut down cleanly")
    finally:
        driver.close()


def main() -> None:
    capture.WINDOW_TITLE = "Trame"
    capture.WINDOW_SIZE = board.SIZE
    capture.DISPLAY_SIZE = (1600, 1000)
    parser = argparse.ArgumentParser(description="Measure idle CPU on the isolated Trame board.")
    parser.add_argument("--binary", type=Path, default=ROOT / os.environ.get("CARGO_TARGET_DIR", "target") / "release/trame-desktop")
    parser.add_argument("--seconds", type=float, default=30)
    parser.add_argument("--log", type=Path, default=capture.SHOTS / "m4-idle.log")
    parser.add_argument("--open-id", action="append", default=[], help="Click a named element before sampling (repeatable)")
    parser.add_argument("--ready-id", help="Wait for this element after opening a view")
    parser.add_argument("--ready-log", action="append", default=[], help="Wait for an app log marker (repeatable)")
    args = parser.parse_args()
    binary = args.binary.resolve()
    if not os.access(binary, os.X_OK) or not math.isfinite(args.seconds) or args.seconds <= 0:
        parser.error("expected an executable binary and a positive sample duration")
    if os.environ.get("TRAME_ISOLATED") != "1" or os.environ.get("TRAME_DEMO") != "1" or os.environ.get("TRACKER_PORT") != "0":
        parser.error("run through scripts/headless.sh --idle-profile for an isolated demo")
    port_file = Path(os.environ["TRAME_LOCAL_DIR"]) / "demo/port.json"
    if port_file.exists():
        parser.error("expected a fresh isolated demo workspace")
    args.log = args.log.resolve()
    args.log.parent.mkdir(parents=True, exist_ok=True)
    wm_log = args.log.with_suffix(".kwin.log")
    try:
        with running(["kwin_x11", "--replace"], wm_log) as wm:
            wait_for_wm(wm)
            with running([binary], args.log) as app:
                run_idle(app, args.log, port_file, args)
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as exc:
        parser.exit(1, f"{exc}\nTrame log: {args.log}\nKWin log: {wm_log}\n")


if __name__ == "__main__":
    main()
