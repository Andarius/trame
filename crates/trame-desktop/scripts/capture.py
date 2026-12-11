import argparse
import ctypes
import io
import math
import os
import re
import subprocess
import time
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path

from PIL import Image, ImageChops

ROOT = Path(__file__).resolve().parents[1]
SHOTS = ROOT / ".scratch" / "shots"
WINDOW_TITLE = "Trame Gallery"
WINDOW_SIZE = (900, 560)
DISPLAY_SIZE = (1000, 700)
DEADLINE_SECONDS = 30

type Box = tuple[int, int, int, int]


def ensure_private_session() -> None:
    """Refuse to start a nested KWin on the desktop's config or D-Bus session."""
    config = os.environ.get("XDG_CONFIG_HOME")
    if not config or Path(config).resolve() == (Path.home() / ".config").resolve():
        raise RuntimeError("kwin_x11 would rewrite the desktop's KDE config: launch through scripts/headless.sh")
    owner = subprocess.run(
        ["dbus-send", "--session", "--print-reply", "--dest=org.freedesktop.DBus", "/org/freedesktop/DBus",
         "org.freedesktop.DBus.NameHasOwner", "string:org.kde.kglobalaccel"],
        capture_output=True, text=True, timeout=3, check=False,
    )
    # its exit marks the desktop KWin's shortcuts inactive (Alt+Tab and the rest)
    if "boolean true" in owner.stdout:
        raise RuntimeError("kwin_x11 would join the desktop's D-Bus session: launch through scripts/headless.sh")


@contextmanager
def running(command: list[str | Path], log: Path) -> Iterator[subprocess.Popen[bytes]]:
    if command[0] == "kwin_x11":
        ensure_private_session()
    with log.open("wb") as output, subprocess.Popen(
        command, cwd=ROOT, stdout=output, stderr=subprocess.STDOUT
    ) as process:
        try:
            yield process
        finally:
            if process.poll() is None:
                process.terminate()
                try:
                    process.wait(timeout=4)
                except subprocess.TimeoutExpired:
                    process.kill()


def wait_for_wm(process: subprocess.Popen[bytes]) -> None:
    deadline = time.monotonic() + 5
    while process.poll() is None and time.monotonic() < deadline:
        status = subprocess.check_output(["xprop", "-root", "_NET_SUPPORTING_WM_CHECK"], text=True, timeout=3)
        if "window id" in status:
            return
        time.sleep(0.05)
    raise RuntimeError("KWin did not take ownership of the X11 display")


def window_bounds() -> Box | None:
    info = subprocess.run(
        ["xwininfo", "-name", WINDOW_TITLE], capture_output=True, text=True, timeout=3
    )
    if info.returncode or "Map State: IsViewable" not in info.stdout:
        return None
    values = dict(re.findall(r"^\s*(Absolute upper-left [XY]|Width|Height):\s*(-?\d+)$", info.stdout, re.M))
    left = int(values["Absolute upper-left X"])
    top = int(values["Absolute upper-left Y"])
    width, height = int(values["Width"]), int(values["Height"])
    if (width, height) != WINDOW_SIZE:
        raise RuntimeError(f"Expected a {WINDOW_SIZE[0]}x{WINDOW_SIZE[1]} gallery, got {width}x{height}")
    right, bottom = left + width, top + height
    if left < 0 or top < 0 or right > DISPLAY_SIZE[0] or bottom > DISPLAY_SIZE[1]:
        raise RuntimeError(f"Gallery extends beyond the X11 display: {left}, {top}, {right}, {bottom}")
    return left, top, right, bottom


def snapshot() -> tuple[bytes, Image.Image]:
    png = subprocess.check_output(["import", "-window", "root", "-silent", "png:-"], timeout=5)
    with Image.open(io.BytesIO(png)) as image:
        return png, image.convert("RGB")


def xclick(x: int, y: int) -> None:
    x11 = ctypes.CDLL("libX11.so.6")
    xtst = ctypes.CDLL("libXtst.so.6")
    x11.XOpenDisplay.argtypes = [ctypes.c_char_p]
    x11.XOpenDisplay.restype = ctypes.c_void_p
    x11.XCloseDisplay.argtypes = [ctypes.c_void_p]
    x11.XSync.argtypes = [ctypes.c_void_p, ctypes.c_int]
    xtst.XTestFakeMotionEvent.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_ulong]
    xtst.XTestFakeButtonEvent.argtypes = [ctypes.c_void_p, ctypes.c_uint, ctypes.c_int, ctypes.c_ulong]
    display = x11.XOpenDisplay(None)
    if not display:
        raise RuntimeError("Cannot open the X11 display for input")
    try:
        if not xtst.XTestFakeMotionEvent(display, -1, x, y, 0):
            raise RuntimeError("XTest pointer motion failed")
        for pressed in (True, False):
            if not xtst.XTestFakeButtonEvent(display, 1, pressed, 0):
                raise RuntimeError("XTest button event failed")
        x11.XSync(display, False)
    finally:
        x11.XCloseDisplay(display)


def commit_count(log: Path) -> int:
    commits = re.findall(r"^trame_commit=(\d+)$", log.read_text(errors="replace"), re.M)
    return int(commits[-1]) if commits else 0


