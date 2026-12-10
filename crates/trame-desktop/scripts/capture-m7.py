import argparse
import os
import re
import statistics
import subprocess
import time
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import TypedDict, cast

import capture
from capture import ROOT, SHOTS, running, wait_for_wm
from capture_m1b import GalleryDriver
from capture_workspace import SIZE, Api, open_api, seeded_board, settled_bounds, settled_image, wait_for


class Meta(TypedDict):
    id: str
    name: str


class Prop(Meta):
    type: str


class Row(TypedDict):
    id: str
    vals: dict[str, object]


class Database(TypedDict):
    properties: list[Prop]
    rows: list[Row]


def benchmark(api: Api, open_database: Callable[[str, str], None], driver: GalleryDriver, *, verify: bool) -> None:
    database = cast(Meta, api("/api/udb", {"name": "M7 scroll benchmark"}))["id"]
    base = f"/api/udb/{database}"
    title = cast(Database, api(base))["properties"][0]["id"]
    count = cast(Meta, api(base + "/props", {"name": "Count", "type": "number"}))["id"]
    checked = cast(Meta, api(base + "/props", {"name": "Reviewed", "type": "checkbox"}))["id"]

    def insert(i: int) -> None:
        api(base + "/rows", {"vals": {title: f"Sample {i:04d}", count: i, checked: i % 2 == 0}})

    with ThreadPoolExecutor(max_workers=4) as executor:
        list(executor.map(insert, range(1000)))
    rows = cast(Database, api(base))["rows"]
    if len(rows) != 1000:
        raise RuntimeError("Expected 1,000 persisted benchmark rows")
    open_database("M7 scroll benchmark", database)
    driver.click("udb-page-size")
    driver.click("udb-page-size-option-all")
    driver.move(*driver.center("page-database-table-" + database))
    before = driver.rects()
    offset = driver.log.stat().st_size
    for _ in range(65):
        driver.button(5, True)
        driver.button(5, False)
        time.sleep(0.025)
    time.sleep(0.3)
    after = driver.rects()
    if {k for k in before if k.startswith("page-database-row-")} == {
        k for k in after if k.startswith("page-database-row-")
    }:
        raise RuntimeError("Wheel input did not move the rendered row window")
    with driver.log.open("rb") as log:
        log.seek(offset)
        frames = re.findall(
            rb"trame_scroll_frame_us=(\d+) input_to_paint_us=(\d+) frame_interval_us=(\d+)", log.read()
        )
    if len(frames) < 10:
        raise RuntimeError(f"Only {len(frames)} wheel-driven paints")
    for label, series in zip(("draw", "wheel_to_paint", "paint_interval"), zip(*frames), strict=True):
        values = sorted(int(v) / 1000 for v in series if int(v))
        print(
            f"1000_rows {label} n={len(values)} p50_ms={statistics.median(values):.2f} p95_ms={values[int(0.95 * (len(values) - 1))]:.2f}",
            flush=True,
        )
    if verify:
        verify_window(driver, api, database, rows, title, checked)


# a benchmark row's Tab stops: row icon, title, open button, number, checkbox and comment marker
ROW_STOPS = 6


