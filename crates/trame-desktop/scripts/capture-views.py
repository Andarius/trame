import argparse
import importlib.util
import json
import os
import subprocess
import time
import uuid
from pathlib import Path
from urllib.request import Request, urlopen

import capture
from capture import ROOT, SHOTS, running, wait_for_wm
from capture_m1b import GalleryDriver
from capture_workspace import SIZE, open_api, seeded_board, settled_bounds, settled_image, wait_for

spec = importlib.util.spec_from_file_location("capture_tour", ROOT / "scripts/capture-tour.py")
assert spec and spec.loader
tour = importlib.util.module_from_spec(spec)
spec.loader.exec_module(tour)

OUT = ROOT / ".scratch" / "parity-views"


def post(origin: str, path: str, body: dict[str, object]) -> object:
    token = json.load(urlopen(origin + "/api/term/token"))["token"]
    request = Request(origin + path, json.dumps(body).encode(), {"content-type": "application/json", "x-trame-term": token})
    return json.loads(urlopen(request).read() or "null")


def get(origin: str, path: str) -> object:
    token = json.load(urlopen(origin + "/api/term/token"))["token"]
    return json.load(urlopen(Request(origin + path, headers={"x-trame-term": token})))


def run(app: subprocess.Popen[bytes], log: Path, port_file: Path, args: argparse.Namespace) -> None:
    bounds = settled_bounds(app)
    driver = GalleryDriver(log, bounds[:2], SHOTS, capture.snapshot)
    report: dict[str, object] = {}

    def shot(name: str) -> None:
        time.sleep(0.5)
        settled_image(app, bounds).save(OUT / f"views-{args.theme}-{name}.png")

    def shift_click(name: str) -> None:
        shift = driver.x.XKeysymToKeycode(driver.display, driver.x.XStringToKeysym(b"Shift_L"))
        driver.test.XTestFakeKeyEvent(driver.display, shift, True, 0)
        try:
            driver.click(name)
        finally:
            driver.test.XTestFakeKeyEvent(driver.display, shift, False, 0)
            driver.x.XSync(driver.display, False)

    try:
        origin, api = open_api(app, port_file)
        board = wait_for(app, "the seeded demo board", lambda: seeded_board(api))
        time.sleep(3)
        # multi-select and bulk delete
        ids = []
        for n in (1, 2, 3):
            sid = str(uuid.uuid4())
            ids.append(sid)
            post(origin, "/api/sessions", {"id": sid, "title": f"zz delete {n}", "status": "active"})
        time.sleep(1.5)
        tour.reset(driver)
        driver.click("rail-sessions")
        time.sleep(0.8)
        driver.click(f"session-select-{ids[0]}")
        shift_click(f"session-select-{ids[2]}")
        driver.move(SIZE[0] - 3, SIZE[1] - 3)
        shot("select")
        driver.click("selection-delete")
        shot("delete-confirm")
        driver.click("confirm-accept")
        time.sleep(1.5)
        remaining = {s["id"] for s in api("/api/board")["sessions"]}  # type: ignore[index]
        report["bulk_delete_gone"] = not (set(ids) & remaining)
        shot("deleted")
        # Resume all N
        before = {t["id"] for t in get(origin, "/api/term")}  # type: ignore[union-attr]
        driver.click("rail-due")
        time.sleep(0.5)
        # saved views load as the board mounts, as upstream's store does: remount it
        driver.click("rail-insights")
        time.sleep(0.8)
        driver.click("rail-sessions")
        time.sleep(0.8)
        driver.click("session-query")
        for char in "status:paused":
            driver.key({**tour.KEYSYMS, ":": "colon"}.get(char, char), *(["Shift_L"] if char == ":" else []))
        driver.key("Escape")
        time.sleep(0.5)
        # saved through the menu: the app reads saved views once per run, as v0.38 does
        driver.click("session-views")
        time.sleep(0.8)
        driver.click("session-save-view")
        time.sleep(0.3)
        for char in "Paused":
            driver.key(char.lower(), *(["Shift_L"] if char.isupper() else []))
        driver.key("Return")
        time.sleep(1.5)
        report["settings"] = get(origin, "/api/settings")
        if "session-resume-all" not in driver.rects():
            driver.click("session-views")
            time.sleep(0.8)
        shot("views-resume-all")
        driver.click("session-resume-all")
        shot("resume-confirm")
        driver.click("confirm-accept")
        time.sleep(4)
        shot("resume-result")
        after = get(origin, "/api/term")
        report["resume_terminals_opened"] = [t.get("card") for t in after if t["id"] not in before]  # type: ignore[union-attr]
        driver.key("Escape")
        driver.click("confirm-accept") if "confirm-accept" in driver.rects() else None
        # Due: Open terminal and the todo ring
        due = api("/api/due")
        report["due_items"] = len(due)  # type: ignore[arg-type]
        tour.reset(driver)
        time.sleep(0.5)
        if "due-list" not in driver.rects():  # the due column toggles
            driver.click("rail-due")
        driver.center("due-list")
        carded = next((d for d in due if d.get("card_id") and "due-item-" + d["page_id"] + ":" + (d.get("block_id") or d["text"]) in driver.rects()), None)  # type: ignore[union-attr]
        if carded:
            key = "due-item-" + carded["page_id"] + ":" + (carded.get("block_id") or carded["text"])
            ctrl = driver.x.XKeysymToKeycode(driver.display, driver.x.XStringToKeysym(b"Control_L"))
            driver.test.XTestFakeKeyEvent(driver.display, ctrl, True, 0)
            try:
                driver.click(key)
            finally:
                driver.test.XTestFakeKeyEvent(driver.display, ctrl, False, 0)
                driver.x.XSync(driver.display, False)
            before = {t["id"] for t in get(origin, "/api/term")}  # type: ignore[union-attr]
            shot("due-selected")
            driver.click("due-open-terminal")
            time.sleep(4)
            shot("due-open-terminal")
            report["due_terminals_opened"] = [t.get("card") for t in get(origin, "/api/term") if t["id"] not in before]  # type: ignore[union-attr]
            tour.reset(driver)
            time.sleep(0.5)
            if "due-list" not in driver.rects():
                driver.click("rail-due")
            driver.click(key)
            time.sleep(0.4)
            shot("todo-ring")
        report["carded_todo"] = bool(carded)
        (OUT / f"views-{args.theme}.json").write_text(json.dumps(report, indent=1))
        print(json.dumps(report), flush=True)
        _, top, right, _ = bounds
        capture.xclick(right - 12, top - 12)
        app.wait(timeout=12)
    finally:
        driver.close()


