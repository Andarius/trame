import argparse
import importlib.util
import json
import os
import subprocess
import time
import uuid
from pathlib import Path
from typing import cast
from urllib.request import Request, urlopen

from PIL import Image

import capture
from capture import ROOT, SHOTS, running, wait_for_wm
from capture_m1b import GalleryDriver
from capture_workspace import SIZE, open_api, screenshot, seeded_board, settled_bounds, wait_for

spec = importlib.util.spec_from_file_location("capture_dock", Path(__file__).with_name("capture-dock.py"))
dock = importlib.util.module_from_spec(spec)
spec.loader.exec_module(dock)
OUT = ROOT / ".scratch" / "parity-final"
QUERY = "status:a tag:p1"


def still(bounds) -> Image.Image:
    """The window after a pause: the tree's live ring spins, so its pixels never settle."""
    time.sleep(0.8)
    return screenshot(bounds)


def check(name: str, ok: bool, detail: object = "") -> None:
    print(f"CHECK {'ok  ' if ok else 'FAIL'} {name} {detail}".rstrip(), flush=True)
    if not ok:
        raise RuntimeError(f"check failed: {name}")


def save_pair(native: Image.Image, reference: Path, name: str) -> None:
    native.save(OUT / f"{name}-native.png")
    if not reference.exists():
        return
    web = Image.open(reference).convert("RGB")
    pair = Image.new("RGB", (native.width + web.width + 12, max(native.height, web.height)), (128, 128, 128))
    pair.paste(native.convert("RGB"), (0, 0))
    pair.paste(web, (native.width + 12, 0))
    pair.save(OUT / f"{name}.png")
    print(OUT / f"{name}.png", flush=True)


def post(origin: str, path: str, body: dict[str, object]) -> object:
    token = json.load(urlopen(origin + "/api/term/token"))["token"]
    request = Request(origin + path, json.dumps(body).encode(), {"content-type": "application/json", "x-trame-term": token})
    return json.load(urlopen(request))


def seed_tree_presence(origin: str, api, board) -> None:
    """A working agent on a block of a sidebar page, so its tree row and its project's carry the live marker."""
    pages = cast(list[dict[str, str]], api("/api/pages"))
    specs = {s["specs_page_id"] for s in board["sessions"]}
    for page in pages:
        if page["kind"] == "project" or page["id"] in specs:
            continue
        blocks = cast(dict, api(f"/api/pages/{page['id']}"))["content"]
        if blocks:
            card = board["sessions"][0]
            post(origin, f"/api/sessions/{card['id']}/presence",
                 {"state": "working", "harness": "claude", "model": "opus", "page_id": page["id"], "block_id": blocks[0]["id"]})
            print(f"presence on page {page['title']!r}", flush=True)
            return
    raise RuntimeError("no sidebar page with a block")


def prefs(name: str) -> dict[str, str]:
    """A preferences file of the isolated data dir (terminal ones sit in the workspace's own root)."""
    path = next(Path(os.environ["TRAME_LOCAL_DIR"]).glob(f"**/{name}"), None)
    return json.loads(path.read_text()) if path else {}


def set_session_status(home: Path, session_id: str, status: str) -> None:
    for path in (home / ".claude" / "sessions").glob("*.json"):
        state = json.loads(path.read_text())
        if state.get("sessionId") == session_id:
            state["status"] = status
            state["updatedAt"] = int(time.time() * 1000)
            path.write_text(json.dumps(state))
            return
    raise RuntimeError(f"no session file for {session_id}")