def verify_window(driver: GalleryDriver, api: Api, database: str, rows: list[Row], title: str, checked: str) -> None:
    port = "page-database-table-" + database

    def row_name(index: int) -> str:
        return "page-database-row-" + rows[index]["id"]

    def in_table(name: str, rects: dict[str, list[float]]) -> bool:
        viewport = rects.get(port)
        row = rects.get(name)
        if viewport is None or row is None:
            return False
        _, top, _, height = viewport
        return top <= row[1] + 1 and row[1] + row[3] <= top + height + 1

    rects = driver.rects()
    mounted = [index for index in range(len(rows)) if row_name(index) in rects]
    start = next(index for index in mounted if in_table(row_name(index), rects))
    end = mounted[-1] + 1
    if not start < end < len(rows):
        raise RuntimeError("Expected an unmounted row after the current table window")

    driver.click("udb-open-row-" + rows[start]["id"])
    driver.center("udb-row-title-" + rows[start]["id"])
    driver.key("Escape")
    driver.wait(lambda: "udb-row-panel" not in driver.rects(), "row panel closed")

    for _ in range(ROW_STOPS * (end - start)):
        driver.key("Tab", settle=0.06)
    end_id = rows[end]["id"]
    driver.wait(lambda: in_table("udb-open-row-" + end_id, driver.rects()), "Tab revealed a previously unmounted row")
    driver.key("Return")
    driver.center("udb-row-title-" + end_id)
    driver.key("Escape")
    driver.wait(lambda: "udb-row-panel" not in driver.rects(), "row panel closed")

    for _ in range(ROW_STOPS):
        driver.key("Tab", "Shift_L", settle=0.06)
    driver.key("Return")
    driver.center("udb-row-title-" + rows[end - 1]["id"])
    driver.key("Escape")
    print(f"virtual_table_keyboard_and_row_panel_verified window_rows={len(mounted)}/{len(rows)}", flush=True)

    driver.wait(lambda: "udb-row-panel" not in driver.rects(), "row panel closed")
    edited = rows[end - 1]["id"]
    driver.click(f"udb-cell-{edited}-{title}")
    driver.center("udb-cell-input")
    driver.key("a", "Control_L")
    driver.move(*driver.center(port))
    for _ in range(20):
        driver.button(5, True)
        driver.button(5, False)
        time.sleep(0.025)
    driver.wait(lambda: not in_table("udb-cell-input", driver.rects()), "editor scrolled out of view")
    driver.key("x")
    driver.key("Return")
    driver.wait(lambda: "udb-cell-editor" not in driver.rects(), "inline edit committed")
    saved = cast(Database, api("/api/udb/" + database))["rows"]
    if next(row for row in saved if row["id"] == edited)["vals"][title] != "x":
        raise RuntimeError("Scrolling lost the inline editor selection or committed to the wrong row")
    print("offscreen_selection_and_inline_commit_verified", flush=True)

    driver.click("udb-add-view")
    driver.click("udb-new-view-board")
    driver.center("udb-board")

    def cards() -> dict[str, list[float]]:
        return {name: rect for name, rect in driver.rects().items() if name.startswith("udb-open-row-")}

    driver.wait(lambda: bool(cards()), "board cards")
    initial = cards()
    first = min(initial, key=lambda name: (initial[name][0], initial[name][1]))
    first_row = next(row for row in rows if "udb-open-row-" + row["id"] == first)
    lane = {"udb-open-row-" + row["id"] for row in rows if row["vals"][checked] == first_row["vals"][checked]}
    if len(lane) < 100 or not 0 < len(lane & initial.keys()) < len(lane):
        raise RuntimeError("Expected a long board lane with unmounted cards")
    driver.move(*driver.center(first))
    for _ in range(16):
        driver.button(5, True)
        driver.button(5, False)
        time.sleep(0.025)
    driver.wait(lambda: bool((lane & cards().keys()) - initial.keys()), "wheel revealed new cards in the lane")
    print("virtual_board_lane_verified", flush=True)


