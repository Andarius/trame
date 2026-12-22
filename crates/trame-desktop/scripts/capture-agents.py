import argparse
import json
import os
import re
import subprocess
import time
import uuid
from datetime import UTC, datetime, timedelta
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import cast
from urllib.request import ProxyHandler, Request, build_opener

import capture
from capture import ROOT, running, wait_for_wm
from capture_m1b import GalleryDriver
from capture_workspace import SIZE, open_api, seeded_board, settled_bounds, settled_image, wait_for

OUT = ROOT / ".scratch" / "parity-agentview"


def fake_claude() -> Path:
    """The backend's own stand-in CLI."""
    return ROOT.parent / "trame-local/tests/fixtures/fake-claude.py"


def transcript(cwd: Path, session: str, started: datetime) -> list[dict[str, object]]:
    """A Claude Code session: a fix with reads, a search, an edit, a failing then passing test, and a follow-up."""
    lines: list[dict[str, object]] = []
    parent: str | None = None
    clock = started

    def add(kind: str, content: object, seconds: int = 4) -> None:
        nonlocal parent, clock
        clock += timedelta(seconds=seconds)
        uid = str(uuid.uuid4())
        lines.append({
            "type": kind, "uuid": uid, "parentUuid": parent, "sessionId": session, "cwd": str(cwd),
            "gitBranch": "fix/rounding", "timestamp": clock.isoformat().replace("+00:00", "Z"),
            "message": {"role": kind, "content": content},
        })
        parent = uid

    def call(tool: str, name: str, payload: dict[str, object], output: str, error: bool = False) -> None:
        add("assistant", [{"type": "tool_use", "id": tool, "name": name, "input": payload}])
        add("user", [{"type": "tool_result", "tool_use_id": tool, "content": output, "is_error": error}], 2)

    add("user", "The invoice totals round cents the wrong way. Fix it and add a test.")
    add("assistant", [{"type": "thinking", "thinking": "Totals are computed in src/total.ts; check the rounding helper first."}])
    add("assistant", [{"type": "text", "text": "I'll look at how totals are computed."}])
    call("t1", "Read", {"file_path": f"{cwd}/src/total.ts"}, "export const total = (lines) => Math.floor(sum(lines) * 100) / 100;")
    call("t2", "Grep", {"pattern": "Math.floor", "path": str(cwd)}, "src/total.ts:1\nsrc/tax.ts:4")
    call("t3", "Read", {"file_path": f"{cwd}/src/tax.ts"}, "export const tax = (n) => Math.floor(n * 0.2 * 100) / 100;")
    call("t4", "Edit", {
        "file_path": f"{cwd}/src/total.ts",
        "old_string": "Math.floor(sum(lines) * 100) / 100",
        "new_string": "Math.round(sum(lines) * 100) / 100",
    }, "The file src/total.ts has been updated.")
    call("t5", "Bash", {"command": "npm test -- total", "description": "Run the totals tests"},
         "FAIL src/total.test.ts\n  expected 10.01, received 10", True)
    call("t6", "Write", {"file_path": f"{cwd}/src/total.test.ts", "content": "test('rounds half up', () => {\n  expect(total([10.005])).toBe(10.01);\n});\n"},
         "File created successfully.")
    call("t7", "Bash", {"command": "npm test -- total"}, "PASS src/total.test.ts\nTests: 3 passed, 3 total")
    add("assistant", [{"type": "text", "text": "Fixed: `total()` now uses **Math.round**, so 10.005 rounds to 10.01.\nAdded `src/total.test.ts`; all 3 totals tests pass."}], 6)
    add("user", "Also mention it in the changelog.", 40)
    call("t8", "Edit", {"file_path": f"{cwd}/CHANGELOG.md", "old_string": "## Unreleased\n", "new_string": "## Unreleased\n- Invoice totals round half up.\n"},
         "The file CHANGELOG.md has been updated.")
    add("assistant", [{"type": "text", "text": "Added a line under Unreleased in CHANGELOG.md."}], 5)
    return lines


class Reference:
    def __init__(self, web: Path | None, origin: str, theme: str, suffix: str):
        self.web, self.origin, self.theme, self.suffix = web, origin, theme, suffix

    def __call__(self, name: str, spec: dict[str, object]) -> None:
        if self.web is None:
            return
        out = OUT / f"{name}{self.suffix}-ref.png"
        subprocess.run(["node", ROOT / "scripts/capture-agents-reference.mjs", self.web, self.origin, out, self.theme,
                        json.dumps(spec)], check=True, timeout=90)


