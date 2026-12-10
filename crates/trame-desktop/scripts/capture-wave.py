import argparse
import os
import re
import subprocess
import time
from pathlib import Path
from typing import cast

import capture
from capture import ROOT, SHOTS, running, wait_for_wm
from capture_m1b import GalleryDriver
from capture_workspace import SIZE, Api, open_api, seeded_board, settled_bounds, settled_image, wait_for

STAGES = ["1 · Catalog & Units", "2 · Pricing & Import", "3 · Cart & Orders", "4 · Shipping & Tracking",
          "5 · Invoicing & Discounts"]
STATES = [("to do", "#6b7280"), ("PR open", "#7a9ee7"), ("merged", "#7bd88f")]
# key, title, stage, state, PR number, depends on (keys): a made-up checkout wave
ITEMS: list[tuple[str, str, int, str, int | None, list[str]]] = [
    ("Schema v2", "Schema v2 & events", 1, "merged", 196, []),
    ("#201", "Price list import", 2, "merged", 201, ["Schema v2"]),
    ("#204", "orders_view & options", 3, "merged", 204, ["Schema v2"]),
    ("#205", "Currency rounding", 2, "merged", 205, ["Schema v2"]),
    ("#212", "API quantity & item count", 3, "PR open", 212, ["Schema v2"]),
    ("#218", "Order acceptance & date", 3, "PR open", 218, ["#204"]),
    ("#221", "Derived order lines", 3, "PR open", 221, ["#218"]),
    ("D1", "Invoice from order prices", 5, "to do", None, ["#218"]),
    ("D2", "Fixed & measured billing", 5, "to do", None, ["D1"]),
    ("Q1", "Positive discounts", 5, "to do", None, ["#221", "D1"]),
    ("L1", "Derived lines lifecycle", 3, "to do", None, ["#221"]),
    ("Z1", "Zones & per-km extra", 3, "to do", None, ["#218"]),
    ("S1", "Customer order screens", 3, "to do", None, ["#212", "#221"]),
]
TITLE = "Checkout v2 — one wave"


