import argparse
import json
import os
import shlex
import subprocess
import time
import uuid
from pathlib import Path
from typing import cast
from urllib.request import ProxyHandler, Request, build_opener

from PIL import Image

import capture
from capture import ROOT, SHOTS, running, wait_for_wm
from capture_m1b import GalleryDriver
from capture_workspace import SIZE, Board, open_api, seeded_board, settled_bounds, settled_image, wait_for

OUT = ROOT / ".scratch" / "parity-term"
NOW = int(time.time() * 1000)
HOUR = 3600_000
# name, status, waiting for, follow-ups (None: no list), model, context tokens, updated ago, with a codex worker
AGENTS = [
    ("invoice-export", "idle", None, ["Add a test for the CSV export", "Update the changelog", "Ask about the API limits"],
     "claude-opus-5-5", 128_000, 0.2, False),
    ("landing-copy", "busy", None, None, "claude-sonnet-5-5", 64_000, 0.1, True),
    ("cluster-upgrade", "waiting", "permission: Bash(kubectl drain node-3)", None, "claude-opus-5-5", 90_000, 0.3, False),
    ("release-notes", "idle", None, ["Tag the release", "Post the notes"], "claude-opus-5-5", 40_000, 20, False),
    ("docs-pass", "idle", None, [], "claude-haiku-5", 22_000, 1, False),
    # idle for over a day, in one project: folded into its "older" row
    ("old-migration", "idle", None, None, "claude-opus-5-5", 30_000, 50, False),
    ("old-spike", "idle", None, None, "claude-sonnet-5-5", 20_000, 80, False),
    ("old-triage", "idle", None, None, "claude-haiku-5", 10_000, 150, False),
]

FAKE_CLAUDE = r"""#!/bin/sh
# DESCRIPTION: Stand in for an agent session: a Claude Code status file and transcript, then idle.
# USAGE: claude SESSION_FILE TRANSCRIPT_FILE
set -eu
mkdir -p "$HOME/.claude/sessions"
sed "s/__PID__/$$/" "$1" > "$HOME/.claude/sessions/$$.json"
mkdir -p "$(dirname "$3")"
cp "$2" "$3"
printf '\033[1;38;5;173m✻ Claude Code\033[0m  fake session for the parity capture\n'
[ -n "${WORKER:-}" ] && "$(dirname "$0")/codex" exec -m gpt-5.1-codex --sandbox workspace-write "Refactor the CSV parser" &
while :; do sleep 60; done
"""
FAKE_CODEX = "#!/bin/sh\n# DESCRIPTION: Stand in for a headless codex worker.\n# USAGE: codex exec ARGS...\nwhile :; do sleep 60; done\n"


def seed_agents(origin: str, board: Board, home: Path) -> list[str]:
    """Shells running fake agents, as Trame lists them; returns their terminal ids, in order."""
    opener = build_opener(ProxyHandler({}))

    def call(path: str, payload: dict[str, object] | None = None, token: str | None = None) -> object:
        request = Request(origin + path)
        if token:
            request.add_header("x-trame-term", token)
        if payload is not None:
            request.data = json.dumps(payload).encode()
            request.add_header("Content-Type", "application/json")
        with opener.open(request, timeout=10) as response:
            return json.load(response)

    token = cast(dict[str, str], call("/api/term/token"))["token"]
    bin_dir = home / "bin"
    bin_dir.mkdir(parents=True)
    for name, body in (("claude", FAKE_CLAUDE), ("codex", FAKE_CODEX)):
        (bin_dir / name).write_text(body)
        (bin_dir / name).chmod(0o700)
    projects = {p["name"]: p["id"] for p in board["projects"]}
    cards = [s for s in board["sessions"] if s["client_id"]]
    first = cards[0]
    other = next(p for p in board["projects"] if p["id"] != first["client_id"])
    terms = []
    for i, (name, status, waiting, follow_ups, model, context, ago, worker) in enumerate(AGENTS):
        sid = str(uuid.UUID(int=i + 1))
        folder = home / "src" / ("acme-api" if i % 2 == 0 else "acme-web")
        folder.mkdir(parents=True, exist_ok=True)
        updated = NOW - int(ago * HOUR)
        state = {"pid": "__PID__", "sessionId": sid, "status": status, "name": name, "nameSource": "user",
                 "startedAt": updated - HOUR, "updatedAt": updated, "kind": "interactive", "entrypoint": "cli",
                 "cwd": str(folder)}
        if waiting:
            state["waitingFor"] = waiting
        text = "Done." + ("" if follow_ups is None else "\n\nFollow-ups:\n" + ("\n".join(f"- {f}" for f in follow_ups) or "none"))
        reply = {"type": "assistant", "message": {"model": model, "usage": {"input_tokens": 2000, "cache_read_input_tokens": context - 2000},
                                                  "content": [{"type": "text", "text": text}]}}
        prompt = {"type": "user", "message": {"role": "user", "content": f"Work on {name}"}}
        files = home / "fixtures" / sid
        files.mkdir(parents=True)
        (files / "session.json").write_text(json.dumps(state).replace('"__PID__"', "__PID__"))
        (files / "transcript.jsonl").write_text(json.dumps(prompt) + "\n" + json.dumps(reply) + "\n")
        transcript = home / ".claude" / "projects" / "parity" / f"{sid}.jsonl"
        env = "WORKER=1 " if worker else ""
        command = f"{env}{bin_dir / 'claude'} {shlex.quote(str(files / 'session.json'))} {shlex.quote(str(files / 'transcript.jsonl'))} {shlex.quote(str(transcript))}"
        owner: dict[str, object] = {"card": first["id"]} if i == 0 else {"project": first["client_id"] if i < 2 else other["id"]}
        info = cast(dict[str, str], call("/api/term", {"cwd": str(folder), "command": command, "title": name, **owner}, token))
        if ago < 24:
            terms.append(info["id"])
    wait_for_sessions(call, token, len(AGENTS))
    print(f"seeded_agents={len(terms)} projects={sorted(projects)}", flush=True)
    return terms