def run(app: subprocess.Popen[bytes], log: Path, port_file: Path, home: Path, reference: Path | None, theme: str) -> None:
    origin, api = open_api(app, port_file)
    wait_for(app, "seeded demo", lambda: seeded_board(api))
    bounds = settled_bounds(app)
    driver = GalleryDriver(log, bounds[:2], OUT, capture.snapshot)
    suffix = "" if theme == "light" else "-dark"
    ref = Reference(reference, origin, theme, suffix)
    token = cast(dict[str, str], api("/api/term/token"))["token"]
    opener = build_opener(ProxyHandler({}))

    def call(path: str, payload: dict[str, object]) -> object:
        request = Request(origin + path, data=json.dumps(payload).encode(), method="POST")
        request.add_header("Content-Type", "application/json")
        request.add_header("x-trame-term", token)
        with opener.open(request, timeout=10) as response:
            return json.load(response)

    def save(name: str, marker: str) -> None:
        driver.center(marker)
        driver.move(1430, 890)
        image = settled_image(app, bounds)
        if image.size != SIZE:
            raise RuntimeError(f"Wrong capture dimensions: {image.size}")
        image.save(OUT / f"{name}{suffix}.png")
        print(f"{name}{suffix}.png", flush=True)

    def type_text(text: str) -> None:
        for letter in text:
            driver.key("space" if letter == " " else letter)

    def take_over() -> None:
        if reference is None:
            return
        driver.wait(lambda: "agent-take-over" in driver.rects(), "the web reference took the run")
        driver.click("agent-take-over")
        driver.wait(lambda: "agent-take-over" not in driver.rects(), "the native view writes again")

    try:
        repo = home / "acme-api"
        session = str(uuid.uuid4())
        # "<claude projects> + <codex sessions>"
        scan_dir = Path(cast(dict[str, str], api("/api/import/claude?days=7"))["dir"].split(" + ")[0])
        slug = scan_dir / re.sub(r"[^A-Za-z0-9]", "-", str(repo))
        slug.mkdir(parents=True, exist_ok=True)
        started = datetime.now(UTC) - timedelta(hours=2)
        (slug / f"{session}.jsonl").write_text("".join(json.dumps(line) + "\n" for line in transcript(repo, session, started)))
        storage = {"trame:agentDest:claude": "agent"}

        driver.click("rail-settings")
        driver.click("settings-nav-agents")
        driver.click("agent-dest-claude-agent")
        save("settings", "settings-agentview")
        ref("settings", {"query": "view=settings&section=agentview", "ready": "Claude accounts", "storage": storage})

        driver.click("agents-toggle")
        driver.click(f"recent-{session}")
        save("recent-summary", "recent-replay")
        title = "The invoice totals round cents"
        ref("recent-summary", {"query": "view=terminals", "click": [title], "ready": "WHERE YOU LEFT OFF",
                               "storage": {**storage, "trame:recentView": "summary"}})
        driver.click("recent-view-history")
        save("recent-history", "history-rail")
        ref("recent-history", {"query": "view=terminals", "click": [title], "ready": "PROMPTS",
                               "storage": {**storage, "trame:recentView": "history"}})

        driver.click("recent-agent-view")
        driver.wait(lambda: "agent-view" in driver.rects(), "the agent view")
        runs = lambda: re.findall(r'"agent-run-([0-9a-f]{32})"', json.dumps(driver.rects()))
        driver.wait(lambda: bool(runs()), "the run in the sidebar")
        run_id = runs()[0]
        save("agent-resumed", "agent-composer")
        ref("agent-resumed", {"query": f"view=terminals&term=agent:{run_id}", "ready": "PROMPTS", "storage": storage})
        take_over()

        driver.click("agent-composer")
        type_text("write")
        driver.key("Return")
        driver.wait(lambda: "agent-allow" in driver.rects(), "the permission card")
        driver.click("agents-inbox")
        entry = f"agent-result-run:{run_id}"
        driver.center(entry)
        driver.click("agent-review")
        save("agent-permission", "agent-allow")
        ref("agent-permission", {"query": f"view=terminals&term=agent:{run_id}", "ready": "wants to use", "storage": storage})
        take_over()
        driver.click("agent-allow")
        driver.wait(lambda: "agent-allow" not in driver.rects(), "the permission answered")
        driver.wait(lambda: entry not in driver.rects(), "the resolved permission leaves Inbox")
        driver.click("agents-all")

        driver.click("agent-composer")
        type_text("ask")
        driver.key("Return")
        driver.wait(lambda: "agent-answer" in driver.rects(), "the question card")
        driver.click("agent-option-0-0")
        save("agent-question", "agent-answer")
        ref("agent-question", {"query": f"view=terminals&term=agent:{run_id}", "click": ["=pg"], "ready": "Which db?",
                               "storage": storage})
        take_over()
        driver.click("agent-option-0-0")
        driver.click("agent-answer")
        driver.wait(lambda: "agent-answer" not in driver.rects(), "the question answered")

        driver.click("agent-composer")
        type_text("plan")
        driver.key("Return")
        driver.wait(lambda: "agent-plan-accept" in driver.rects(), "the plan card")
        save("agent-plan", "agent-plan-accept")
        ref("agent-plan", {"query": f"view=terminals&term=agent:{run_id}", "ready": "PLAN TO APPROVE", "storage": storage})
        take_over()
        driver.click("agent-plan-accept")
        driver.wait(lambda: "agent-plan-accept" not in driver.rects(), "the plan accepted")

        driver.click("agent-mode")
        save("agent-mode-menu", "agent-mode-menu")
        driver.key("Escape")
        ref("agent-mode-menu", {"query": f"view=terminals&term=agent:{run_id}", "click": ["=Manual"],
                                "ready": "Bypassing permissions", "storage": storage})
        take_over()

        call(f"/api/agent/runs/{run_id}/inbox", {"text": "check the deploy", "from": "nightly-ci"})
        time.sleep(2)
        save("agent-inbox", "agent-composer")
        ref("agent-inbox", {"query": f"view=terminals&term=agent:{run_id}", "ready": "nightly-ci", "storage": storage})
        take_over()

        driver.click("recent-all")
        save("all-sessions", "agent-transcripts")
        ref("all-sessions", {"query": "view=terminals&term=history", "ready": "parked", "storage": storage})
        print(f"verified agent run {run_id} through permission, question, plan and inbox", flush=True)
    except Exception:
        settled_image(app, bounds).save(OUT / f"failure{suffix}.png")
        (OUT / f"failure{suffix}.json").write_text(json.dumps(sorted(driver.rects())))
        raise
    finally:
        driver.close()


