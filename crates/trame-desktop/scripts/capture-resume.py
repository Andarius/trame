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

OUT = ROOT / ".scratch" / "parity-resume"


def post(origin: str, path: str, body: dict[str, object]) -> object:
    token = json.load(urlopen(origin + "/api/term/token"))["token"]
    request = Request(origin + path, json.dumps(body).encode(), {"content-type": "application/json", "x-trame-term": token})
    return json.loads(urlopen(request).read() or "null")


def get(origin: str, path: str) -> object:
    token = json.load(urlopen(origin + "/api/term/token"))["token"]
    return json.load(urlopen(Request(origin + path, headers={"x-trame-term": token})))


def run(app: subprocess.Popen[bytes], log: Path, port_file: Path, args: argparse.Namespace) -> None:
    """Leave the demo (it refuses resumes), seed cards with real folders, then Resume all and Due > Open terminal."""
    bounds = settled_bounds(app)
    driver = GalleryDriver(log, bounds[:2], SHOTS, capture.snapshot)
    report: dict[str, object] = {}

    def shot(name: str) -> None:
        time.sleep(0.5)
        settled_image(app, bounds).save(OUT / f"resume-{args.theme}-{name}.png")

    def terms(origin: str) -> list[dict[str, object]]:
        return get(origin, "/api/term")  # type: ignore[return-value]

    try:
        origin, api = open_api(app, port_file)
        wait_for(app, "the seeded demo board", lambda: seeded_board(api))
        post(origin, "/api/demo/exit", {})
        repos = Path(os.environ["HOME"]) / "repos"
        cards = {}
        for n in (1, 2, 3):
            folder = repos / f"repo-{n}"
            folder.mkdir(parents=True)
            sid = str(uuid.uuid4())
            post(origin, "/api/sessions", {"id": sid, "title": f"resume card {n}", "status": "paused", "repo_path": str(folder), "no_event": True})
            cards[n] = sid
        # a due todo on the spec page of cards 1 and 2
        for n in (1, 2):
            spec = post(origin, f"/api/sessions/{cards[n]}/specs-page", {})["page_id"]  # type: ignore[index]
            post(origin, f"/api/pages/{spec}", {"content": [{"type": "todo", "text": f"Ship card {n} {{{{trame:due=2026-12-09}}}}", "id": str(uuid.uuid4())}]})
        time.sleep(3)
        wait_for(app, "the seeded cards", lambda: len([s for s in api("/api/board")["sessions"] if s["title"].startswith("resume card")]) == 3 or None)  # type: ignore[index]
        # Resume all N
        tour.reset(driver)
        driver.click("rail-sessions")
        time.sleep(0.8)
        driver.click("session-query")
        for char in "status:paused":
            driver.key({**tour.KEYSYMS, ":": "colon"}.get(char, char), *(["Shift_L"] if char == ":" else []))
        driver.key("Escape")
        time.sleep(0.5)
        before = {t["id"] for t in terms(origin)}
        driver.click("session-views")
        time.sleep(0.8)
        driver.click("session-save-view")
        time.sleep(0.3)
        for char in "Paused":
            driver.key(char.lower(), *(["Shift_L"] if char.isupper() else []))
        driver.key("Return")
        time.sleep(1.5)
        if "session-resume-all" not in driver.rects():
            driver.click("session-views")
            time.sleep(0.8)
        shot("views-resume-all")
        driver.click("session-resume-all")
        time.sleep(0.6)
        shot("resume-confirm")
        driver.click("confirm-accept")
        time.sleep(5)
        shot("resume-result")
        opened = [t.get("card") for t in terms(origin) if t["id"] not in before]
        report["resume_all_cards"] = sorted(str(c) for c in opened)
        report["resume_all_ok"] = sorted(str(c) for c in opened) == sorted(cards.values())
        # Due > Open terminal for one selected todo
        for t in terms(origin):
            token = json.load(urlopen(origin + "/api/term/token"))["token"]
            urlopen(Request(origin + f"/api/term/{t['id']}", method="DELETE", headers={"x-trame-term": token}))
        time.sleep(1)
        tour.reset(driver)
        driver.click("rail-due")
        time.sleep(1.5)
        due = [d for d in api("/api/due") if d.get("card_id") == cards[2]]  # type: ignore[union-attr]
        key = "due-item-" + due[0]["page_id"] + ":" + (due[0].get("block_id") or due[0]["text"])
        ctrl = driver.x.XKeysymToKeycode(driver.display, driver.x.XStringToKeysym(b"Control_L"))
        driver.test.XTestFakeKeyEvent(driver.display, ctrl, True, 0)
        try:
            driver.click(key)
        finally:
            driver.test.XTestFakeKeyEvent(driver.display, ctrl, False, 0)
            driver.x.XSync(driver.display, False)
        before = {t["id"] for t in terms(origin)}
        shot("due-selected")
        driver.click("due-open-terminal")
        time.sleep(5)
        shot("due-open-terminal")
        report["due_cards"] = [t.get("card") for t in terms(origin) if t["id"] not in before]
        report["due_ok"] = report["due_cards"] == [cards[2]]
        (OUT / f"resume-{args.theme}.json").write_text(json.dumps(report, indent=1))
        print("REPORT", json.dumps(report), flush=True)
        if not (report["resume_all_ok"] and report["due_ok"]):
            raise RuntimeError(f"resume checks failed: {report}")
    finally:
        driver.close()


def main() -> None:
    capture.WINDOW_TITLE = "Trame"
    capture.WINDOW_SIZE = SIZE
    capture.DISPLAY_SIZE = (1600, 1000)
    parser = argparse.ArgumentParser(description="Resume all and Due > Open terminal on seeded cards with real folders.")
    target = ROOT / os.environ.get("CARGO_TARGET_DIR", "target")
    parser.add_argument("--binary", type=Path, default=target / "release" / "trame-desktop")
    parser.add_argument("--theme", choices=["light", "dark"], default="light")
    args = parser.parse_args()
    if os.environ.get("TRAME_ISOLATED") != "1":
        parser.error("run through scripts/headless.sh --resume")
    port_file = Path(os.environ["TRAME_LOCAL_DIR"]) / "demo/port.json"
    os.environ.update(TRAME_DESKTOP_DISABLE_WEBVIEW="1")
    home = Path(os.environ["XDG_STATE_HOME"]) / "home"
    home.mkdir()
    os.environ["HOME"] = str(home)
    (Path(os.environ["TRAME_LOCAL_DIR"]) / "gpui-preferences.json").write_text(
        json.dumps({"trame:native-appearance": json.dumps({"theme": args.theme, "scale": 1})}))
    SHOTS.mkdir(parents=True, exist_ok=True)
    OUT.mkdir(parents=True, exist_ok=True)
    log = SHOTS / f"resume-{args.theme}.log"
    wm_log = SHOTS / f"resume-{args.theme}-kwin.log"
    try:
        with running(["kwin_x11", "--replace"], wm_log) as wm:
            wait_for_wm(wm)
            with running([args.binary.resolve()], log) as app:
                run(app, log, port_file, args)
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as exc:
        parser.exit(1, f"{exc}\nTrame log: {log}\nKWin log: {wm_log}\n")


if __name__ == "__main__":
    main()
