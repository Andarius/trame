import argparse
import importlib.util
import json
import os
import subprocess
import time
import uuid
from datetime import datetime, timezone
from urllib.error import HTTPError
from urllib.request import ProxyHandler, Request, build_opener
from pathlib import Path

from PIL import Image

import capture
from capture import ROOT, SHOTS, running, wait_for_wm
from capture_m1b import GalleryDriver
from capture_workspace import SIZE, get_board, open_api, seeded_board, settled_bounds, settled_image, wait_for

spec = importlib.util.spec_from_file_location("capture_dock", Path(__file__).with_name("capture-dock.py"))
dock = importlib.util.module_from_spec(spec)
spec.loader.exec_module(dock)
OUT = ROOT / ".scratch" / "parity-drawer"


def save_pair(native: Image.Image, reference: Path, name: str) -> None:
    web = Image.open(reference).convert("RGB")
    native.save(OUT / f"{name}-native.png")
    pair = Image.new("RGB", (native.width + web.width + 12, max(native.height, web.height)), (128, 128, 128))
    pair.paste(native.convert("RGB"), (0, 0))
    pair.paste(web, (native.width + 12, 0))
    pair.save(OUT / f"{name}.png")
    print(OUT / f"{name}.png", flush=True)


def open_card(app, driver: GalleryDriver, card_id: str) -> None:
    wait_for(app, "the card on the board", lambda: f"session-card-{card_id}" in driver.rects() or None)
    time.sleep(1.0)  # the board reflows as the cards land
    x, y, _, _ = driver.rects()[f"session-card-{card_id}"]
    driver.move(x + 40, y + 14)  # the title row: the centre hits the story chip
    driver.button(1, True)
    driver.button(1, False)
    wait_for(app, "drawer", lambda: "drawer-title" in driver.rects() or None)
    time.sleep(0.8)


def placed(driver: GalleryDriver, name: str):
    """A resume-menu row once the menu is placed beside the trigger; until then it is hidden, inert and at the top left."""
    rects = driver.rects()
    row, trigger = rects.get(name), rects.get("drawer-resume-menu")
    return row if row and trigger and row[0] > trigger[0] - 400 else None


def card_of(api, card_id: str) -> dict:
    return next(s for s in get_board(api)["sessions"] if s["id"] == card_id)


def type_text(driver: GalleryDriver, text: str) -> None:
    for ch in text:
        driver.key(ch)


def check(name: str, ok: bool) -> None:
    print(f"CHECK {'ok  ' if ok else 'FAIL'} {name}", flush=True)
    if not ok:
        raise RuntimeError(f"behaviour check failed: {name}")


def behaviour(app, driver: GalleryDriver, api, board, bounds, home: Path, theme: str) -> None:
    """Drive the drawer: auto-save, esc, resume menu and its modes, history, delete."""
    cards = [s for s in board["sessions"] if s["client_id"]]
    first, doomed = cards[0], cards[1]
    wait_for(app, "board", lambda: f"session-card-{first['id']}" in driver.rects() or None)
    open_card(app, driver, first["id"])
    driver.click("drawer-branch")
    type_text(driver, "qa")
    driver.click("drawer-title")  # blur
    wait_for(app, "branch saved", lambda: card_of(api, first["id"])["branch"] == f"{first['branch'] or ''}qa" or None)
    check("branch blur saves", True)
    driver.click("drawer-next")
    type_text(driver, "qa")
    driver.click("drawer-branch")
    wait_for(app, "next step saved", lambda: card_of(api, first["id"])["next_step"] == "qa" or None)
    check("next step blur saves", True)
    driver.key("Escape")
    time.sleep(0.6)
    check("esc closes the drawer", "drawer-title" not in driver.rects())
    open_card(app, driver, first["id"])
    driver.click("drawer-resume-menu")
    wait_for(app, "resume menu", lambda: placed(driver, "drawer-mode-embedded"))
    ids = ["drawer-agent-claude", "drawer-agent-codex", "drawer-mode-embedded", "drawer-mode-window", "drawer-mode-tab", "drawer-mode-desktop"]
    check("resume menu lists agents and modes", all(i in driver.rects() for i in ids))
    # the demo backend refuses resumes (409), so the missing-folder dialog is not reachable here
    driver.click("drawer-mode-embedded")
    time.sleep(1.5)
    settled_image(app, bounds).save(OUT / f"resume-embedded-{theme}.png")
    check("a refused resume keeps the drawer open", "drawer-title" in driver.rects())
    driver.click("drawer-resume-menu")
    wait_for(app, "resume menu", lambda: placed(driver, "drawer-mode-window"))
    driver.click("drawer-mode-window")
    time.sleep(1.5)
    settled_image(app, bounds).save(OUT / f"resume-window-{theme}.png")
    check("other modes keep the drawer open", "drawer-title" in driver.rects())
    driver.key("Escape")
    time.sleep(0.5)
    open_card(app, driver, doomed["id"])
    driver.click("drawer-delete")
    wait_for(app, "confirm", lambda: "confirm-accept" in driver.rects() or None)
    driver.click("confirm-accept")
    wait_for(app, "session deleted", lambda: all(s["id"] != doomed["id"] for s in get_board(api)["sessions"]) or None)
    check("delete with confirm removes the session", True)


