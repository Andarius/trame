import argparse
import math
import os
import subprocess
import time
from pathlib import Path
from typing import TypedDict, cast

from PIL import Image, ImageChops

import capture
from capture import ROOT, SHOTS, Box, running, wait_for_wm, xclick
from capture_m1b import GalleryDriver

from capture_workspace import (
    SIZE, Api, Board, Session, get_board, open_api, screenshot, seeded_board, settled_bounds, settled_image, visible_rect, wait_for,
)

CARD = "session-card-"
COLUMN = "status-column-"


class Presence(TypedDict):
    session_id: str
    state: str


def changed_pixels(before: Image.Image, after: Image.Image, region: Box) -> int:
    delta = ImageChops.difference(before.crop(region), after.crop(region)).convert("L")
    return sum(delta.histogram()[12:])


def view_pixels(driver: GalleryDriver, bounds: Box, name: str, before: Image.Image) -> Image.Image | None:
    region = visible_rect(driver.rects(), name)
    if region is not None:
        after = screenshot(bounds)
        if changed_pixels(before, after, region) > 500:
            return after
    return None


def painted_board(driver: GalleryDriver, bounds: Box, prefix: str) -> Image.Image | None:
    rects = driver.rects()
    regions = [region for name in rects if name.startswith(prefix) and (region := visible_rect(rects, name)) is not None]
    if not regions:
        return None
    image = screenshot(bounds)
    # A painted column header or card has text antialiasing in its first rows.
    for left, top, right, bottom in regions:
        if image.crop((left, top, right, min(bottom, top + 40))).getcolors(maxcolors=32) is None:
            return image
    return None


def save(image: Image.Image, name: str) -> None:
    path = SHOTS / f"m3-{name}.png"
    image.save(path)
    print(path, flush=True)


def sample_idle(app: subprocess.Popen[bytes], seconds: float) -> None:
    time.sleep(2)
    capture.cpu_sample(app, seconds)
    status = Path(f"/proc/{app.pid}/status").read_text().splitlines()
    rss_kib = int(next(line.split()[1] for line in status if line.startswith("VmRSS:")))
    print(f"idle_rss_kib={rss_kib} idle_rss_mib={rss_kib / 1024:.2f}", flush=True)


def card_title_point(driver: GalleryDriver, card: str) -> tuple[float, float]:
    driver.wait(lambda: card in driver.rects(), card)
    x, y, width, height = driver.rects()[card]
    return x + width / 2, y + min(16, height / 2)


def drag_card(driver: GalleryDriver, card: str, destination: str) -> None:
    source_x, source_y = card_title_point(driver, card)
    x, y, width, height = driver.rects()[destination]
    target_x, target_y = x + width / 2, y + min(height / 2, 60)
    driver.move(source_x, source_y)
    driver.button(1, True)
    time.sleep(0.04)
    for step in range(1, 9):
        driver.move(source_x + (target_x - source_x) * step / 8, source_y + (target_y - source_y) * step / 8)
        time.sleep(0.025)
    driver.button(1, False)


def add_demo_presence(api: Api, waiting: Session, working: Session) -> None:
    api(f"/api/sessions/{waiting['id']}/presence", {
        "state": "waiting", "harness": "codex", "name": "QA Codex", "question": "Ready for review?",
    })
    api(f"/api/sessions/{working['id']}/presence", {
        "state": "working", "harness": "claude", "name": "QA Claude Code", "step": "Checking the demo board",
    })
    presence = cast(list[Presence], api("/api/agent-presence"))
    states = {agent["session_id"]: agent["state"] for agent in presence}
    if states.get(waiting["id"]) != "waiting" or states.get(working["id"]) != "working":
        raise RuntimeError("The isolated agent presence fixtures did not register")


