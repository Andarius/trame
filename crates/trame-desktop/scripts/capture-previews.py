import argparse
import json
import os
import re
import socket
import subprocess
import time
from collections import Counter
from pathlib import Path

import capture
from capture import ROOT, SHOTS, running, wait_for_wm
from capture_m1b import GalleryDriver
from capture_workspace import SIZE, open_api, seeded_board, settled_bounds, settled_image, wait_for
from preview_fixtures import PREVIEWS, Seeded, seed_previews


class Trace:
    def __init__(self, log: Path):
        self.log = log

    def text(self, after: int = 0) -> str:
        return self.log.read_text(errors="replace")[after:]

    def mark(self) -> int:
        return len(self.text())

    def framed(self, after: int = 0) -> set[str]:
        return set(re.findall(r"webview_frame node=(\d+)", self.text(after)))

    def loads(self, after: int = 0) -> Counter[str]:
        return Counter(re.findall(r"^webview_load node=(\d+) ", self.text(after), re.M))

    def settled(self) -> None:
        """Waits until every loaded preview has a frame or a fallback, or no frame arrives for 2 s."""
        seen, changed = -1, time.monotonic()
        while time.monotonic() - changed < 2:
            text = self.text()
            pending = len(self.loads()) - len(self.framed()) - text.count(" onUnavailable ")
            if pending <= 0:
                return
            if (count := text.count("webview_frame")) != seen:
                seen, changed = count, time.monotonic()
            time.sleep(0.1)

    def check(self, step: str, after: int, framed: int) -> None:
        """Fails on a source fallback, a reloaded preview or fewer than `framed` previews with a frame."""
        failures = re.findall(r"^trame_event=\d+ onUnavailable (.+)$", self.text(after), re.M)
        reloads = {node: n for node, n in self.loads(after).items() if n > 1}
        sizes = re.findall(r"^webview_frame node=\d+ size=(\S+)$", self.text(after), re.M)
        done = len(self.framed(after))
        print(f"{step}: framed={done} loads={sum(self.loads(after).values())} sizes={sizes} failures={failures}",
              flush=True)
        if failures or reloads or done < framed:
            raise RuntimeError(f"{step}: {done}/{framed} framed, reloads {reloads}, fallbacks {failures}")


def seed(app: subprocess.Popen[bytes], local: Path) -> Seeded:
    _, api = open_api(app, local / "demo/port.json")
    wait_for(app, "seeded demo", lambda: seeded_board(api))
    return seed_previews(api, local / "reports")


def run_x11(app: subprocess.Popen[bytes], log: Path, local: Path, suffix: str) -> None:
    bounds = settled_bounds(app)
    driver = GalleryDriver(log, bounds[:2], SHOTS, capture.snapshot)
    trace = Trace(log)

    def save(name: str) -> None:
        settled_image(app, bounds).save(SHOTS / name)
        print(SHOTS / name, flush=True)

    def scroll_through(prefix: str) -> None:
        for i in range(1, 30):
            trace.settled()
            save(f"{prefix}-{i}{suffix}.png")
            last = driver.rects().get("block-folder-block")
            if last and last[1] + last[3] <= SIZE[1]:
                return
            driver.move(900, 500)
            for _ in range(8):
                driver.button(5, True)
                driver.button(5, False)
                time.sleep(0.02)
            time.sleep(1.2)
        raise RuntimeError("The preview page did not reach its last block")

    def scroll_top() -> None:
        for _ in range(40):
            # Edit mode sits in the header's ⋯ menu.
            more = driver.rects().get("page-more")
            if more and more[1] > 100:
                return
            driver.move(900, 500)
            for _ in range(8):
                driver.button(4, True)
                driver.button(4, False)
                time.sleep(0.02)
            time.sleep(0.3)
        raise RuntimeError("The preview page did not scroll back to its title")

    try:
        seeded = seed(app, local)
        page = "page-tree-" + seeded["page"]
        wait_for(app, page, lambda: True if page in driver.rects() else None)
        mark = trace.mark()
        driver.click(page)
        driver.wait(lambda: "page-view-" + seeded["page"] in driver.rects(), "preview page")
        time.sleep(2)
        scroll_through("previews-edit")
        time.sleep(2)
        trace.check("edit", mark, PREVIEWS)
        scroll_top()
        mark = trace.mark()
        driver.click("page-more")
        driver.click("page-edit-toggle")
        time.sleep(2)
        scroll_through("previews-read")
        time.sleep(2)
        trace.check("read", mark, PREVIEWS)
        # Explore previews the first report on its own, possibly before the row is clicked
        mark = trace.mark()
        driver.click("rail-explore")
        for name, shot in ((f"explore-report-{seeded['report']}", "report"), (f"explore-file-{seeded['file']}", "file")):
            wait_for(app, name, lambda: True if name in driver.rects() else None)
            if shot != "report":
                mark = trace.mark()
            driver.click(name)
            wait_for(app, f"{shot} preview", lambda: True if trace.framed(mark) else None)
            save(f"previews-explore-{shot}{suffix}.png")
            trace.check(f"explore {shot}", mark, 1)
    finally:
        driver.close()