def fixture(api: Api) -> tuple[str, dict[str, str]]:
    """Seeds the wave: an items database with Stage, State, PR and a self relation, and the page with a section per stage."""
    def call(path: str, body: dict[str, object]) -> dict[str, object]:
        return cast(dict[str, object], api(path, body))

    option = lambda name, color, i: {"id": f"o{i}", "name": name, "color": color}  # noqa: E731
    db = cast(str, call("/api/udb", {"name": "Checkout v2 — items"})["id"])
    props = cast(list[dict[str, str]], cast(dict[str, object], api(f"/api/udb/{db}"))["properties"])
    title = next(p["id"] for p in props if p["type"] == "title")

    def prop(name: str, type_: str, config: dict[str, object]) -> str:
        return cast(str, call(f"/api/udb/{db}/props", {"name": name, "type": type_, "config": config})["id"])

    key = prop("Key", "text", {})
    stage = prop("Stage", "select", {"options": [option(s, "#c98a63", i) for i, s in enumerate(STAGES)]})
    state = prop("State", "select", {"options": [option(s, c, i) for i, (s, c) in enumerate(STATES)]})
    pr = prop("PR", "url", {})
    deps = prop("Depends on", "relation", {"target_db": db, "reverse_name": "Unblocks"})
    rows: dict[str, str] = {}
    for k, name, s, st, number, _ in ITEMS:
        vals: dict[str, object] = {title: name, key: k, stage: f"o{s - 1}", state: f"o{[x for x, _ in STATES].index(st)}"}
        if number:
            vals[pr] = f"https://github.com/acme/checkout/pull/{number}"
        rows[k] = cast(str, call(f"/api/udb/{db}/rows", {"vals": vals})["id"])
    for k, *_, on in ITEMS:
        for d in on:
            call("/api/udb/links", {"prop_id": deps, "from_row": rows[k], "to_row": rows[d]})

    def section(heading: str, bullets: list[str]) -> list[dict[str, str]]:
        slug = re.sub(r"\W+", "-", heading.lower())
        return [{"type": "heading", "text": heading, "id": f"h-{slug}"}, {"type": "text", "text": "\n".join(bullets), "id": f"t-{slug}"}]

    content: list[dict[str, str]] = [
        {"type": "text", "id": "lead", "text": "Checkout v2 ships as one wave: 13 items across 5 stages. Each section below is a stage; its items and their state live in the items database, shown in the Wave panel."},
        *section("1 · Catalog & Units", ["- `sku_units` unified: piece, hour, km, ton", "- Price sources: fixed, measured, duration"]),
        *section("2 · Pricing & Import", ["- Versioned price lists, no overlaps", "- Supplier import merged (#201)"]),
        *section("3 · Cart & Orders", ["- `orders_view` & options merged", "- In review: #218 acceptance, #221 derived lines, #212 quantities", "- Left: lifecycle of derived lines, zones, customer screens", "> #221 is stacked on #218: merge them in that order."]),
        *section("4 · Shipping & Tracking {{yellow:API OK · labels not yet}}", ["- Shipments store weight, volume and distance", "- Carrier labels for one carrier only"]),
        *section("5 · Invoicing & Discounts", ["- D1: invoice from `order_prices`", "- D2: fixed and measured billing", "- Q1: positive discounts as views"]),
        {"type": "heading", "text": "Plan", "id": "h-plan"},
        {"type": "todo", "id": "todo-1", "text": "Agree the rounding rule with finance", "done": False},  # type: ignore[dict-item]
        {"type": "todo", "id": "todo-2", "text": "Load the demo catalog in staging", "done": False},  # type: ignore[dict-item]
        {"type": "heading", "text": "Items", "id": "h-items"},
        {"type": "database", "db_id": db, "id": "items-db"},
    ]
    page = cast(str, call("/api/pages", {"title": TITLE})["id"])
    call(f"/api/pages/{page}", {"content": content})
    call(f"/api/udb/{db}", {"page_id": page})
    return page, rows