def run(app, log: Path, args: argparse.Namespace) -> None:
    bounds = settled_bounds(app)
    origin, api = open_api(app, Path(os.environ["TRAME_LOCAL_DIR"]) / "demo/port.json")
    board = wait_for(app, "demo seed", lambda: seeded_board(api))
    home = Path(os.environ["HOME"])
    terms = dock.seed_agents(origin, board, home)
    seed_tree_presence(origin, api, board)
    driver = GalleryDriver(log, bounds[:2], SHOTS, capture.snapshot)
    theme = args.theme
    shots: dict[str, Image.Image] = {}
    try:
        # reload: a fresh engine, the same shells (their PTYs live in the backend), the same view
        driver.click("agents-toggle")
        wait_for(app, "the agents' rows", lambda: f"term-agent-{terms[0]}" in driver.rects() or None)
        time.sleep(0.8)
        driver.click(f"term-agent-{terms[0]}")
        wait_for(app, "its shell", lambda: f"term-shell-{terms[0]}" in driver.rects() or None)
        time.sleep(1.5)
        before = {t["id"] for t in dock.list_terms(origin)}
        still(bounds).save(OUT / f"reload-before-{theme}.png")
        driver.click("recent-search")  # a focused shell keeps Ctrl+R for itself
        time.sleep(0.3)
        mark = len(driver.logs())
        driver.key("r", "Control_L")
        wait_for(app, "the reloaded UI", lambda: "trame_commit=1\n" in driver.logs()[mark:] or None)
        wait_for(app, "the reattached shell", lambda: f"term-shell-{terms[0]}" in driver.rects() or None)
        time.sleep(2.5)
        shots["reload"] = still(bounds)
        after = {t["id"] for t in dock.list_terms(origin)}
        check("reload keeps every shell alive", before == after and set(terms) <= after, sorted(after - before))
        check("reload restores the Agents view on the same shell", f"term-agent-{terms[0]}" in driver.rects())
        check("the reloaded engine runs without errors", "Hermes:" not in driver.logs()[mark:] and "Reload:" not in driver.logs()[mark:])

        # Copy / Reply: the old workspace preference moved into gpui-terminal.json
        moved = (prefs("gpui-terminal.json").get("trame:termSelectionBubble"), prefs("gpui-preferences.json").get("trame:termSelectionBubble"))
        check("selection bubble setting migrated", moved == ("true", None), moved)
        x, y, w, _ = driver.rects()[f"term-shell-{terms[0]}"]
        driver.move(x + 12, y + 12)
        driver.button(1, True)
        for i in range(1, 11):
            driver.move(x + 12 + i * 24, y + 12)
            time.sleep(0.03)
        driver.button(1, False)
        time.sleep(0.8)
        shots["bubble"] = still(bounds)
        driver.key("Escape")
        time.sleep(0.4)

        # a shell is seen only while its window has the keyboard
        driver.click(f"term-agent-{terms[1]}")
        wait_for(app, "the busy shell", lambda: f"term-shell-{terms[1]}" in driver.rects() or None)
        time.sleep(1.5)
        # KWin hands the keyboard to a window as it maps
        thief = subprocess.Popen(["xmessage", "-geometry", "+1450+880", "elsewhere"])
        try:
            time.sleep(2.0)
            check("another window has the keyboard", '"window":null' in driver.logs().rsplit("hostActive", 1)[-1][:20])
            set_session_status(home, str(uuid.UUID(int=2)), "idle")
            wait_for(app, "the finished mark", lambda: "finished" in driver.rects() or None)
            time.sleep(0.5)
            shots["unseen-unfocused"] = still(bounds)
            x, y, w, h = driver.rects()[f"term-shell-{terms[1]}"]
            driver.move(x + w / 2, y + h / 2)
            driver.button(1, True)
            driver.button(1, False)
            time.sleep(2)
            check("the shell is seen once its window has the keyboard", "finished" not in driver.rects())
            shots["unseen-focused"] = still(bounds)
        finally:
            thief.terminate()

        # palette: open shells are hits
        driver.key("Escape")
        driver.click("rail-sessions")
        time.sleep(0.8)
        driver.key("p", "Control_L")
        wait_for(app, "palette", lambda: "palette-input" in driver.rects() or None)
        for ch in "landing":
            driver.key(ch)
        time.sleep(1.0)
        driver.move(SIZE[0] - 3, SIZE[1] - 3)
        shots["palette-terminal"] = still(bounds)
        driver.key("Escape")
        time.sleep(0.5)

        # the sidebar tree's live markers
        shots["sidebar-live"] = still(bounds)

        # session bar: complete mid-query, where the caret is
        driver.click("session-query")
        for ch in QUERY:
            if ch == ":":
                driver.key("semicolon", "Shift_L")
            else:
                driver.key("space" if ch == " " else ch)
        for _ in range(len(" tag:p1")):
            driver.key("Left")
        time.sleep(0.8)
        shots["caret-suggest"] = still(bounds)
        driver.key("Return")
        time.sleep(1.0)
        query = json.loads(prefs("gpui-preferences.json").get("trame:board-prefs", "{}")).get("query")
        check("completing mid-query replaces the token under the caret", query == "status:active tag:p1", repr(query))
        shots["caret-done"] = still(bounds)
        driver.click("session-query")
        driver.key("a", "Control_L")
        driver.key("BackSpace")
        driver.key("Escape")

        # the list shares the board's floating selection bar
        driver.click("tab-list")
        first = board["sessions"][0]["id"]
        wait_for(app, "the list", lambda: "session-list" in driver.rects() or None)
        time.sleep(0.8)  # board cards share the checkbox ids: read the list's
        driver.click(f"session-select-{first}")
        wait_for(app, "selection bar", lambda: "selection-delete" in driver.rects() or None)
        driver.move(SIZE[0] - 3, SIZE[1] - 3)
        shots["list-selection"] = still(bounds)
        driver.key("Escape")

        ref = OUT / f"ref-{theme}"
        ref.mkdir(exist_ok=True)
        subprocess.run(["node", "scripts/capture-final-reference.mjs", str(args.reference), origin, str(ref), theme, QUERY],
                       check=True, timeout=180)
        for name, image in shots.items():
            save_pair(image, ref / f"{name}.png", f"{name}-{theme}")
    except Exception:
        still(bounds).save(OUT / f"failed-{theme}.png")
        raise
    finally:
        driver.close()


