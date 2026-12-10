import argparse
import importlib
import json
import os
import re
import shlex
import subprocess
import time
import uuid
from pathlib import Path
from typing import cast
from urllib.request import ProxyHandler, Request, build_opener

from PIL import Image, ImageDraw

import capture
from capture import ROOT, SHOTS, running, wait_for_wm
from capture_workspace import SIZE, open_api, seeded_board, settled_bounds, wait_for

dock = importlib.import_module("capture-dock")
windows = importlib.import_module("capture-windows")
OUT = ROOT / ".scratch" / "parity-agents2" / "popout"
DISPLAY = (2400, 1000)

# An agent whose shell shows an image path and a Trame card link, each on two rows so a hover lands on one.
LINKS_AGENT = r"""#!/bin/sh
# DESCRIPTION: Stand in for an agent session whose shell printed an image path and a Trame link, then idle.
# USAGE: links SESSION_FILE LINKS_FILE
set -eu
mkdir -p "$HOME/.claude/sessions"
sed "s/__PID__/$$/" "$1" > "$HOME/.claude/sessions/$$.json"
clear
cat "$2"
while :; do sleep 60; done
"""


def seed_links(origin: str, board: dict, home: Path) -> str:
    """A shell running a fake agent that printed links; returns its terminal id."""
    pics = home / "pics"
    pics.mkdir(parents=True, exist_ok=True)
    image = Image.new("RGB", (480, 300), (46, 82, 120))
    draw = ImageDraw.Draw(image)
    draw.rectangle((40, 40, 440, 260), outline=(230, 160, 110), width=6)
    draw.ellipse((170, 90, 310, 230), fill=(240, 200, 90))
    image.save(pics / "shot.png")
    card = next(s for s in board["sessions"] if s["client_id"])
    lines = ["~/pics/shot.png  ~/pics/shot.png  ~/pics/shot.png"] * 2 + [""] + [f"trame://card/{card['id']}"] * 2
    (home / "links.txt").write_text("\n".join(lines) + "\n")
    # named like the agent it stands in for
    (home / "links-bin").mkdir()
    script = home / "links-bin" / "claude"
    script.write_text(LINKS_AGENT)
    script.chmod(0o700)
    sid = str(uuid.UUID(int=99))
    now = int(time.time() * 1000)
    state = {"pid": "__PID__", "sessionId": sid, "status": "idle", "name": "image-links", "nameSource": "user",
             "startedAt": now - 60_000, "updatedAt": now, "kind": "interactive", "entrypoint": "cli", "cwd": str(home)}
    files = home / "fixtures" / sid
    files.mkdir(parents=True)
    (files / "session.json").write_text(json.dumps(state).replace('"__PID__"', "__PID__"))
    opener = build_opener(ProxyHandler({}))
    with opener.open(Request(origin + "/api/term/token"), timeout=5) as response:
        token = json.load(response)["token"]
    request = Request(origin + "/api/term", data=json.dumps({
        "cwd": str(home), "title": "image-links", "project": card["client_id"],
        "command": f"{script} {shlex.quote(str(files / 'session.json'))} {shlex.quote(str(home / 'links.txt'))}",
    }).encode(), headers={"Content-Type": "application/json", "x-trame-term": token})
    with opener.open(request, timeout=10) as response:
        return cast(dict[str, str], json.load(response))["id"]


def save_pair(native: Image.Image, reference: Path, name: str) -> None:
    web = Image.open(reference).convert("RGB")
    native.save(OUT / f"{name}-native.png")
    pair = Image.new("RGB", (native.width + web.width + 12, max(native.height, web.height)), (128, 128, 128))
    pair.paste(native.convert("RGB"), (0, 0))
    pair.paste(web, (native.width + 12, 0))
    pair.save(OUT / f"{name}.png")
    print(OUT / f"{name}.png", flush=True)


def titled(pattern: str) -> str | None:
    """The name of a mapped top-level window matching `pattern`."""
    tree = subprocess.run(["xwininfo", "-root", "-tree"], capture_output=True, text=True, timeout=3).stdout
    return next((m for m in re.findall(r'^\s+0x[0-9a-f]+ "([^"]+)"', tree, re.M) if re.search(pattern, m)), None)