def run(app: subprocess.Popen[bytes], log: Path, port_file: Path, reference: Path | None) -> None:
    bounds = settled_bounds(app)
    driver = GalleryDriver(log, bounds[:2], SHOTS, capture.snapshot)

    def save(name: str) -> None:
        time.sleep(0.9)  # the width eases for 320 ms and the layout fades in for 300 ms
        driver.move(1430, 890)
        image = settled_image(app, bounds)
        if image.size != SIZE:
            raise RuntimeError(f"Unexpected screenshot size: {image.size}")
        image.save(SHOTS / f"wave-{name}.png")
        print(f"wave-{name}.png", flush=True)

    def has(name: str) -> bool:
        rect = driver.rects().get(name)
        return bool(rect and rect[2] > 0 and rect[3] > 0)

    def need(*names: str) -> None:
        # the page, then its database, then the panel's first layout: slower than a click
        try:
            wait_for(app, " + ".join(names), lambda: True if all(has(n) for n in names) else None)
        except RuntimeError:
            settled_image(app, bounds).save(SHOTS / "wave-failed.png")
            raise

    try:
        origin, api = open_api(app, port_file)
        wait_for(app, "seeded demo", lambda: seeded_board(api))
        page, rows = fixture(api)
        if cast(dict[str, object], api("/api/open", {"page_id": page})).get("opened") is not True:
            raise RuntimeError("POST /api/open did not reach the window")
        need("page-view-" + page, "wave-toggle", "wave-panel", "wave-counter", "wave-next-action", "wave-critical")
        narrow = driver.rects()["wave-panel"]
        if not 360 <= narrow[2] <= 385:
            raise RuntimeError(f"Narrow panel is {narrow[2]}px wide, expected about 372")
        save("narrow")

        # a drag on the left edge follows the pointer exactly
        x, y, w, h = driver.rects()["wave-resize"]
        driver.move(x + w / 2, y + h / 2)
        driver.button(1, True)
        for dx in range(0, 121, 20):
            driver.move(x + w / 2 - dx, y + h / 2)
            time.sleep(0.05)
        driver.button(1, False)
        wait_for(app, "the dragged width", lambda: True if abs(driver.rects()["wave-panel"][2] - (narrow[2] + 120)) <= 3 else None)

        # Wider eases: widths between the two ends show up before it settles
        start = driver.rects()["wave-panel"][2]
        driver.click("wave-width")
        seen = []
        began = time.monotonic()
        while time.monotonic() - began < 0.6:
            seen.append(driver.rects()["wave-panel"][2])
            time.sleep(0.02)
        if not any(start + 8 < width < 632 for width in seen):
            raise RuntimeError(f"The panel jumped from {start}px to its wide width without easing: {seen}")
        need("wave-graph", "wave-edges", "wave-stage-card")
        wait_for(app, "the panel eased to about 640px", lambda: True if 630 <= driver.rects()["wave-panel"][2] <= 650 else None)
        nodes = [k for k in driver.rects() if k.startswith("wave-node-")]
        if len(nodes) != len(ITEMS):
            raise RuntimeError(f"Expected {len(ITEMS)} graph nodes, saw {len(nodes)}")
        time.sleep(1.5)  # the edge layer rasterizes off the main thread
        save("wide")

        driver.click("wave-next-action")
        need("wave-item-card")
        save("item")

        driver.click("wave-full")
        need("wave-exit-full", "wave-graph")
        if has("page-scroll"):
            raise RuntimeError("The page stays visible in full screen")
        time.sleep(1.5)
        save("full")
        driver.click("wave-exit-full")
        need("page-scroll", "wave-width")

        driver.click("wave-toggle")
        driver.wait(lambda: not has("wave-panel"), "panel closed")
        print("wave: narrow, wide, item, full screen, close", flush=True)
        if reference is not None:
            subprocess.run(["node", ROOT / "scripts/capture-wave-reference.mjs", reference, origin, SHOTS, page, TITLE],
                           check=True, timeout=120)
    finally:
        driver.close()
        unsupported = sorted(set(re.findall(r"unsupported class (\S+)", log.read_text(errors="replace"))))
        if unsupported:
            print("unsupported classes:", ", ".join(unsupported), flush=True)


def main() -> None:
    parser = argparse.ArgumentParser(description="Capture the Wave panel via headless.sh --wave.")
    parser.add_argument("--reference", type=Path, help="Built upstream app/web directory for comparison")
    parser.add_argument("--binary", type=Path, default=ROOT.parents[1] / "target/release/trame-desktop")
    args = parser.parse_args()
    reference = args.reference.resolve() if args.reference else None
    if reference is not None:
        if not (reference / "dist/index.html").is_file():
            parser.error("The reference web UI must be built first")
        os.environ["TRAME_WEB_DIR"] = str(reference / "dist")
    if [os.getenv(k) for k in ("TRAME_ISOLATED", "TRAME_DEMO", "TRACKER_PORT")] != ["1", "1", "0"]:
        parser.error("Launch through scripts/headless.sh --wave")
    port_file = Path(os.environ["TRAME_LOCAL_DIR"]) / "demo/port.json"
    if port_file.exists():
        parser.error("Expected a fresh isolated database")
    os.environ.update(TRAME_DESKTOP_DISABLE_WEBVIEW="1")
    capture.WINDOW_TITLE = "Trame"
    capture.WINDOW_SIZE = SIZE
    capture.DISPLAY_SIZE = (1600, 1000)
    SHOTS.mkdir(parents=True, exist_ok=True)
    log = SHOTS / "wave.log"
    with running(["kwin_x11", "--replace"], SHOTS / "wave-kwin.log") as wm:
        wait_for_wm(wm)
        with running([args.binary.resolve()], log) as app:
            run(app, log, port_file, reference)


if __name__ == "__main__":
    main()
