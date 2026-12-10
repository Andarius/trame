import argparse
import ctypes
import json
import os
import re
import statistics
import subprocess
import time
from collections.abc import Callable
from pathlib import Path
from typing import cast
from urllib.request import ProxyHandler, Request, build_opener

from PIL import Image, ImageChops, ImageDraw

import capture
from capture import ROOT, SHOTS, running, wait_for_wm
from capture_m1b import GalleryDriver
from capture_workspace import SIZE, Api, open_api, seeded_board, settled_bounds, settled_image, wait_for

OUT = ROOT / ".scratch" / "parity-notebook"
BOOK = "analysis.ipynb"
CODE = "print(6 * 7)"
KEYSYMS = {" ": "space", "(": "parenleft", ")": "parenright", "*": "asterisk", "=": "equal", "'": "apostrophe",
           ".": "period", ",": "comma", "_": "underscore", "+": "plus", "-": "minus", '"': "quotedbl"}


def notebook(books: Path) -> None:
    """An empty code cell, so the first keystrokes land in a known cell, then a page of notes to scroll."""
    cells = [
        {"id": "code", "cell_type": "code", "metadata": {}, "execution_count": None, "outputs": [], "source": []},
        {"id": "notes", "cell_type": "markdown", "metadata": {}, "source": [
            "# Release verification\n", "The cell above prints the check total.\n\n",
            *(f"- check {n} passed\n" for n in range(1, 41))]},
    ]
    (books / BOOK).write_text(json.dumps({
        "nbformat": 4, "nbformat_minor": 5, "cells": cells, "metadata": {
            "kernelspec": {"name": "python3", "display_name": "Python 3", "language": "python"},
            "language_info": {"name": "python"}}}))


def saved_cell(origin: str) -> dict[str, object]:
    opener = build_opener(ProxyHandler({}))
    with opener.open(Request(f"{origin}/api/plugins/notebook/j/api/contents/{BOOK}?content=1"), timeout=10) as r:
        content = json.load(r)["content"]
    return cast(dict[str, object], content["cells"][0])


class Typist:
    """XTest keystrokes for text, with Shift where the US layout needs it."""

    def __init__(self, driver: GalleryDriver):
        self.driver = driver
        x = driver.x
        x.XkbKeycodeToKeysym.argtypes = [ctypes.c_void_p, ctypes.c_ubyte, ctypes.c_int, ctypes.c_int]
        x.XkbKeycodeToKeysym.restype = ctypes.c_ulong

    def shifted(self, name: str) -> bool:
        x = self.driver.x
        symbol = x.XStringToKeysym(name.encode())
        code = x.XKeysymToKeycode(self.driver.display, symbol)
        return x.XkbKeycodeToKeysym(self.driver.display, code, 0, 0) != symbol

    def type(self, text: str, gap: float) -> None:
        for char in text:
            name = KEYSYMS.get(char, char)
            self.driver.key(name, *(["Shift_L"] if self.shifted(name) else []), settle=gap)


def run(app: subprocess.Popen[bytes], log: Path, args: argparse.Namespace, books: Path) -> None:
    bounds = settled_bounds(app)
    driver = GalleryDriver(log, bounds[:2], SHOTS, capture.snapshot)
    theme = args.theme
    try:
        origin, api = open_api(app, Path(os.environ["TRAME_LOCAL_DIR"]) / "demo/port.json")
        wait_for(app, "the seeded demo board", lambda: seeded_board(api))

        def save(name: str) -> None:
            driver.move(SIZE[0] - 3, SIZE[1] - 3)
            settled_image(app, bounds).save(OUT / f"native-{theme}-{name}.png")

        def shown(name: str) -> None:
            wait_for(app, name, lambda: True if name in driver.rects() else None)

        driver.click("rail-settings")
        driver.click("settings-nav-plugins")
        shown("toggle-plugin-notebook")
        if not any(p["id"] == "notebook" and p["enabled"] for p in cast(list[dict[str, object]], api("/api/plugins"))):
            driver.click("toggle-plugin-notebook")
        shown("rail-plugin-notebook")
        api("/api/plugins/notebook/settings", {"command": str(args.jupyter), "rootDir": str(books)})
        driver.click("settings-nav-plugin:notebook")
        time.sleep(0.6)
        save("settings")
        driver.click("rail-plugin-notebook")
        shown("notebook-start")
        save("start")
        if args.reference:
            reference(args, origin, "idle")
        driver.click("notebook-start")
        try:
            use_lab(app, driver, api, origin, args, save, shown)
        finally:
            api("/api/plugins/notebook/stop", {})
        for name in ("settings", "start", "reloaded"):
            pair(theme, name)
    finally:
        driver.close()