def main() -> None:
    parser = argparse.ArgumentParser(description="Capture the agent view, run history and recent sessions, native and web.")
    parser.add_argument("--reference", type=Path, help="Built upstream app/web directory for comparison")
    parser.add_argument("--binary", type=Path, default=ROOT.parents[1] / "target/release/trame-desktop")
    parser.add_argument("--theme", choices=("light", "dark"), default="light")
    args = parser.parse_args()
    reference = args.reference.resolve() if args.reference else None
    if reference is not None:
        if not (reference / "dist/index.html").is_file():
            parser.error("The reference web UI must be built first")
        os.environ["TRAME_WEB_DIR"] = str(reference / "dist")
    if [os.getenv(k) for k in ("TRAME_ISOLATED", "TRAME_DEMO", "TRACKER_PORT")] != ["1", "1", "0"]:
        parser.error("Launch through scripts/headless.sh --agents")
    local = Path(os.environ["TRAME_LOCAL_DIR"])
    port_file = local / "demo/port.json"
    if port_file.exists():
        parser.error("Expected a fresh isolated database")
    (local / "gpui-preferences.json").write_text(
        json.dumps({"trame:native-appearance": json.dumps({"theme": args.theme, "scale": 1})}))
    capture.WINDOW_TITLE = "Trame"
    capture.WINDOW_SIZE = SIZE
    capture.DISPLAY_SIZE = (1600, 1000)
    OUT.mkdir(parents=True, exist_ok=True)
    log = OUT / f"agents-{args.theme}.log"
    with TemporaryDirectory(dir=ROOT / ".scratch") as private:
        # never the user's Claude logins: a home with a fake default login and a second account
        home = Path(private)
        (home / "acme-api/src").mkdir(parents=True)
        (home / ".claude").mkdir()
        (home / ".claude.json").write_text(json.dumps({"oauthAccount": {"emailAddress": "dev@acme.test"}}))
        (home / ".claude-work").mkdir()
        (home / ".claude-work/.claude.json").write_text(json.dumps({"oauthAccount": {"emailAddress": "ops@work.test"}}))
        with running(["kwin_x11", "--replace"], OUT / f"agents-{args.theme}-kwin.log") as wm:
            wait_for_wm(wm)
            os.environ.update(HOME=str(home), TRAME_CLAUDE_BIN=str(fake_claude()), FAKE_LOG=str(home / "fake-claude.log"))
            with running([args.binary.resolve()], log) as app:
                run(app, log, port_file, home, reference, args.theme)


if __name__ == "__main__":
    main()