def verify_title_edit(app: subprocess.Popen[bytes], driver: GalleryDriver, api: Api, session: Session) -> None:
    driver.click("drawer-title")
    driver.key("End")
    driver.key("space")
    driver.key("q")
    driver.key("a")
    # the drawer auto-saves a field when it loses focus, as in v0.37
    driver.key("Tab")
    expected = f"{session['title']} qa"

    def persisted() -> Session | None:
        sessions = get_board(api)["sessions"]
        return next((s for s in sessions if s["id"] == session["id"] and s["title"] == expected), None)

    wait_for(app, "drawer title edit to persist", persisted)
    print(f"title_edit_verified id={session['id']} title={expected!r}", flush=True)


def verify_board_filters(app: subprocess.Popen[bytes], driver: GalleryDriver, board: Board) -> None:
    def expect_cards(description: str, expected: set[str]) -> None:
        def matches() -> bool | None:
            rendered = {name.removeprefix(CARD) for name in driver.rects() if name.startswith(CARD)}
            return True if rendered == expected else None

        wait_for(app, description, matches)

    all_cards = {s["id"] for s in board["sessions"]}
    redesigned = {s["id"] for s in board["sessions"] if "redesign" in s["title"].lower()}
    if not redesigned or redesigned == all_cards:
        raise RuntimeError("No partial match for the demo title search")
    driver.click("session-query")
    for key in "redesign":
        driver.key(key)
    expect_cards("matching title filter", redesigned)
    driver.key("z")
    expect_cards("unmatched title filter", set())
    driver.key("a", "Control_L")
    driver.key("BackSpace")
    expect_cards("cleared title filter", all_cards)
    driver.key("Escape")
    print(f"title_filter_verified matched={len(redesigned)} unmatched=0 cleared={len(all_cards)}", flush=True)

    project = next(p for p in board["projects"] if p["name"] == "Acme Web")
    project_cards = {s["id"] for s in board["sessions"] if s["client_id"] == project["id"]}
    if not project_cards or project_cards == all_cards:
        raise RuntimeError("No partial match for the demo project filter")
    # v0.38 filters by project in the query; its sidebar rows open the project page
    driver.click("session-query")
    for key in "project":
        driver.key(key)
    driver.key("colon", "Shift_L")
    for key in "acme":
        driver.key(key)
    expect_cards("project selection", project_cards)
    driver.key("a", "Control_L")
    driver.key("BackSpace")
    expect_cards("cleared project selection", all_cards)
    driver.key("Escape")
    print(f"project_filter_verified project={project['name']!r} matched={len(project_cards)} cleared={len(all_cards)}", flush=True)


def wait_for_drawer_data(app: subprocess.Popen[bytes], driver: GalleryDriver, start: int, origin: str, session: Session) -> None:
    base = f"/api/sessions/{session['id']}"
    paths = {f"{base}/events", f"{base}/links", "/api/due", "/api/tags"}
    if session["specs_page_id"]:
        paths.add(f"/api/pages/{session['specs_page_id']}/events")

    def loaded() -> bool | None:
        responses = driver.logs()[start:]
        return True if all(f'"url":"{origin}{path}"' in responses for path in paths) else None

    wait_for(app, "the drawer's activity and metadata responses", loaded)