def use_lab(app: subprocess.Popen[bytes], driver: GalleryDriver, api: Api, origin: str, args: argparse.Namespace,
            save: Callable[[str], None], shown: Callable[[str], None]) -> None:
    """Open the notebook, type and run a cell, save, reload; the web reference then shows the same file."""
    theme = args.theme
    wait_for(app, "JupyterLab", lambda: True if cast(dict[str, object], api("/api/plugins/notebook/status"))["server"]
             else None)
    shown("notebook-paths")
    save("picker")
    driver.click("notebook-paths")
    driver.click(f"notebook-paths-option-{BOOK}")
    shown("notebook-frame")
    wait_for(app, "the first JupyterLab frame", lambda: True if "webview_first_paint_ms" in driver.logs() else None)
    time.sleep(args.settle)
    save("opened")

    # the code cell's prompt: selects it in command mode
    x, y, _, _ = driver.rects()["notebook-frame"]
    driver.move(x + 60, y + 61)
    driver.button(1, True)
    driver.button(1, False)
    time.sleep(0.4)
    typist = Typist(driver)
    driver.key("Return", settle=0.4)
    mark = len(driver.logs())
    typist.type(CODE, args.gap)
    time.sleep(0.5)
    samples = [dict((k, float(v)) for k, v in re.findall(r"(\w+)_ms=([\d.]+)", line))
               for line in re.findall(r"^webview_input_latency_ms=.*$", driver.logs()[mark:], re.M)]
    latencies = [sample["webview_input_latency"] for sample in samples]
    driver.key("Return", "Shift_L", settle=0.3)
    driver.key("s", "Control_L", settle=0.3)
    def executed() -> dict[str, object] | None:
        cell = saved_cell(origin)
        ran = "".join(cast(list[str], cell["source"])) == CODE and "42" in json.dumps(cell["outputs"])
        return cell if ran else None

    cell = wait_for(app, "the saved, executed cell", executed)
    time.sleep(1)
    save("typed")
    driver.click("notebook-reload")
    wait_for(app, "the reloaded frame", lambda: True if driver.logs().count("webview_first_paint_ms") >= 2 else None)
    time.sleep(args.settle)
    save("reloaded")
    if "".join(cast(list[str], saved_cell(origin)["source"])) != CODE:
        raise RuntimeError("The notebook lost the typed cell on reload")
    # the next launch reads its pick back from the preferences file
    preferences = json.loads((Path(os.environ["TRAME_LOCAL_DIR"]) / "gpui-preferences.json").read_text())
    if preferences.get("trame:notebook:path") != BOOK:
        raise RuntimeError(f"The picked notebook was not persisted: {preferences}")
    report = {
        "theme": theme, "saved_source": cell["source"], "saved_outputs": cell["outputs"],
        "keys": len(CODE), "latency_samples": len(latencies),
        "latency_ms": {"median": statistics.median(latencies), "p95": sorted(latencies)[int(len(latencies) * .95) - 1],
                       "max": max(latencies)} if latencies else None,
        "median_parts_ms": {k: statistics.median(sample[k] for sample in samples)
                            for k in ("helper", "pipe", "queue", "paint")} if samples else None,
    }
    (OUT / f"report-{theme}.json").write_text(json.dumps(report, indent=1))
    print(json.dumps(report), flush=True)
    if args.reference:
        reference(args, origin, "lab")
    edit_and_scroll(app, driver, origin)


def clipboard() -> str:
    return subprocess.run(["xsel", "-o", "-b"], capture_output=True, text=True, timeout=5).stdout


def frame_pixels(app: subprocess.Popen[bytes], driver: GalleryDriver) -> Image.Image:
    x, y, w, h = driver.rects()["notebook-frame"]
    return settled_image(app, settled_bounds(app)).crop((round(x), round(y), round(x + w), round(y + h)))


def edit_and_scroll(app: subprocess.Popen[bytes], driver: GalleryDriver, origin: str) -> None:
    """Drag-select and copy, compose and commit accented text, paste, wheel, and leave the page for an app shortcut."""
    x, y, w, h = driver.rects()["notebook-frame"]
    row = y + 61
    driver.move(x + 90, row)
    driver.button(1, True)
    for step in range(100, 330, 20):
        driver.move(x + step, row)
        time.sleep(0.03)
    driver.button(1, False)
    driver.key("c", "Control_L", settle=0.4)
    copied = wait_for(app, "the copied selection", lambda: (text := clipboard()) == CODE and text or None)
    for key in ("End", "Return", "numbersign", "space", "dead_acute", "e", "space", "dead_acute", "q", "Return"):
        driver.key(key, *(["Shift_L"] if key == "numbersign" else []), settle=0.08)
    driver.key("v", "Control_L", settle=0.3)
    driver.key("s", "Control_L", settle=0.3)
    expected = f"{CODE}\n# é ´q\n{CODE}"
    seen: list[str] = []

    def composed() -> str | None:
        seen.append("".join(cast(list[str], saved_cell(origin)["source"])))
        return seen[-1] if seen[-1] == expected else None

    try:
        saved = wait_for(app, "the composed and pasted cell", composed)
    except RuntimeError as exc:
        raise RuntimeError(f"{exc}: saved {seen[-1:]!r}") from exc
    driver.move(x + w / 2, y + h / 2)
    before = frame_pixels(app, driver)
    for _ in range(4):
        driver.button(5, True)
        driver.button(5, False)
        time.sleep(0.05)
    time.sleep(0.6)
    scrolled = ImageChops.difference(before, frame_pixels(app, driver)).getbbox() is not None
    if not scrolled:
        raise RuntimeError("The wheel did not scroll the notebook")
    reload_x, reload_y, _, reload_h = driver.rects()["notebook-reload"]
    driver.move(reload_x - 120, reload_y + reload_h / 2)
    driver.button(1, True)
    driver.button(1, False)
    driver.key("p", "Control_L", settle=0.3)
    wait_for(app, "Trame's palette outside the page", lambda: True if "palette-input" in driver.rects() else None)
    driver.key("Escape", settle=0.3)
    print(json.dumps({"copied": copied, "saved": saved, "scrolled": scrolled, "palette_outside_page": True}), flush=True)


