import argparse
import json
import os
import socket
import subprocess
import time
from pathlib import Path
from typing import cast

import capture
from capture import ROOT, SHOTS, running, wait_for_wm
from capture_m1b import GalleryDriver
from capture_workspace import SIZE, open_api, seeded_board, settled_bounds, settled_image, wait_for

# over a board card; hiding the sidebar slides another card under it
STILL = (700, 260)


def send_link(url: str) -> None:
    target = next(Path(os.environ["TRAME_LOCAL_DIR"]).glob("**/.gpui-open"))
    cwd = Path.cwd()
    os.chdir(target.parent)  # the absolute socket path overflows sockaddr_un
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as sock:
            sock.sendto(f"trame-desktop://{url}".encode(), target.name)
    finally:
        os.chdir(cwd)


def run(app: subprocess.Popen[bytes], port_file: Path, reference: Path | None, theme: str) -> None:
    bounds = settled_bounds(app)
    origin, api = open_api(app, port_file)
    board = wait_for(app, "seeded demo", lambda: seeded_board(api))
    due = cast(list[dict[str, str | None]], api("/api/due"))
    cards = {s["id"] for s in board["sessions"]}
    print("due on graph cards:", sum(1 for d in due if d.get("card_id") in cards), flush=True)
    settled_image(app, bounds)
    driver = GalleryDriver(SHOTS / "charts.log", bounds[:2], SHOTS, capture.snapshot)
    suffix = f"-{theme}"
    spots: dict[str, dict[str, object]] = {}

    def save(name: str) -> None:
        settled_image(app, bounds).save(SHOTS / f"{name}{suffix}.png")
        print(name, flush=True)

    try:
        driver.click("rail-sessions")
        time.sleep(1)
        driver.move(*STILL)
        time.sleep(0.6)
        save("hover-before")
        driver.key("backslash", "Control_L")
        time.sleep(0.8)
        save("hover-after")
        driver.key("backslash", "Control_L")
        time.sleep(0.6)
        # a rail button's tip must go once the pointer leaves, whatever the layout did meanwhile
        for i in range(4):
            driver.click("rail-sessions")
            time.sleep(0.4)
            driver.key("backslash", "Control_L")
            time.sleep(0.4)
            driver.move(SIZE[0] - 3, SIZE[1] - 3)
            time.sleep(0.6)
            save(f"railtip-{i}")
            driver.key("backslash", "Control_L")
            time.sleep(0.4)
        # the table's cells, at rest, under a hovered row and under a hovered header
        pages = cast(list[dict[str, str]], api("/api/pages"))
        evals = next(p for p in pages if p["title"] == "Agent evals")
        evals_db = cast(dict[str, list[dict[str, str]]], api(f"/api/pages/{evals['id']}"))["databases"][0]["id"]
        checklist = next(d["id"] for d in cast(list[dict[str, str]], api("/api/udb")) if d["name"] == "Release checklist")
        for key, db in (("checklist", checklist), ("evals", evals_db)):
            detail = cast(dict[str, dict[str, object]], api(f"/api/udb/{db}"))
            views = detail["db"]["views"]  # [] until a view is saved
            tabs = cast(list[dict[str, str]], views.get("tabs", []) if isinstance(views, dict) else [])
            send_link(f"db/{db}")
            time.sleep(1.5)
            if tabs:
                driver.click(f"udb-view-{tabs[0]['id']}")
                time.sleep(1)
            driver.move(SIZE[0] - 3, SIZE[1] - 3)
            time.sleep(0.4)
            save(f"table-{key}")
            shown = sorted((r for k, r in driver.rects().items() if k.startswith("page-database-row-") and "comments" not in k),
                           key=lambda r: r[1])
            x, y, _, _ = shown[1]
            spots[key] = {"db": db, "tab": tabs[0]["name"] if tabs else None, "row": [x + 130, y + 15], "head": [x + 300, y - 46]}
            for spot in ("row", "head"):
                driver.move(*spots[key][spot])
                time.sleep(0.6)
                save(f"table-{key}-{spot}")
    finally:
        driver.close()
    if reference is not None:
        subprocess.run(["node", ROOT / "scripts/capture-charts-reference.mjs", reference, origin, SHOTS, theme, *map(str, STILL),
                        json.dumps(spots)], check=True, timeout=180)


def main() -> None:
    parser = argparse.ArgumentParser(description="Chart and graph probes against the web reference via headless.sh --charts.")
    parser.add_argument("--reference", type=Path)
    parser.add_argument("--binary", type=Path, default=ROOT.parents[1] / "target/release/trame-desktop")
    parser.add_argument("--theme", choices=("dark", "light"), default="light")
    args = parser.parse_args()
    reference = args.reference.resolve() if args.reference else None
    if reference is not None:
        os.environ["TRAME_WEB_DIR"] = str(reference / "dist")
    port_file = Path(os.environ["TRAME_LOCAL_DIR"]) / "demo/port.json"
    (port_file.parent.parent / "gpui-preferences.json").write_text(
        json.dumps({"trame:native-appearance": json.dumps({"theme": args.theme, "scale": 1})}))
    os.environ.update(TRAME_DESKTOP_DISABLE_WEBVIEW="1")
    capture.WINDOW_TITLE = "Trame"
    capture.WINDOW_SIZE = SIZE
    capture.DISPLAY_SIZE = (1600, 1000)
    SHOTS.mkdir(parents=True, exist_ok=True)
    with running(["kwin_x11", "--replace"], SHOTS / "charts-kwin.log") as wm:
        wait_for_wm(wm)
        with running([args.binary.resolve()], SHOTS / "charts.log") as app:
            run(app, port_file, reference, args.theme)


if __name__ == "__main__":
    main()