def live_flows(app, driver: GalleryDriver, api, origin, bounds, home: Path, theme: str) -> None:
    """Leave the demo (it refuses resumes with a 409) and drive Full history and the missing-folder dialog on seeded cards."""
    driver_post = lambda path, payload: api(path, payload)
    driver_post("/api/demo/exit", {})
    sid = str(uuid.UUID(int=1))
    mine = {"title": "history card", "status": "active", "repo_path": str(home / "src" / "acme-api"), "claude_id": sid, "agent": "claude"}
    gone = {"title": "folder card", "status": "active", "repo_path": "/nonexistent/acme/gone-repo", "agent": "claude"}
    ids = {}
    # a transcript in the isolated backend's Claude projects dir, so the card resumes locally
    projects = Path(os.environ["TRAME_LOCAL_DIR"]) / "claude-projects" / "-drawer-parity"
    projects.mkdir(parents=True, exist_ok=True)
    now = datetime.now(timezone.utc).isoformat()
    lines = [{"type": "user", "timestamp": now, "message": {"role": "user", "content": "Work on the invoice export"}},
             {"type": "assistant", "timestamp": now, "message": {"model": "claude-opus-5-5", "content": [{"type": "text", "text": "Done."}]}}]
    (projects / f"{sid}.jsonl").write_text("".join(json.dumps(l) + "\n" for l in lines))
    for key, body in (("history", mine), ("gone", gone)):
        api("/api/sessions", {**body, "no_event": True})
    wait_for(app, "seeded cards", lambda: {s["title"]: s["id"] for s in get_board(api)["sessions"]} if len(get_board(api)["sessions"]) >= 2 else None)
    ids = {s["title"]: s["id"] for s in get_board(api)["sessions"]}
    driver.click("rail-sessions")
    wait_for(app, "cards", lambda: f"session-card-{ids['history card']}" in driver.rects() or None)
    open_card(app, driver, ids["history card"])
    for card_title in ("history card", "folder card"):
        try:
            probe = api("/api/resume", {"id": ids[card_title], "probe": True})
        except HTTPError as e:
            probe = {"status": e.code, "body": e.read().decode()[:200]}
        print("probe", card_title, {k: v for k, v in probe.items() if k != "desktop"}, flush=True)
    wait_for(app, "full history button", lambda: "drawer-history" in driver.rects() or None)
    driver.click("drawer-history")
    time.sleep(2)
    settled_image(app, bounds).save(OUT / f"history-{theme}.png")
    check("Full history opens", "history-title" in driver.rects())
    driver.key("Escape")
    time.sleep(0.5)
    driver.key("Escape")
    time.sleep(0.5)
    open_card(app, driver, ids["folder card"])
    wait_for(app, "resume button", lambda: "drawer-resume-menu" in driver.rects() or None)
    token = api("/api/term/token")["token"]
    try:
        req = Request(origin + "/api/term", data=json.dumps({"cwd": gone["repo_path"], "command": "true", "title": "t"}).encode(),
                      headers={"Content-Type": "application/json", "x-trame-term": token})
        print("term open:", build_opener(ProxyHandler({})).open(req, timeout=10).read()[:200], flush=True)
    except HTTPError as e:
        print("term open:", e.code, e.read()[:300], flush=True)
    time.sleep(1.5)
    driver.click("drawer-resume-menu")
    wait_for(app, "resume menu", lambda: placed(driver, "drawer-mode-embedded"))
    driver.click("drawer-mode-embedded")
    wait_for(app, "missing folder dialog", lambda: "missing-folder-title" in driver.rects() or None)
    check("resuming a card whose folder is gone opens the missing-folder dialog", True)
    time.sleep(0.5)
    settled_image(app, bounds).save(OUT / f"missing-folder-{theme}.png")
    driver.click("missing-folder-cancel")
    time.sleep(0.5)
    check("dialog closes", "missing-folder-title" not in driver.rects())


