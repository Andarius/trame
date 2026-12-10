import argparse
import json
import os
import subprocess
import time
from pathlib import Path

from PIL import Image

import capture
from capture import ROOT, SHOTS, running, wait_for_wm
from capture_m1b import GalleryDriver
from capture_workspace import SIZE, open_api, screenshot, seeded_board, settled_bounds, settled_image, wait_for

OUT = ROOT / ".scratch" / "parity-shell"


def save(image: Image.Image, name: str) -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    image.save(OUT / f"native-{name}.png")
    print(OUT / f"native-{name}.png", flush=True)


def rect(driver: GalleryDriver, name: str) -> bool:
    return name in driver.rects()


def theme_steps(app: subprocess.Popen[bytes], driver: GalleryDriver, bounds: capture.Box, theme: str) -> None:
    """The shell screens in one theme: Sessions toolbar menus, Keymap page, a remapped shortcut."""
    # Sessions board with the toolbar
    driver.move(SIZE[0] - 5, SIZE[1] - 5)
    wait_for(app, "session toolbar", lambda: True if rect(driver, "session-display") else None)
    save(settled_image(app, bounds), f"{theme}-board")
    driver.click("session-display")
    time.sleep(0.4)
    save(settled_image(app, bounds), f"{theme}-display")
    driver.key("Escape")
    time.sleep(0.2)
    driver.click("session-views")
    time.sleep(0.4)
    save(settled_image(app, bounds), f"{theme}-views")
    driver.key("Escape")
    time.sleep(0.2)
    driver.click("tab-list")
    wait_for(app, "list view", lambda: True if rect(driver, "session-display") else None)
    driver.click("session-display")
    time.sleep(0.4)
    save(settled_image(app, bounds), f"{theme}-list-display")
    driver.key("Escape")
    driver.click("tab-board")
    # Keymap page
    driver.click("rail-settings")
    driver.click("settings-nav-keymap")
    wait_for(app, "keymap page", lambda: True if rect(driver, "keymap-app.find") else None)
    time.sleep(0.4)
    save(settled_image(app, bounds), f"{theme}-keymap")


def remap(app: subprocess.Popen[bytes], driver: GalleryDriver, bounds: capture.Box, theme: str) -> None:
    """Remap Find anything to Ctrl+K, then check Ctrl+K opens the palette and Ctrl+P no longer does."""
    driver.click("rail-settings")
    driver.click("settings-nav-keymap")
    wait_for(app, "keymap page", lambda: True if rect(driver, "keymap-app.find") else None)
    driver.click("keymap-add-button-app.find")
    wait_for(app, "recorder", lambda: True if rect(driver, "keymap-add-app.find") else None)
    driver.key("k", "Control_L")
    time.sleep(0.4)
    save(settled_image(app, bounds), f"{theme}-remapped")
    driver.click("keymap-remove-app.find-Mod+P")
    driver.click("rail-sessions")
    driver.key("p", "Control_L")
    time.sleep(0.4)
    if rect(driver, "palette-input"):
        raise RuntimeError("Ctrl+P still opens the palette after the remap")
    driver.key("k", "Control_L")
    wait_for(app, "the palette on the new shortcut", lambda: True if rect(driver, "palette-input") else None)
    save(settled_image(app, bounds), f"{theme}-palette-ctrl-k")
    print("remap_verified Ctrl+K opens the palette; Ctrl+P does not", flush=True)
    driver.key("Escape")


def run(app: subprocess.Popen[bytes], log: Path, port_file: Path, theme: str, reference: Path | None) -> None:
    bounds = settled_bounds(app)
    driver = GalleryDriver(log, bounds[:2], SHOTS, capture.snapshot)
    try:
        origin, api = open_api(app, port_file)
        wait_for(app, "the seeded demo board", lambda: seeded_board(api))
        time.sleep(2)
        theme_steps(app, driver, bounds, theme)
        if reference:
            OUT.mkdir(parents=True, exist_ok=True)
            subprocess.run(["node", ROOT / "scripts/capture-shell-reference.mjs", reference, origin, OUT, theme], check=True, timeout=120)
        remap(app, driver, bounds, theme)
        _, top, right, _ = bounds
        capture.xclick(right - 12, top - 12)
        app.wait(timeout=12)
    finally:
        driver.close()


def main() -> None:
    capture.WINDOW_TITLE = "Trame"
    capture.WINDOW_SIZE = SIZE
    capture.DISPLAY_SIZE = (1600, 1000)
    parser = argparse.ArgumentParser(description="Capture the shell screens via headless.sh --shell.")
    target = ROOT / os.environ.get("CARGO_TARGET_DIR", "target")
    parser.add_argument("--binary", type=Path, default=target / "release" / "trame-desktop")
    parser.add_argument("--reference", type=Path, metavar="APP_WEB", help="Built web app directory for the Chromium comparison")
    parser.add_argument("--theme", choices=["light", "dark"], default="light")
    args = parser.parse_args()
    if os.environ.get("TRAME_ISOLATED") != "1":
        parser.error("run through scripts/headless.sh --shell")
    port_file = Path(os.environ["TRAME_LOCAL_DIR"]) / "demo/port.json"
    if args.reference:
        args.reference = args.reference.resolve()
        os.environ["TRAME_WEB_DIR"] = str(args.reference / "dist")
    (Path(os.environ["TRAME_LOCAL_DIR"]) / "gpui-preferences.json").write_text(
        json.dumps({"trame:native-appearance": json.dumps({"theme": args.theme, "scale": 1})}))
    SHOTS.mkdir(parents=True, exist_ok=True)
    log = SHOTS / "shell.log"
    wm_log = SHOTS / "shell-kwin.log"
    try:
        with running(["kwin_x11", "--replace"], wm_log) as wm:
            wait_for_wm(wm)
            with running([args.binary.resolve()], log) as app:
                run(app, log, port_file, args.theme, args.reference)
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as exc:
        parser.exit(1, f"{exc}\nTrame log: {log}\nKWin log: {wm_log}\n")


if __name__ == "__main__":
    main()