def reference(args: argparse.Namespace, origin: str, phase: str) -> None:
    subprocess.run(["node", ROOT / "scripts/capture-notebook-reference.mjs", args.reference, origin, OUT, args.theme, BOOK,
                    phase], check=True, timeout=240)


def pair(theme: str, name: str) -> None:
    """Native left, web right, a caption bar above each."""
    native, web = OUT / f"native-{theme}-{name}.png", OUT / f"web-{theme}-{name}.png"
    if not web.exists():
        return
    images = [Image.open(p).convert("RGB") for p in (native, web)]
    sheet = Image.new("RGB", (SIZE[0] * 2 + 16, SIZE[1] + 28), "#202020")
    draw = ImageDraw.Draw(sheet)
    for i, (image, label) in enumerate(zip(images, ("native (parity/notebook)", "web v0.38.0"), strict=True)):
        sheet.paste(image.resize(SIZE), (i * (SIZE[0] + 16), 28))
        draw.text((i * (SIZE[0] + 16) + 8, 8), f"{label} · {theme} · notebook-{name}", fill="#fff")
    sheet.save(OUT / f"{theme}-notebook-{name}.png")


def main() -> None:
    capture.WINDOW_TITLE = "Trame"
    capture.WINDOW_SIZE = SIZE
    capture.DISPLAY_SIZE = (1600, 1000)
    parser = argparse.ArgumentParser(description="Use JupyterLab in the notebook panel via headless.sh --notebook.")
    target = ROOT / os.environ.get("CARGO_TARGET_DIR", "target")
    parser.add_argument("--binary", type=Path, default=target / "release" / "trame-desktop")
    parser.add_argument("--jupyter", type=Path, required=True, help="A jupyter-lab executable")
    parser.add_argument("--reference", type=Path, metavar="APP_WEB", help="Built web app directory for the comparison")
    parser.add_argument("--theme", choices=["light", "dark"], default="light")
    parser.add_argument("--gap", type=float, default=0.12, help="Seconds between typed keys")
    parser.add_argument("--settle", type=float, default=6, help="Seconds for Lab to render after a load")
    args = parser.parse_args()
    if os.environ.get("TRAME_ISOLATED") != "1":
        parser.error("run through scripts/headless.sh --notebook")
    if args.reference:
        args.reference = args.reference.resolve()
        os.environ["TRAME_WEB_DIR"] = str(args.reference / "dist")
    state = Path(os.environ["XDG_STATE_HOME"])
    home, books = state / "home", state / "books"
    home.mkdir()
    books.mkdir()
    notebook(books)
    # Jupyter's config, data and runtime stay in this run's private home
    os.environ.update(HOME=str(home), JUPYTER_CONFIG_DIR=str(home / "jupyter-config"),
                      JUPYTER_DATA_DIR=str(home / "jupyter-data"), JUPYTER_RUNTIME_DIR=str(home / "jupyter-runtime"),
                      IPYTHONDIR=str(home / "ipython"))
    (Path(os.environ["TRAME_LOCAL_DIR"]) / "gpui-preferences.json").write_text(
        json.dumps({"trame:native-appearance": json.dumps({"theme": args.theme, "scale": 1})}))
    SHOTS.mkdir(parents=True, exist_ok=True)
    OUT.mkdir(parents=True, exist_ok=True)
    log = SHOTS / f"notebook-{args.theme}.log"
    try:
        with running(["kwin_x11", "--replace"], SHOTS / f"notebook-{args.theme}-kwin.log") as wm:
            wait_for_wm(wm)
            # dead keys, for composed and committed text
            subprocess.run(["setxkbmap", "-layout", "us", "-variant", "intl"], check=True)
            with running([args.binary.resolve()], log) as app:
                run(app, log, args, books)
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as exc:
        parser.exit(1, f"{exc}\nTrame log: {log}\n")


if __name__ == "__main__":
    main()