def run_wayland(binary: Path, local: Path, log: Path, suffix: str) -> None:
    sock = "trame-previews"
    config = Path(os.environ.get("XDG_CONFIG_HOME", Path.home() / ".config")).resolve()
    if not config.is_relative_to(ROOT / ".scratch"):
        raise RuntimeError("Launch through scripts/headless.sh --previews --wayland")
    with running(["kwin_wayland", "--virtual", "--no-lockscreen", "--width", "2880", "--height", "1800",
                  "--socket", sock], SHOTS / "previews-wayland-kwin.log") as wm:
        path = Path(os.environ["XDG_RUNTIME_DIR"]) / sock
        wait_for(wm, "private Wayland display", lambda: True if path.is_socket() else None)
        os.environ.update(WAYLAND_DISPLAY=sock, GDK_BACKEND="wayland")
        # WebKit snapshots offscreen views at the monitor's scale.
        outputs = json.loads(subprocess.check_output(["kscreen-doctor", "-j"], text=True, timeout=10,
                                                     stderr=subprocess.DEVNULL))["outputs"]
        subprocess.run(["kscreen-doctor", f"output.{outputs[0]['name']}.scale.2"], check=True, timeout=10,
                       capture_output=True)
        with running([binary], log) as app:
            seeded = seed(app, local)
            opener = next(local.rglob(".gpui-open"))
            trace = Trace(log)
            mark = trace.mark()
            # The absolute socket path exceeds sockaddr_un.
            cwd = os.getcwd()
            os.chdir(opener.parent)
            try:
                with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as link:
                    link.sendto(f"trame-desktop://page/{seeded['page']}".encode(), opener.name)
            finally:
                os.chdir(cwd)
            wait_for(app, "page previews", lambda: True if trace.loads(mark) else None)
            # A rejected snapshot shows the source fallback after the helper's 15 s deadline.
            time.sleep(17)
            trace.check("wayland scale 2", mark, len(trace.loads(mark)))
            shot = SHOTS / f"previews-wayland{suffix}.png"
            taken = subprocess.run(["spectacle", "-b", "-n", "-f", "-o", shot], capture_output=True, timeout=30)
            print(shot if taken.returncode == 0 and shot.exists() else "No Wayland screenshot: spectacle failed",
                  flush=True)


def main() -> None:
    parser = argparse.ArgumentParser(description="Capture every HTML preview type on isolated demo data.")
    parser.add_argument("--binary", type=Path, default=ROOT.parents[1] / "target/release/trame-desktop")
    parser.add_argument("--wayland", action="store_true", help="Open the page on a scale-2 virtual Wayland output")
    parser.add_argument("--theme", choices=("light", "dark"), default="light")
    args = parser.parse_args()
    if [os.getenv(k) for k in ("TRAME_ISOLATED", "TRAME_DEMO", "TRACKER_PORT")] != ["1", "1", "0"]:
        parser.error("Launch through scripts/headless.sh --previews")
    local = Path(os.environ["TRAME_LOCAL_DIR"])
    if (local / "demo/port.json").exists():
        parser.error("Expected a fresh isolated database")
    os.environ["TRAME_DESKTOP_TRACE_XTEST"] = "1"
    SHOTS.mkdir(parents=True, exist_ok=True)
    (local / "gpui-preferences.json").write_text(
        json.dumps({"trame:native-appearance": json.dumps({"theme": args.theme, "scale": 1})}))
    suffix = "" if args.theme == "light" else "-dark"
    log = SHOTS / (f"previews-wayland{suffix}.log" if args.wayland else f"previews{suffix}.log")
    if args.wayland:
        run_wayland(args.binary.resolve(), local, log, suffix)
        return
    capture.WINDOW_TITLE = "Trame"
    capture.WINDOW_SIZE = SIZE
    capture.DISPLAY_SIZE = (1600, 1000)
    with running(["kwin_x11", "--replace"], SHOTS / "previews-kwin.log") as wm:
        wait_for_wm(wm)
        with running([args.binary.resolve()], log) as app:
            run_x11(app, log, local, suffix)


if __name__ == "__main__":
    main()