def run(
    app: subprocess.Popen[bytes], log: Path, port_file: Path, reference: Path | None, *, benchmark_only: bool, verify: bool
) -> None:
    origin, api = open_api(app, port_file)
    board = wait_for(app, "seeded demo board", lambda: seeded_board(api))
    bounds = settled_bounds(app)
    driver = GalleryDriver(log, bounds[:2], SHOTS, capture.snapshot)

    def save(name: str, marker: str) -> None:
        driver.center(marker)
        driver.move(1300, 40)
        image = settled_image(app, bounds)
        if image.size != SIZE:
            raise RuntimeError(f"Wrong capture dimensions: {image.size}")
        if name == "db-chart":
            x, y, w, h = driver.rects()[marker]
            plot = image.crop((round(x + 5), round(y + 5), round(x + w - 5), round(y + h - 5))).convert("RGB")
            if sum(max(rgb) - min(rgb) > 45 for rgb in plot.getdata()) < 200:
                raise RuntimeError("Database chart has no visible colored marks")
        image.save(SHOTS / f"m7-{name}.png")
        print(f"m7-{name}.png", flush=True)

    def open_database(name: str, db_id: str) -> None:
        driver.key("p", "Control_L")
        driver.center("palette-input")
        for letter in name.lower():
            driver.key("space" if letter == " " else letter)
        driver.center("palette-hit-0")
        driver.key("Return")
        driver.center("page-database-table-" + db_id)

    try:
        driver.wait(
            lambda: f"debug: sessions_board {len(board['sessions'])}\n" in driver.logs(), "seeded sessions rendered"
        )
        if benchmark_only:
            benchmark(api, open_database, driver, verify=verify)
            return
        db = next(d for d in cast(list[Meta], api("/api/udb")) if d["name"] == "Release checklist")
        details = cast(Database, api("/api/udb/" + db["id"]))
        row = details["rows"][0]
        title = next(p["id"] for p in details["properties"] if p["type"] == "title")
        owner = next(p["id"] for p in details["properties"] if p["name"] == "Owner")
        row_key = row["id"]
        sidebar = "sidebar-db-" + db["id"]
        driver.center(sidebar)
        settled_image(app, bounds)
        driver.click(sidebar)
        save("db-table", "udb-cell-" + row_key + "-" + owner)
        if reference:
            subprocess.run(
                [
                    "node",
                    ROOT / "scripts/capture-m7-reference.mjs",
                    reference,
                    origin,
                    db["id"],
                    str(row["vals"][title]),
                    SHOTS,
                ],
                check=True,
                timeout=65,
            )
        driver.click(f"udb-cell-{row_key}-{owner}")
        driver.click("udb-cell-input")
        driver.key("a", "Control_L")
        for key in "mira":
            driver.key(key)
        driver.click("udb-cell-save")
        wait_for(
            app,
            "edited Owner via API",
            lambda: (
                True
                if any(
                    r["id"] == row_key and r["vals"].get(owner) == "mira"
                    for r in cast(Database, api("/api/udb/" + db["id"]))["rows"]
                )
                else None
            ),
        )
        print("cell_edit_verified Owner=mira", flush=True)
        driver.wait(lambda: "udb-cell-save" not in driver.rects(), "cell editor closed")
        driver.click("udb-open-row-" + row_key)
        save("row-panel", "udb-row-panel")
        driver.key("Escape")
        driver.click("udb-add-view")
        driver.click("udb-new-view-board")
        save("db-board", "udb-board")
        driver.click("udb-add-view")
        driver.click("udb-new-view-chart")
        save("db-chart", "udb-chart")
        driver.click("rail-insights")
        save("insights", "insights")
        driver.click("rail-sessions")
        driver.click("tab-timeline")
        save("timeline", "timeline")
        driver.click("tab-graph")
        save("graph", "sessions-graph")
        driver.click("rail-settings")
        save("settings", "settings-view-appearance")
        driver.key("p", "Control_L")
        save("palette", "palette-hit-0")
        driver.key("Escape")
        driver.click("settings-nav-plugins")
        driver.center("plugins-page")
        notebook = next(p for p in cast(list[dict[str, object]], api("/api/plugins")) if p["id"] == "notebook")
        if not notebook["enabled"]:
            driver.click("toggle-plugin-notebook")
        driver.click("rail-plugin-notebook")
        driver.center("notebook-panel")
        driver.click("rail-settings")
        driver.click("settings-nav-plugin:notebook")
        driver.center("notebook-settings")
        if not notebook["enabled"]:
            driver.click("toggle-plugin-notebook")
            driver.wait(lambda: "rail-plugin-notebook" not in driver.rects(), "disabled plugin left the rail")
        print("plugin_settings_and_panel_verified", flush=True)
        report = cast(Meta, api("/api/reports", {"title": "M7 report", "html": "<h1>Demo report</h1>"}))
        driver.click("rail-explore")
        driver.click("explore-report-" + report["id"])
        driver.center("explore-preview")
        wait_for(
            app,
            "native HTML report preview painted",
            lambda: True if "webview_first_paint_ms=" in driver.logs() else None,
        )
        driver.click("rail-due")
        driver.center("due-list")
        driver.click("due-grouping")
        driver.click("due-grouping-option-when")
        due_items = cast(list[dict[str, str]], api("/api/due"))
        todo = next(
            item
            for item in due_items
            if item.get("block_id") and "due-item-" + item["page_id"] + ":" + item["block_id"] in driver.rects()
        )
        ctrl = driver.x.XKeysymToKeycode(driver.display, driver.x.XStringToKeysym(b"Control_L"))
        driver.test.XTestFakeKeyEvent(driver.display, ctrl, True, 0)
        try:
            driver.click("due-item-" + todo["page_id"] + ":" + todo["block_id"])
        finally:
            driver.test.XTestFakeKeyEvent(driver.display, ctrl, False, 0)
            driver.x.XSync(driver.display, False)
        driver.click("due-mark-done")
        wait_for(
            app,
            "completed due todo",
            lambda: (
                True
                if all(
                    item["page_id"] != todo["page_id"] or item["block_id"] != todo["block_id"]
                    for item in cast(list[dict[str, str]], api("/api/due"))
                )
                else None
            ),
        )
        driver.click("rail-sessions")
        driver.click("tab-list")
        driver.center("session-list")
        pages = cast(list[dict[str, str]], api("/api/pages"))
        evals = next(page for page in pages if page["title"] == "Agent evals")
        driver.click("page-tree-" + evals["id"])
        attached = cast(dict[str, list[Meta]], api("/api/pages/" + evals["id"]))["databases"]
        if not attached:
            raise RuntimeError("Expected an embedded demo database")
        for item in attached:
            driver.center("page-database-" + item["id"])
        benchmark(api, open_database, driver, verify=True)
        driver.click("demo-reset")
        wait_for(app, "demo reset and sample replay", lambda: True if reset_and_seeded(api, db["id"]) else None)
        driver.wait(
            lambda: any(key.startswith("session-card-") for key in driver.rects()), "reset demo board visible"
        )
        driver.center("demo-exit")
        driver.click("demo-exit")
        wait_for(app, "isolated workspace after Exit", lambda: True if main_active(api) else None)
        print("demo_reset_and_exit_verified", flush=True)
    finally:
        driver.close()