def run_board(app: subprocess.Popen[bytes], log: Path, port_file: Path, args: argparse.Namespace, started: float) -> None:
    bounds = settled_bounds(app)
    driver = GalleryDriver(log, bounds[:2], SHOTS, capture.snapshot)
    try:
        wait_for(app, "first board columns", lambda: painted_board(driver, bounds, COLUMN))
        print(f"first_board_paint_ms={(time.monotonic() - started) * 1000:.1f}", flush=True)
        wait_for(app, "first demo card pixels", lambda: painted_board(driver, bounds, CARD))
        print(f"first_demo_card_ms={(time.monotonic() - started) * 1000:.1f}", flush=True)
        origin, api = open_api(app, port_file)
        board = wait_for(app, "the seeded demo board", lambda: seeded_board(api))
        count = len(board["sessions"])

        def seeded_commit() -> bool | None:
            return True if f"debug: sessions_board {count}" in driver.logs().splitlines() else None

        wait_for(app, "the seeded board commit", seeded_commit)
        wait_for(app, "seeded board card pixels", lambda: painted_board(driver, bounds, CARD))
        initial = settled_image(app, bounds)
        save(initial, "board")
        sample_idle(app, args.idle_seconds)

        rects = driver.rects()
        statuses = [s["key"] for s in board["statuses"] if visible_rect(rects, COLUMN + s["key"])]
        sessions = {s["id"]: s for s in board["sessions"]}
        candidates = [
            sessions[name.removeprefix(CARD)]
            for name in rects
            if name.startswith(CARD) and name.removeprefix(CARD) in sessions and visible_rect(rects, name)
        ]
        candidates.sort(key=lambda s: (s["status"] != "active", rects[CARD + s["id"]][1]))
        if not candidates or len(statuses) < 2:
            raise RuntimeError("The board needs a visible card and at least two visible status columns")
        session = candidates[0]
        card = CARD + session["id"]
        destination = next(key for key in statuses if key != session["status"])

        driver.move(*card_title_point(driver, card))
        before_click = len(driver.logs())
        clicked = time.monotonic()
        driver.button(1, True)
        driver.button(1, False)
        wait_for(app, "drawer pixels", lambda: view_pixels(driver, bounds, "card-drawer", initial))
        print(f"click_to_drawer_ms={(time.monotonic() - clicked) * 1000:.1f}", flush=True)
        wait_for_drawer_data(app, driver, before_click, origin, session)
        save(settled_image(app, bounds), "drawer")
        driver.click("drawer-close")
        wait_for(app, "closed drawer", lambda: True if "card-drawer" not in driver.rects() else None)

        reference_error = None
        if args.reference:
            try:
                subprocess.run(
                    [
                        "node", ROOT / "scripts/capture-board-reference.mjs", args.reference, origin,
                        session["title"], SHOTS / "ref-board.png",
                    ],
                    check=True,
                    timeout=45,
                )
            except (OSError, subprocess.SubprocessError) as exc:
                reference_error = exc

        before_drag = len(driver.logs())
        drag_card(driver, card, COLUMN + destination)

        def moved() -> Session | None:
            sessions = get_board(api)["sessions"]
            return next((s for s in sessions if s["id"] == session["id"] and s["status"] == destination), None)

        wait_for(app, "card status to persist after drag", moved)
        print(f"drag_verified id={session['id']} title={session['title']!r} {session['status']} -> {destination}", flush=True)
        column = visible_rect(driver.rects(), COLUMN + destination)
        if column is None:
            raise RuntimeError("The destination status column is no longer visible")

        def moved_pixels() -> Image.Image | None:
            card_bounds = visible_rect(driver.rects(), card)
            if card_bounds and column[0] <= card_bounds[0] < card_bounds[2] <= column[2]:
                image = screenshot(bounds)
                if changed_pixels(initial, image, card_bounds) > 500:
                    return image
            return None

        wait_for(app, "moved card pixels in the destination column", moved_pixels)
        after_drag = settled_image(app, bounds)
        if '"card-drawer":' in driver.logs()[before_drag:]:
            raise RuntimeError("Dropping a card opened the drawer")
        save(after_drag, "drag")

        other_session = next(s for s in board["sessions"] if s["id"] != session["id"])
        add_demo_presence(api, session, other_session)
        driver.click("agents-toggle")
        driver.move(SIZE[0] / 2, SIZE[1] / 2)
        agent_cards = [f"agent-card-{item['id']}" for item in (session, other_session)]

        def agent_rows() -> bool | None:
            rects = driver.rects()
            return True if all(visible_rect(rects, name) for name in agent_cards) else None

        wait_for(app, "waiting and working agent rows", agent_rows)
        wait_for(app, "agents sidebar pixels", lambda: view_pixels(driver, bounds, "agents-sidebar", after_drag))
        save(settled_image(app, bounds), "agents")
        print("agents_presence_verified waiting=QA_Codex working=QA_Claude_Code", flush=True)
        driver.click("rail-sessions")
        wait_for(app, "closed agents sidebar", lambda: True if "agents-sidebar" not in driver.rects() else None)
        verify_board_filters(app, driver, board)
        settled_image(app, bounds)
        driver.move(*card_title_point(driver, card))
        driver.button(1, True)
        time.sleep(0.03)
        driver.button(1, False)
        verify_title_edit(app, driver, api, session)

        pg_pid = int((port_file.parent / "postgres/postmaster.pid").read_text().splitlines()[0])
        supervisor = int(Path(f"/proc/{pg_pid}/stat").read_text().rsplit(")", 1)[1].split()[1])
        _, top, right, _ = bounds
        xclick(right - 12, top - 12)
        if app.wait(timeout=12) != 0 or port_file.exists():
            raise RuntimeError("Window close did not shut down the isolated backend cleanly")
        if any(Path(f"/proc/{pid}").exists() for pid in (pg_pid, supervisor)):
            raise RuntimeError("A PostgreSQL process survived window close")
        if reference_error is not None:
            raise RuntimeError("Web reference capture failed") from reference_error
    finally:
        driver.close()