def wait_for_sessions(call, token: str, count: int) -> None:
    deadline = time.monotonic() + 30
    while time.monotonic() < deadline:
        sessions = cast(list[dict[str, object]], call("/api/term/sessions", None, token))
        if len(sessions) >= count and any(s.get("workers") for s in sessions):
            return
        time.sleep(0.25)
    raise RuntimeError(f"Expected {count} fake agent sessions, got {sessions}")


def save_pair(native: Image.Image, reference: Path, name: str) -> None:
    web = Image.open(reference).convert("RGB")
    native.save(OUT / f"{name}-native.png")
    pair = Image.new("RGB", (native.width + web.width + 12, max(native.height, web.height)), (128, 128, 128))
    pair.paste(native.convert("RGB"), (0, 0))
    pair.paste(web, (native.width + 12, 0))
    pair.save(OUT / f"{name}.png")
    print(OUT / f"{name}.png", flush=True)


def term_call(origin: str, path: str, method: str = "GET") -> object:
    opener = build_opener(ProxyHandler({}))
    with opener.open(Request(origin + "/api/term/token"), timeout=5) as response:
        token = json.load(response)["token"]
    request = Request(origin + path, method=method)
    request.add_header("x-trame-term", token)
    with opener.open(request, timeout=5) as response:
        return json.load(response) if response.status != 204 else None


def list_terms(origin: str) -> list[dict[str, object]]:
    return [t for t in cast(list[dict[str, object]], term_call(origin, "/api/term")) if not t.get("exited")]