def main() -> None:
    parser = argparse.ArgumentParser(description="Reload, and the final parity checks (palette shells, tree markers, caret completion, seen shells).")
    parser.add_argument("--binary", type=Path, default=ROOT.parents[1] / "target/release/trame-desktop")
    parser.add_argument("--reference", type=Path, required=True, help="Built Trame app/web checkout")
    parser.add_argument("--theme", choices=("light", "dark"), default="light")
    args = parser.parse_args()
    if (os.environ.get("TRAME_ISOLATED"), os.environ.get("TRAME_DEMO"), os.environ.get("TRACKER_PORT")) != ("1", "1", "0"):
        parser.error("use scripts/headless.sh --final")
    args.reference = args.reference.resolve()
    if not (args.reference / "dist/index.html").is_file():
        parser.error("--reference needs a Vite build")
    os.environ["TRAME_WEB_DIR"] = str(args.reference / "dist")
    home = Path(os.environ["XDG_STATE_HOME"]) / "home"
    home.mkdir()
    os.environ["HOME"] = str(home)
    root = Path(os.environ["TRAME_LOCAL_DIR"])
    root.mkdir(parents=True, exist_ok=True)
    # an older build kept the Copy / Reply switch as a workspace preference
    (root / "gpui-preferences.json").write_text(json.dumps({
        "trame:native-appearance": json.dumps({"theme": args.theme, "scale": 1}),
        "trame:termSelectionBubble": "1",
    }))
    capture.WINDOW_TITLE = "Trame"
    capture.WINDOW_SIZE, capture.DISPLAY_SIZE = SIZE, (1600, 1000)
    SHOTS.mkdir(parents=True, exist_ok=True)
    OUT.mkdir(parents=True, exist_ok=True)
    log = SHOTS / f"final-{args.theme}.log"
    with running(["kwin_x11", "--replace"], SHOTS / "final-kwin.log") as wm:
        wait_for_wm(wm)
        with running([args.binary.resolve()], log) as app:
            run(app, log, args)


if __name__ == "__main__":
    main()