def main() -> None:
    capture.WINDOW_TITLE = "Trame"
    capture.WINDOW_SIZE = SIZE
    capture.DISPLAY_SIZE = (1600, 1000)
    parser = argparse.ArgumentParser(description="Capture and measure the isolated Trame board via headless.sh --board.")
    target = ROOT / os.environ.get("CARGO_TARGET_DIR", "target")
    parser.add_argument("--binary", type=Path, default=target / "release" / "trame-desktop")
    parser.add_argument("--idle-seconds", type=float, default=10, help="Idle CPU sample duration (default: 10 seconds)")
    parser.add_argument("--reference", type=Path, metavar="APP_WEB", help="Built web app directory for the Chromium comparison")
    args = parser.parse_args()
    binary = args.binary.resolve()
    if not binary.is_file() or not os.access(binary, os.X_OK):
        parser.error(f"binary is not executable: {binary}")
    if not math.isfinite(args.idle_seconds) or args.idle_seconds <= 0:
        parser.error("--idle-seconds must be positive and finite")
    if args.reference:
        args.reference = args.reference.resolve()
        dist = args.reference / "dist"
        if not (dist / "index.html").is_file():
            parser.error(f"Vite build is missing: {dist}")
        os.environ["TRAME_WEB_DIR"] = str(dist)
        (SHOTS / "ref-board.png").unlink(missing_ok=True)

    if os.environ.get("TRAME_ISOLATED") != "1" or os.environ.get("TRAME_DEMO") != "1" or os.environ.get("TRACKER_PORT") != "0":
        parser.error("run through scripts/headless.sh --board for an isolated demo")
    port_file = Path(os.environ["TRAME_LOCAL_DIR"]) / "demo/port.json"
    if port_file.exists():
        parser.error(f"expected a fresh isolated demo: {port_file}")
    SHOTS.mkdir(parents=True, exist_ok=True)
    for name in ("board", "drawer", "drag", "agents"):
        (SHOTS / f"m3-{name}.png").unlink(missing_ok=True)
    log = SHOTS / "m3.log"
    wm_log = SHOTS / "m3-kwin.log"
    try:
        with running(["kwin_x11", "--replace"], wm_log) as wm:
            wait_for_wm(wm)
            started = time.monotonic()
            with running([binary], log) as app:
                run_board(app, log, port_file, args, started)
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as exc:
        parser.exit(1, f"{exc}\nTrame log: {log}\nKWin log: {wm_log}\n")


if __name__ == "__main__":
    main()