def run(app: subprocess.Popen[bytes], log: Path, args: argparse.Namespace) -> None:
    title = capture.WINDOW_TITLE
    bounds = settled_bounds(app)
    origin, api = open_api(app, Path(os.environ["TRAME_LOCAL_DIR"]) / "demo/port.json")
    board = wait_for(app, "demo seed", lambda: seeded_board(api))
    home = Path(os.environ["HOME"])
    terms = dock.seed_agents(origin, board, home)
    links = seed_links(origin, board, home)
    driver = windows.Windows(log, bounds[:2])
    driver.app = app
    theme = args.theme
    shots: dict[str, Image.Image] = {}
    main_box = bounds
    try:
        main_box = driver.place(title, 0, 50)
        driver.origin = main_box[:2]
        driver.click("agents-toggle")
        wait_for(app, "the agents' rows", lambda: all(f"term-agent-{t}" in driver.rects() for t in [*terms, links]) or None)
        # every agent shown once, as the web reopens them all; each click regroups the list
        for term in [*terms, links]:
            time.sleep(0.8)
            driver.click(f"term-agent-{term}")
        x, y, w, h = wait_for(app, "its shell", lambda: driver.rects().get(f"term-shell-{links}"))
        time.sleep(2.5)

        # an image path: its thumbnail beside the mouse
        driver.move(x + 40, y + 20)
        time.sleep(1.5)
        shots["preview-image"] = windows.grab(app, main_box)
        # a Trame card link: its summary card
        driver.move(x + 300, y + 30)
        time.sleep(0.3)
        driver.move(x + 40, y + 70)
        time.sleep(1.5)
        shots["preview-card"] = windows.grab(app, main_box)
        # a click on the image path: full size, until Escape
        driver.move(x + 40, y + 20)
        time.sleep(0.6)
        driver.button(1, True)
        driver.button(1, False)
        time.sleep(1.5)
        shots["preview-full"] = windows.grab(app, main_box)
        driver.key("Escape")
        time.sleep(0.6)
        # Ctrl+Shift+P in the shell: the palette on the terminals
        driver.key("p", "Control_L", "Shift_L")
        time.sleep(1.0)
        shots["find-terminal"] = windows.grab(app, main_box)
        driver.key("Escape")
        time.sleep(0.6)

        # the focused shell in a window of its own, titled folder : process
        driver.move(*driver.center("term-popout"))
        time.sleep(0.6)
        shots["popout-button"] = windows.grab(app, main_box)
        driver.click("term-popout")
        name = wait_for(app, "the shell's own window", lambda: titled(r" : |^Terminal$"))
        box = driver.place(name, main_box[2] + 20, 50)
        time.sleep(2.0)
        shots["popout-window"] = windows.grab(app, box)
        shots["popout-main"] = windows.grab(app, main_box)
        print(f"popout_title={name!r}", flush=True)
        driver.click_in(name, "term-popout-back")
        wait_for(app, "the shell's window to close", lambda: True if driver.window(name) is None else None)
        time.sleep(1.5)
        shots["popout-closed"] = windows.grab(app, main_box)
        for key, image in shots.items():
            image.save(OUT / f"{key}-{theme}-native.png")

        ref = OUT / f"ref-{theme}"
        ref.mkdir(exist_ok=True)
        subprocess.run(["node", "scripts/capture-popout-reference.mjs", str(args.reference), origin, links, str(ref), theme],
                       check=True, timeout=180)
        for key in shots:
            save_pair(shots[key], ref / f"{key}.png", f"{key}-{theme}")
    except Exception:
        windows.grab(app, (0, 0, DISPLAY[0], DISPLAY[1])).save(OUT / f"failed-{theme}.png")
        raise
    finally:
        driver.close()


def main() -> None:
    parser = argparse.ArgumentParser(description="Capture a shell's hover previews (image path, Trame link) and a shell "
                                                 "in a window of its own beside the web reference.")
    parser.add_argument("--binary", type=Path, default=ROOT.parents[1] / "target/release/trame-desktop")
    parser.add_argument("--reference", type=Path, required=True, help="Built Trame app/web checkout")
    parser.add_argument("--theme", choices=("light", "dark"), default="light")
    args = parser.parse_args()
    if (os.environ.get("TRAME_ISOLATED"), os.environ.get("TRAME_DEMO"), os.environ.get("TRACKER_PORT")) != ("1", "1", "0"):
        parser.error("use scripts/headless.sh --popout")
    args.reference = args.reference.resolve()
    if not (args.reference / "dist/index.html").is_file():
        parser.error("--reference needs a Vite build")
    os.environ["TRAME_WEB_DIR"] = str(args.reference / "dist")
    # the seed's running sub-agent spins forever, and grab waits for still pixels
    os.environ["TRAME_DESKTOP_FREEZE_SPINNERS"] = "1"
    home = Path(os.environ["XDG_STATE_HOME"]) / "home"
    home.mkdir()
    os.environ["HOME"] = str(home)
    root = Path(os.environ["TRAME_LOCAL_DIR"])
    root.mkdir(parents=True, exist_ok=True)
    (root / "gpui-preferences.json").write_text(json.dumps({"trame:native-appearance": json.dumps({"theme": args.theme, "scale": 1})}))
    capture.WINDOW_TITLE = "Trame"
    capture.WINDOW_SIZE, capture.DISPLAY_SIZE = SIZE, DISPLAY
    SHOTS.mkdir(parents=True, exist_ok=True)
    OUT.mkdir(parents=True, exist_ok=True)
    log = SHOTS / f"popout-{args.theme}.log"
    with running(["kwin_x11", "--replace"], SHOTS / "popout-kwin.log") as wm:
        wait_for_wm(wm)
        with running([args.binary.resolve()], log) as app:
            run(app, log, args)


if __name__ == "__main__":
    main()