def reset_and_seeded(api: Api, old_id: str) -> bool:
    try:
        return bool(seeded_board(api)) and all(d["id"] != old_id for d in cast(list[Meta], api("/api/udb")))
    except OSError:
        return False


def main_active(api: Api) -> bool:
    try:
        return cast(dict[str, object], api("/api/demo")).get("active") is False
    except OSError:
        return False


if __name__ == "__main__":
    capture.WINDOW_TITLE = "Trame"
    capture.WINDOW_SIZE = SIZE
    capture.DISPLAY_SIZE = (1600, 1000)
    parser = argparse.ArgumentParser(description="Capture M7 against a temporary, isolated demo.")
    parser.add_argument("--binary", type=Path, default=ROOT.parents[1] / "target/release/trame-desktop")
    parser.add_argument("--reference", type=Path, help="Built app/web checkout with Playwright installed")
    parser.add_argument("--benchmark-only", action="store_true", help="Skip the rest of the M7 capture")
    parser.add_argument("--verify-window", action="store_true", help="Include keyboard and board checks with --benchmark-only")
    args = parser.parse_args()
    if (os.environ.get("TRAME_ISOLATED"), os.environ.get("TRAME_DEMO"), os.environ.get("TRACKER_PORT")) != (
        "1",
        "1",
        "0",
    ):
        parser.error("run via scripts/headless.sh --m7")
    port_file = Path(os.environ["TRAME_LOCAL_DIR"]) / "demo/port.json"
    if port_file.exists():
        parser.error("expected a fresh ephemeral workspace")
    if args.reference:
        os.environ["TRAME_WEB_DIR"] = str(args.reference.resolve() / "dist")
    os.environ["TRAME_DESKTOP_TRACE_SCROLL_FRAMES"] = "1"
    SHOTS.mkdir(parents=True, exist_ok=True)
    log = SHOTS / "m7.log"
    with running(["kwin_x11", "--replace"], SHOTS / "m7-kwin.log") as wm:
        wait_for_wm(wm)
        with running([args.binary.resolve()], log) as app:
            run(app, log, port_file, args.reference, benchmark_only=args.benchmark_only, verify=args.verify_window)