def run(app, log: Path, args: argparse.Namespace) -> None:
    bounds = settled_bounds(app)
    origin, api = open_api(app, Path(os.environ["TRAME_LOCAL_DIR"]) / "demo/port.json")
    board = wait_for(app, "demo seed", lambda: seeded_board(api))
    terms = seed_agents(origin, board, Path(os.environ["HOME"]))
    driver = GalleryDriver(log, bounds[:2], SHOTS, capture.snapshot)
    theme = args.theme
    try:
        driver.click("agents-toggle")
        wait_for(app, "the fake agents' rows", lambda: all(f"term-agent-{t}" in driver.rects() for t in terms) or None)
        time.sleep(4)  # the folded agents have no row to wait for
        for term in terms:
            time.sleep(0.8)
            driver.click(f"term-agent-{term}")
        time.sleep(0.8)
        driver.click(f"term-agent-{terms[0]}")
        time.sleep(2.5)
        shots: dict[str, Image.Image] = {"agents": settled_image(app, bounds)}
        # A focused terminal must surrender text input to the agent picker.
        driver.key("k", "Control_L", "Shift_L", settle=0.3)
        driver.center("agents-query")
        for letter in "drain":
            driver.key(letter)
        driver.wait(
            lambda: {key for key in driver.rects() if key.startswith("agent-result-")} == {f"agent-result-{terms[2]}"},
            "search by pending permission from a focused terminal",
        )
        driver.key("Escape")
        driver.click("agents-inbox")
        driver.center(f"agent-result-{terms[2]}")
        driver.click("agents-all")
        driver.click("term-tool-followups")
        time.sleep(0.6)
        shots["followups"] = settled_image(app, bounds)
        driver.click(f"term-agent-{terms[0]}", number=3)
        time.sleep(0.6)
        shots["menu"] = settled_image(app, bounds)
        driver.key("Escape")
        worker = next(name for name in driver.rects() if name.startswith("term-child-worker:"))
        driver.move(*driver.center(worker))
        time.sleep(0.8)
        shots["hover"] = settled_image(app, bounds)
        driver.move(700, 450)
        time.sleep(0.4)
        # Reload with the older agents still folded.
        driver.key("r", "Control_L")
        time.sleep(8)
        driver.move(700, 450)
        # the left-over menu is gone: idle agents past the fold cut-off collapse into an "older" row instead
        shots["leftover"] = settled_image(app, bounds)
        older = next(name for name in driver.rects() if name.startswith("term-older:"))
        driver.move(*driver.center(older))
        time.sleep(0.5)
        shots["older-hover"] = settled_image(app, bounds)
        driver.click(older)
        driver.move(700, 450)
        time.sleep(0.8)
        shots["older-open"] = settled_image(app, bounds)
        driver.click(older)
        # the sliders menu: its sections, radio dots and the list's preview, hovering a grouping
        time.sleep(0.4)
        driver.click("agents-grouping")
        time.sleep(1.5)  # popovers stay hidden until placed
        shots["groupmenu"] = settled_image(app, bounds)
        driver.key("Escape")
        time.sleep(0.4)
        # a split: the pane strips with their pop-out buttons, the divider tinted under the mouse
        before = {t["id"] for t in list_terms(origin)}
        driver.click(f"term-agent-{terms[0]}")
        time.sleep(0.6)
        driver.click("term-split-right")
        split = wait_for(app, "the split shell", lambda: next((t["id"] for t in list_terms(origin) if t["id"] not in before), None))
        wait_for(app, "the split pane", lambda: driver.rects().get(f"term-shell-{split}"))
        divider = wait_for(app, "the divider", lambda: next((n for n in driver.rects() if n.startswith("term-divider-")), None))
        time.sleep(1.5)
        driver.move(*driver.center(divider))
        time.sleep(0.6)
        shots["split"] = settled_image(app, bounds)
        driver.move(700, 450)
        term_call(origin, f"/api/term/{split}", "DELETE")
        time.sleep(0.6)
        ref = OUT / f"ref-{theme}"
        ref.mkdir(exist_ok=True)
        subprocess.run(["node", "scripts/capture-dock-reference.mjs", str(args.reference), origin, terms[0], str(ref), theme],
                       check=True, timeout=120)
        for name, image in shots.items():
            save_pair(image, ref / f"{name}.png", f"{name}-{theme}")
    except Exception:
        settled_image(app, bounds).save(OUT / f"failed-{theme}.png")
        raise
    finally:
        driver.close()


def main() -> None:
    parser = argparse.ArgumentParser(description="Capture the Agents view (sidebar, dock tabs, tool stripe) beside the web reference.")
    parser.add_argument("--binary", type=Path, default=ROOT.parents[1] / "target/release/trame-desktop")
    parser.add_argument("--reference", type=Path, required=True, help="Built Trame app/web checkout")
    parser.add_argument("--theme", choices=("light", "dark"), default="light")
    args = parser.parse_args()
    if (os.environ.get("TRAME_ISOLATED"), os.environ.get("TRAME_DEMO"), os.environ.get("TRACKER_PORT")) != ("1", "1", "0"):
        parser.error("use scripts/headless.sh --dock")
    args.reference = args.reference.resolve()
    if not (args.reference / "dist/index.html").is_file():
        parser.error("--reference needs a Vite build")
    os.environ["TRAME_WEB_DIR"] = str(args.reference / "dist")
    # the fake agents' Claude config dir and folders live in a private home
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
    log = SHOTS / f"dock-{args.theme}.log"
    with running(["kwin_x11", "--replace"], SHOTS / "dock-kwin.log") as wm:
        wait_for_wm(wm)
        with running([args.binary.resolve()], log) as app:
            run(app, log, args)


if __name__ == "__main__":
    main()