def main() -> None:
    capture.WINDOW_TITLE = "Trame"
    capture.WINDOW_SIZE = SIZE
    capture.DISPLAY_SIZE = (1600, 1000)
    parser = argparse.ArgumentParser(description="Exercise board multi-select, Resume all and the Due list natively.")
    target = ROOT / os.environ.get("CARGO_TARGET_DIR", "target")
    parser.add_argument("--binary", type=Path, default=target / "release" / "trame-desktop")
    parser.add_argument("--theme", choices=["light", "dark"], default="light")
    args = parser.parse_args()
    if os.environ.get("TRAME_ISOLATED") != "1":
        parser.error("run through scripts/headless.sh --views")
    port_file = Path(os.environ["TRAME_LOCAL_DIR"]) / "demo/port.json"
    os.environ.update(TRAME_DESKTOP_DISABLE_WEBVIEW="1")
    home = Path(os.environ["XDG_STATE_HOME"]) / "home"
    home.mkdir()
    os.environ["HOME"] = str(home)
    (Path(os.environ["TRAME_LOCAL_DIR"]) / "gpui-preferences.json").write_text(
        json.dumps({"trame:native-appearance": json.dumps({"theme": args.theme, "scale": 1})}))
    SHOTS.mkdir(parents=True, exist_ok=True)
    OUT.mkdir(parents=True, exist_ok=True)
    log = SHOTS / f"views-{args.theme}.log"
    wm_log = SHOTS / f"views-{args.theme}-kwin.log"
    try:
        with running(["kwin_x11", "--replace"], wm_log) as wm:
            wait_for_wm(wm)
            with running([args.binary.resolve()], log) as app:
                run(app, log, port_file, args)
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as exc:
        parser.exit(1, f"{exc}\nTrame log: {log}\nKWin log: {wm_log}\n")


if __name__ == "__main__":
    main()