def run(app, log: Path, args: argparse.Namespace) -> None:
    bounds = settled_bounds(app)
    origin, api = open_api(app, Path(os.environ["TRAME_LOCAL_DIR"]) / "demo/port.json")
    board = wait_for(app, "demo seed", lambda: seeded_board(api))
    terms = dock.seed_agents(origin, board, Path(os.environ["HOME"]))
    card = next(s for s in board["sessions"] if s["client_id"])
    driver = GalleryDriver(log, bounds[:2], SHOTS, capture.snapshot)
    theme = args.theme
    shots: dict[str, Image.Image] = {}
    try:
        wait_for(app, "board card", lambda: f"session-card-{card['id']}" in driver.rects() or None)
        x, y, _, _ = driver.rects()[f"session-card-{card['id']}"]
        driver.move(x + 40, y + 14)  # the title row: the centre hits the story chip
        driver.button(1, True)
        driver.button(1, False)
        wait_for(app, "drawer", lambda: "drawer-title" in driver.rects() or None)
        time.sleep(1.5)
        shots["board"] = settled_image(app, bounds)
        driver.click("drawer-expand")
        time.sleep(1.5)
        shots["expanded"] = settled_image(app, bounds)
        driver.click("rail-sessions")  # Escape goes back in the history, which may be a page now
        time.sleep(1.0)
        x, y, _, _ = driver.rects()[f"session-card-{card['id']}"]
        driver.move(x + 40, y + 14)
        driver.button(1, True)
        driver.button(1, False)
        wait_for(app, "the drawer again", lambda: "drawer-resume-menu" in driver.rects() or None)
        driver.click("drawer-resume-menu")
        time.sleep(0.6)
        shots["menu"] = settled_image(app, bounds)
        driver.key("Escape")
        time.sleep(0.5)
        driver.key("Escape")
        time.sleep(1.0)
        driver.click("agents-toggle")
        wait_for(app, "the fake agents' rows", lambda: all(f"term-agent-{t}" in driver.rects() for t in terms) or None)
        time.sleep(0.8)
        driver.click(f"term-agent-{terms[0]}")
        time.sleep(2.0)
        if "drawer-title" not in driver.rects():  # the card tool opens by itself when the agent has a card
            driver.click("term-tool-card")
        time.sleep(1.5)
        shots["dock"] = settled_image(app, bounds)
        ref = OUT / f"ref-{theme}"
        ref.mkdir(exist_ok=True)
        subprocess.run(["node", "scripts/capture-drawer-reference.mjs", str(args.reference), origin, terms[0], card["title"], str(ref), theme],
                       check=True, timeout=180)
        for name, image in shots.items():
            save_pair(image, ref / f"{name}.png", f"{name}-{theme}")
        driver.click("rail-sessions")
        time.sleep(1.0)
        behaviour(app, driver, api, board, bounds, Path(os.environ["HOME"]), theme)
        live_flows(app, driver, api, origin, bounds, Path(os.environ["HOME"]), theme)
    except Exception:
        settled_image(app, bounds).save(OUT / f"failed-{theme}.png")
        raise
    finally:
        driver.close()


def main() -> None:
    parser = argparse.ArgumentParser(description="Capture the session drawer (board, expanded, Agents dock) beside the web reference.")
    parser.add_argument("--binary", type=Path, default=ROOT.parents[1] / "target/release/trame-desktop")
    parser.add_argument("--reference", type=Path, required=True, help="Built Trame app/web checkout")
    parser.add_argument("--theme", choices=("light", "dark"), default="light")
    args = parser.parse_args()
    if (os.environ.get("TRAME_ISOLATED"), os.environ.get("TRAME_DEMO"), os.environ.get("TRACKER_PORT")) != ("1", "1", "0"):
        parser.error("use scripts/headless.sh --drawer")
    args.reference = args.reference.resolve()
    if not (args.reference / "dist/index.html").is_file():
        parser.error("--reference needs a Vite build")
    os.environ["TRAME_WEB_DIR"] = str(args.reference / "dist")
    home = Path(os.environ["XDG_STATE_HOME"]) / "home"
    home.mkdir()
    os.environ["HOME"] = str(home)
    root = Path(os.environ["TRAME_LOCAL_DIR"])
    root.mkdir(parents=True, exist_ok=True)
    (root / "gpui-preferences.json").write_text(json.dumps({"trame:native-appearance": json.dumps({"theme": args.theme, "scale": 1})}))
    capture.WINDOW_TITLE = "Trame"
    capture.WINDOW_SIZE, capture.DISPLAY_SIZE = SIZE, (1600, 1000)
    SHOTS.mkdir(parents=True, exist_ok=True)
    OUT.mkdir(parents=True, exist_ok=True)
    log = SHOTS / f"drawer-{args.theme}.log"
    with running(["kwin_x11", "--replace"], SHOTS / "drawer-kwin.log") as wm:
        wait_for_wm(wm)
        with running([args.binary.resolve()], log) as app:
            run(app, log, args)


if __name__ == "__main__":
    main()
