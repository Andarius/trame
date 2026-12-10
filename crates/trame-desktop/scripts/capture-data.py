import argparse
import json
import os
import subprocess
import time
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import cast

import capture
from capture import ROOT, SHOTS, running, wait_for_wm
from capture_m1b import GalleryDriver
from capture_workspace import Api, SIZE, open_api, seeded_board, settled_bounds, settled_image, wait_for

WIDE = "| " + " | ".join(f"Column {i}" for i in range(1, 15)) + " |\n| " + " | ".join(["---"] * 14) + " |\n| " + " | ".join(
    f"Value number {i} is long" for i in range(1, 15)) + " |"


def run(app: subprocess.Popen[bytes], log: Path, port_file: Path, reference: Path | None, theme: str) -> None:
    bounds = settled_bounds(app)
    driver = GalleryDriver(log, bounds[:2], SHOTS, capture.snapshot)
    suffix = "" if theme == "dark" else f"-{theme}"

    def save(name: str) -> None:
        settled_image(app, bounds).save(SHOTS / f"{name}{suffix}.png")
        print(name, flush=True)

    def ref(*args: object) -> None:
        if reference is not None:
            subprocess.run(["node", ROOT / "scripts/capture-data-reference.mjs", reference, origin, SHOTS, suffix or "-dark", theme, *map(str, args)],
                           check=True, timeout=90)

    def card(name: str) -> None:
        driver.wait(lambda: name in driver.rects(), name)
        x, y, _, _ = driver.rects()[name]
        driver.move(x + 40, y + 14)
        driver.button(1, True)
        driver.button(1, False)
        time.sleep(0.5)

    def hit(name: str) -> None:
        driver.wait(lambda: name in driver.rects(), name)
        settled_image(app, bounds)
        driver.click(name)
        time.sleep(0.4)

    origin, api = open_api(app, port_file)
    board = wait_for(app, "seeded demo", lambda: seeded_board(api))
    pages = cast(list[dict[str, str]], api("/api/pages"))
    evals = next(p for p in pages if p["title"] == "Agent evals")
    db = cast(dict[str, list[dict[str, str]]], api(f"/api/pages/{evals['id']}"))["databases"][0]
    detail = cast(dict[str, object], api("/api/udb/" + db["id"]))
    tabs = cast(list[dict[str, str]], cast(dict[str, dict[str, dict[str, object]]], detail)["db"]["views"]["tabs"])
    page = cast(dict[str, str], api("/api/pages", {"title": "Data parity", "content": [
        {"id": "intro", "type": "text", "text": "Evals"}, {"id": "db", "type": "database", "db_id": db["id"]}]}))["id"]
    hit("page-tree-" + page)
    driver.wait(lambda: "page-database-" + db["id"] in driver.rects(), "database")
    time.sleep(1)
    save("data-table")
    hit("udb-edit-toggle")
    hit("udb-display")
    save("data-display")
    hit("udb-display-filter")
    hit("udb-display-sort")
    save("data-display-open")
    hit("udb-display")
    for i, tab in enumerate(tabs[1:], 1):
        hit(f"udb-view-{tab['id']}")
        time.sleep(1)
        save(f"data-view{i}")
    ref(page, "db", *[tab["name"] for tab in tabs[1:]])
    # card specs with a wide table
    session = next(s for s in board["sessions"] if s["specs_page_id"] is None)
    hit(next(n for n in ("rail-sessions", "rail-board") if n in driver.rects()))
    card("session-card-" + session["id"])
    time.sleep(1)
    # the side panel no longer edits specs: the card view does
    hit("drawer-expand")
    hit("create-card-spec")
    spec = wait_for(app, "spec", lambda: next((s["specs_page_id"] for s in cast(dict[str, list[dict[str, str]]], api("/api/board"))["sessions"]
                                               if s["id"] == session["id"]), None))
    api(f"/api/pages/{spec}", {"content": [{"id": "wide", "type": "text", "text": WIDE}, {"id": "after", "type": "text", "text": "After the table"}]})
    time.sleep(1)
    hit("rail-sessions")  # reopen, so the specs load the written page
    card("session-card-" + session["id"])
    time.sleep(1)
    hit("drawer-expand")
    time.sleep(2)
    save("data-specs")
    # the wide table scrolls sideways under the pointer (X11 buttons 6/7)
    x, y, w, h = driver.rects()["table-cell-0-0"]
    driver.move(x + w / 2, y + h / 2)
    for _ in range(8):
        driver.button(7, True)
        driver.button(7, False)
        time.sleep(0.05)
    time.sleep(0.5)
    save("data-specs-sideways")
    for _ in range(8):
        driver.button(6, True)
        driver.button(6, False)
        time.sleep(0.05)
    driver.move(800, 600)
    for _ in range(12):
        driver.button(5, True)
        driver.button(5, False)
        time.sleep(0.05)
    time.sleep(0.5)
    save("data-specs-end")
    if os.environ.get("DATA_DEBUG"):
        print({k: v for k, v in driver.rects().items() if k.startswith(("block-", "table-add", "table-select", "editor-"))}, flush=True)
    ref(page, "specs", session["title"])


def main() -> None:
    parser = argparse.ArgumentParser()
    parser.add_argument("--reference", type=Path)
    parser.add_argument("--binary", type=Path, default=ROOT.parents[1] / "target/release/trame-desktop")
    parser.add_argument("--theme", choices=("dark", "light"), default="dark")
    args = parser.parse_args()
    reference = args.reference.resolve() if args.reference else None
    if reference is not None:
        os.environ["TRAME_WEB_DIR"] = str(reference / "dist")
    port_file = Path(os.environ["TRAME_LOCAL_DIR"]) / "demo/port.json"
    (port_file.parent.parent / "gpui-preferences.json").write_text(
        json.dumps({"trame:native-appearance": json.dumps({"theme": args.theme, "scale": 1})}))
    os.environ.update(TRAME_DESKTOP_TRACE_SCROLL_FRAMES="1", TRAME_DESKTOP_DISABLE_WEBVIEW="1")
    capture.WINDOW_TITLE = "Trame"
    capture.WINDOW_SIZE = SIZE
    capture.DISPLAY_SIZE = (1600, 1000)
    SHOTS.mkdir(parents=True, exist_ok=True)
    log = SHOTS / "data.log"
    with running(["kwin_x11", "--replace"], SHOTS / "data-kwin.log") as wm:
        wait_for_wm(wm)
        with running([args.binary.resolve()], log) as app:
            run(app, log, port_file, reference, args.theme)


if __name__ == "__main__":
    main()