def wait_for_paint(
    app: subprocess.Popen[bytes],
    log: Path,
    *,
    after_commit: int = 0,
    region: Box | None = None,
    before: Image.Image | None = None,
) -> tuple[bytes, Image.Image, Box]:
    deadline = time.monotonic() + DEADLINE_SECONDS
    previous: Image.Image | None = None
    previous_bounds: Box | None = None
    while app.poll() is None and time.monotonic() < deadline:
        bounds = window_bounds()
        if bounds is not None and commit_count(log) > after_commit:
            left, top, right, bottom = bounds
            client = region or (left + 12, top + 12, right - 12, bottom - 12)
            png, image = snapshot()
            pixels = image.crop(client)
            if before is None:
                changed = any(low != high for low, high in pixels.getextrema())
            else:
                changed = ImageChops.difference(before.crop(client), pixels).getbbox() is not None
            if changed:
                if (
                    previous is not None
                    and bounds == previous_bounds
                    and ImageChops.difference(previous, pixels).getbbox() is None
                    and window_bounds() == bounds
                ):
                    return png, image, bounds
                previous = pixels
                previous_bounds = bounds
                time.sleep(0.05)
                continue
        previous = None
        time.sleep(0.05)
    paint = "Post-click" if before is not None else "Initial"
    raise RuntimeError(f"{paint} gallery paint did not stabilize (app exit status {app.poll()})")


def cpu_sample(app: subprocess.Popen[bytes], seconds: float) -> None:
    stat = Path(f"/proc/{app.pid}/stat")

    def ticks() -> int:
        fields = stat.read_text().rsplit(")", 1)[1].split()
        return int(fields[11]) + int(fields[12])

    before = ticks()
    started = time.monotonic()
    time.sleep(seconds)
    after = ticks()
    elapsed = time.monotonic() - started
    if app.poll() is not None:
        raise RuntimeError(f"Gallery exited during the idle sample (status {app.returncode})")
    percent = 100 * (after - before) / (os.sysconf("SC_CLK_TCK") * elapsed)
    print(f"idle_seconds={elapsed:.3f} idle_ticks={after - before} cpu_percent_one_core={percent:.3f}")


def main() -> None:
    parser = argparse.ArgumentParser(description="Capture the Trame gallery via scripts/headless.sh.")
    target = ROOT.parents[1] / os.environ.get("CARGO_TARGET_DIR", "target")
    parser.add_argument("--binary", type=Path, default=target / "release" / "trame-desktop")
    parser.add_argument("--name", default="gallery", help="Output filename stem under .scratch/shots")
    parser.add_argument("--click", nargs=2, type=int, metavar=("X", "Y"), help="Click inside the app client")
    parser.add_argument("--expect-change", nargs=4, type=int, metavar=("X", "Y", "W", "H"),
                        help="Client-relative rectangle to check after the click")
    parser.add_argument("--idle", type=float, metavar="SECONDS", help="Measure the app's idle CPU")
    parser.add_argument("--m1b", action="store_true", help="Exercise the native gallery with XTest and measure scrolling")
    args = parser.parse_args()
    if args.m1b:
        os.environ.update(TRAME_DESKTOP_TRACE_XTEST="1", TRAME_DESKTOP_TRACE_SCROLL_FRAMES="1", TRAME_DESKTOP_SCREEN="gallery")
        args.name = "m1b-gallery"
    if not re.fullmatch(r"[A-Za-z0-9_-]+", args.name):
        parser.error("--name must contain only ASCII letters, digits, underscores or hyphens")
    if args.click and not (0 <= args.click[0] < WINDOW_SIZE[0] and 0 <= args.click[1] < WINDOW_SIZE[1]):
        parser.error("--click is outside the 900x560 app client")
    if args.expect_change:
        x, y, width, height = args.expect_change
        if (
            not args.click
            or x < 0
            or y < 0
            or width <= 0
            or height <= 0
            or x + width > WINDOW_SIZE[0]
            or y + height > WINDOW_SIZE[1]
        ):
            parser.error("--expect-change requires --click and a rectangle inside the app client")
    if args.idle is not None and (not math.isfinite(args.idle) or args.idle <= 0):
        parser.error("--idle must be positive and finite")
    binary = args.binary.resolve()
    if not binary.is_file() or not os.access(binary, os.X_OK):
        parser.error(f"gallery binary is not executable: {binary}")

    SHOTS.mkdir(parents=True, exist_ok=True)
    first_shot = SHOTS / f"{args.name}.png"
    clicked_shot = SHOTS / f"{args.name}-clicked.png"
    app_log = SHOTS / f"{args.name}.log"
    wm_log = SHOTS / f"{args.name}-kwin.log"
    first_shot.unlink(missing_ok=True)
    clicked_shot.unlink(missing_ok=True)
    try:
        with running(["kwin_x11", "--replace"], wm_log) as wm:
            wait_for_wm(wm)
            if args.m1b:
                subprocess.run(["setxkbmap", "-layout", "us", "-variant", "intl"], check=True)
            with running([binary], app_log) as app:
                png, image, bounds = wait_for_paint(app, app_log)
                if args.m1b:
                    from capture_m1b import GalleryDriver, run_gallery
                    driver = GalleryDriver(app_log, bounds[:2], SHOTS, snapshot)
                    try:
                        run_gallery(driver)
                    finally:
                        driver.close()
                else:
                    first_shot.write_bytes(png)
                    print(first_shot, flush=True)
                if args.click:
                    left, top, _, _ = bounds
                    x, y = args.click
                    region = None
                    if args.expect_change:
                        rx, ry, width, height = args.expect_change
                        region = (left + rx, top + ry, left + rx + width, top + ry + height)
                    before_commit = commit_count(app_log)
                    xclick(left + x, top + y)
                    png, _, _ = wait_for_paint(app, app_log, after_commit=before_commit, region=region, before=image)
                    clicked_shot.write_bytes(png)
                    print(clicked_shot, flush=True)
                if args.idle is not None:
                    # Lavapipe workers can stay busy briefly after the last visible paint.
                    time.sleep(2)
                    cpu_sample(app, args.idle)
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as exc:
        parser.exit(1, f"{exc}\nGallery log: {app_log}\nKWin log: {wm_log}\n")


if __name__ == "__main__":
    main()
