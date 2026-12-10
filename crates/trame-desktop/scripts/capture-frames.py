import argparse
import json
import os
import re
import time
import uuid
from datetime import UTC, datetime, timedelta
from tempfile import TemporaryDirectory
from collections.abc import Callable
from pathlib import Path
from typing import cast

import capture
import importlib.util
from capture import ROOT, SHOTS, running, wait_for_wm
from capture_m1b import GalleryDriver
from capture_perf import Log, now, split, summary
from capture_workspace import SIZE, Api, Board, open_api, seeded_board, settled_bounds, settled_image, wait_for

_spec = importlib.util.spec_from_file_location("capture_agents", Path(__file__).with_name("capture-agents.py"))
agents_script = importlib.util.module_from_spec(_spec)  # type: ignore[arg-type]
_spec.loader.exec_module(agents_script)  # type: ignore[union-attr]
fake_claude, transcript = agents_script.fake_claude, agents_script.transcript
OUT = ROOT / ".scratch" / "parity-frame-cache"
WORDS = ("Checkout", "Billing", "Search", "Onboarding", "Export", "Audit", "Sync", "Invoices", "Reports", "Alerts")
# every new shell behaves like a busy agent: a line of output every 2 s
LOOP = "i=0; while :; do i=$((i+1)); print \"step $i: compiling module $i of 400\"; sleep 2; done\n"


def seed(api: Api, board: Board, cards: int) -> list[str]:
    """Cards spread over the statuses and projects; returns their ids."""
    statuses = [s["key"] for s in board["statuses"]]
    projects = [p["id"] for p in board["projects"]]
    ids = []
    for i in range(cards):
        body = {"title": f"{WORDS[i % len(WORDS)]} follow-up {i}", "status": statuses[i % len(statuses)],
                "client_id": projects[i % len(projects)], "branch": f"perf-{i}", "no_event": True}
        ids.append(cast(dict[str, str], api("/api/sessions", body))["id"])
    return ids


def big_page(api: Api) -> dict[str, str]:
    """A long specs page: about a hundred blocks of mixed kinds plus a journal of dated entries."""
    def text(key: str, value: str, kind: str = "text", **fields: object) -> dict[str, object]:
        return {"id": key, "type": kind, "text": value, **fields}

    blocks: list[dict[str, object]] = [text("h", "Specs", "heading")]
    for i in range(24):
        blocks += [
            text(f"s{i}", f"Section {i}", "heading"),
            text(f"p{i}", f"Each project keeps its **own** review app with a [preview link](https://example.com/{i}) and `inline code {i}` in the text, long enough to wrap onto a second line of the column."),
            text(f"t{i}", f"Check the deployment {i} {{{{trame:due=2026-12-{i % 28 + 1:02d}}}}}", "todo", done=i % 3 == 0),
        ]
        if i % 6 == 0:
            blocks.append(text(f"l{i}", "- First point of the list\n- Second point with *emphasis*\n  - [ ] Nested todo"))
    blocks.append(text("code", "```ts\nconst app = review(project);\nexport function ready() {\n  return app.ok;\n}\n```"))
    blocks.append(text("jh", "Journal", "heading"))
    for i in range(60):
        blocks.append(text(f"j{i}", f"2026-11-{i % 28 + 1:02d} · Entry {i}: reviewed the deployment, fixed the **{i}** pending items and updated the notes."))
    created = cast(dict[str, str], api("/api/pages", {"title": "Review apps from any project", "content": blocks}))
    return {"id": created["id"], "title": "Review apps from any project", "kind": "page"}


def run(app, log_path: Path, args: argparse.Namespace) -> dict[str, object]:
    bounds = settled_bounds(app)
    driver = GalleryDriver(log_path, bounds[:2], SHOTS, capture.snapshot)
    log = Log(log_path)
    result: dict[str, object] = {}

    def shot(name: str) -> None:
        log.quiet(0.5)
        path = OUT / f"{args.label}-{name}.png"
        settled_image(app, bounds).save(path)
        print(path, flush=True)

    def press(name: str) -> float:
        log.wait(lambda: name in log.bounds, name)
        x, y, w, h = log.bounds[name]
        driver.move(x + w / 2, y + h / 2)
        log.poll()
        t = now()
        driver.button(1, True)
        driver.button(1, False)
        return t

    def hop(action: Callable[[], float], settle: float = 0.5) -> dict[str, object]:
        """Input to the first frame painted after the last commit the input caused."""
        t = action()
        log.quiet(settle)
        marks = list(log.since(t))
        commits = [m for m in marks if m.kind == "turn" and m.num("ops") > 0]
        last = commits[-1].t if commits else t
        frame = next((m for m in marks if m.kind == "frame" and m.t >= last), None)
        end = frame.t if frame else last
        return {"ms": round(end - t, 1), **split(log, t, end)}

    def frames(start: float, end: float) -> dict[str, object]:
        """Frame costs between two instants."""
        shown = [m for m in log.marks if m.kind == "frame" and start <= m.t <= end]
        return {"frames": len(shown), "per_s": round(len(shown) * 1000 / max(1.0, end - start), 1),
                "total_ms": summary([m.num("total_ms") for m in shown]),
                "layout_ms": summary([m.num("layout_ms") for m in shown]),
                "build_ms": summary([m.num("build_ms") for m in shown]),
                "nodes": int(max((m.num("nodes") for m in shown), default=0))}

    def hops_section(result: dict[str, object]) -> None:
        """Navigation hops: agents to board, a page from the palette, page to board, the agent view and a shell from it."""
        def named(label: str, h: dict[str, object]) -> None:
            result[label] = h
            print(label, json.dumps({k: h[k] for k in ("ms", "js_ms", "commit_ms", "ops", "frames", "build_ms", "frame_ms")}), flush=True)

        def record(key: str, h: dict[str, object]) -> None:
            board_hops[key].append(h)
            print(key, json.dumps({k: h[k] for k in ("ms", "js_ms", "commit_ms", "ops", "frames", "build_ms", "frame_ms")}), flush=True)

        board_hops: dict[str, list[dict[str, object]]] = {"agents_to_board": [], "open_page": [], "page_to_board": [],
                                                          "open_agent_view": [], "agent_view_to_session": []}
        pages = [p for p in cast(list[dict[str, str]], api("/api/pages")) if p["kind"] != "project" and p["title"]]
        if args.big_page:
            pages = [big_page(api)]
        repo = Path(os.environ["HOME"]) / "acme-api"
        session = str(uuid.uuid4())
        scan_dir = Path(cast(dict[str, str], api("/api/import/claude?days=7"))["dir"].split(" + ")[0])
        slug = scan_dir / re.sub(r"[^A-Za-z0-9]", "-", str(repo))
        slug.mkdir(parents=True, exist_ok=True)
        lines = transcript(repo, session, datetime.now(UTC) - timedelta(hours=2))
        # a long transcript: the same turns again with fresh ids
        long: list[dict[str, object]] = []
        for round_ in range(args.transcript):
            for line in lines:
                long.append({**line, "uuid": f"{line['uuid']}-{round_}",
                             "parentUuid": f"{line['parentUuid']}-{round_}" if line["parentUuid"] else None})
        (slug / f"{session}.jsonl").write_text("".join(json.dumps(line) + "\n" for line in long))
        if not args.big_page:
            # open the run in the agent view, not a terminal
            press("rail-settings")
            press("settings-nav-agents")
            press("agent-dest-claude-agent")
            press("rail-sessions")
            log.quiet(0.8)
        press("agents-toggle")
        log.quiet(0.8)
        run_id: str | None = None
        for round_ in range(args.rounds):
            # board -> agents is already measured; here agents -> board
            record("agents_to_board", hop(lambda: press("rail-sessions"), 1.0))
            page = pages[round_ % len(pages)]
            log.quiet(0.5)
            driver.key("p", "Control_L")
            log.wait(lambda: "palette-input" in log.bounds, "the palette")
            for letter in page["title"][:12]:
                driver.key("space" if letter == " " else letter)
            log.quiet(0.6)
            record("open_page", hop(lambda: (now(), driver.key("Return", settle=0))[0], 1.0))
            record("page_to_board", hop(lambda: press("rail-sessions"), 1.0))
            if args.big_page:
                continue
            press("agents-toggle")
            if run_id is None:
                log.wait(lambda: f"recent-{session}" in log.bounds, "the recent session")
                log.quiet(0.6)
                press(f"recent-{session}")
                log.wait(lambda: "recent-agent-view" in log.bounds, "the recent session")
                record("open_agent_view", hop(lambda: press("recent-agent-view"), 1.2))
                found = re.findall(r'"agent-run-([0-9a-f]{32})"', json.dumps(log.bounds))
                log.wait(lambda: bool(re.findall(r'"agent-run-([0-9a-f]{32})"', json.dumps(log.bounds))), "the run row")
                run_id = re.findall(r'"agent-run-([0-9a-f]{32})"', json.dumps(log.bounds))[0]
            else:
                log.wait(lambda: f"agent-run-{run_id}" in log.bounds, "the run row")
                log.quiet(0.6)
                record("open_agent_view", hop(lambda: press(f"agent-run-{run_id}"), 1.2))
            log.wait(lambda: "agent-composer" in log.bounds, "the agent view")
            rows = [n for n, r in log.bounds.items() if n.startswith("term-sidebar-") and 60 < r[1] < SIZE[1] - 60]
            record("agent_view_to_session", hop(lambda: press(rows[0]), 1.0))
            log.quiet(0.5)
        for label, runs in board_hops.items():
            if not runs:
                continue
            warm = runs[1:] or runs
            result[label] = {"ms": summary([cast(float, h["ms"]) for h in warm]), "runs": runs}
            print(label, json.dumps({"ms": result[label]["ms"], "js": [h["js_ms"] for h in runs], "ops": [h["ops"] for h in runs],
                                     "frame_ms": [h["frame_ms"] for h in runs]}), flush=True)

    def idle(seconds: float) -> dict[str, object]:
        log.quiet(0.5)
        start = now()
        time.sleep(seconds)
        log.poll()
        return frames(start, now())

    try:
        origin, api = open_api(app, Path(os.environ["TRAME_LOCAL_DIR"]) / "demo/port.json")
        board = wait_for(app, "seeded demo", lambda: seeded_board(api))
        cards = seed(api, board, args.cards)
        print(f"seeded cards={len(cards)}", flush=True)
        # the board polls; wait until it shows the seeded cards
        log.wait(lambda: sum(name.startswith("session-card-") for name in log.bounds) >= min(40, args.cards),
                 "the seeded cards", 60)
        log.quiet(1.5)
        shot("board")

        result["board_idle"] = idle(3)
        print("board_idle", json.dumps(result["board_idle"]), flush=True)
        start = now()
        for step in range(24):
            driver.move(320 + (step % 6) * 180, 200 + (step // 6) * 150)
            time.sleep(0.08)
        log.quiet()
        result["board_hover"] = frames(start, now())
        print("board_hover", json.dumps(result["board_hover"]), flush=True)

        # Cards: open one, then switch between the visible ones, then close
        # cards left of where the drawer opens
        visible = sorted((c for c in cards if (r := log.bounds.get(f"session-card-{c}")) and 150 < r[1] < SIZE[1] - 200
                          and r[0] + r[2] < SIZE[0] - 460),
                         key=lambda c: log.bounds[f"session-card-{c}"][1])[:args.switches + 1]
        opened = hop(lambda: press(f"session-card-{visible[0]}"))
        log.wait(lambda: "drawer-title" in log.bounds, "the drawer")
        switches = [hop(lambda c=c: press(f"session-card-{c}")) for c in visible[1:]]
        shot("drawer")
        closed = hop(lambda: (now(), driver.key("Escape", settle=0))[0])
        result["drawer"] = {"open": opened, "switch": {"ms": summary([cast(float, s["ms"]) for s in switches]), "runs": switches},
                            "close": closed}
        print("drawer", json.dumps({"open": opened["ms"], "switch": result["drawer"]["switch"]["ms"], "close": closed["ms"]}), flush=True)

        # Agents: open the view, then switch between shells
        result["agents_open"] = hop(lambda: press("agents-toggle"), 1.0)
        print("agents_open", json.dumps(result["agents_open"]), flush=True)
        # shells opened from the dock, each printing a line every 2 s (see the .zshrc below)
        opened_shells = []
        for _ in range(args.shells):
            press("term-new")
            opened_shells.append(hop(lambda: press("term-open-here"), 0.8))
        result["shell_new"] = {"ms": summary([cast(float, h["ms"]) for h in opened_shells])}
        print("shell_new", json.dumps(result["shell_new"]), flush=True)
        if not any(n.startswith("term-sidebar-") for n in log.bounds):
            press("term-shells-toggle")
            log.wait(lambda: any(n.startswith("term-sidebar-") for n in log.bounds), "the shell rows")
            log.quiet()
        rows = [n for n, r in log.bounds.items() if n.startswith("term-sidebar-") and 60 < r[1] < SIZE[1] - 60]
        hops = [hop(lambda n=n: press(n), 0.8) for n in rows[:args.switches]]
        result["agents_switch"] = {"ms": summary([cast(float, h["ms"]) for h in hops]), "runs": hops}
        print("agents_switch", json.dumps(result["agents_switch"]["ms"]), flush=True)
        shot("agents")
        result["agents_idle"] = idle(4)
        print("agents_idle", json.dumps(result["agents_idle"]), flush=True)
        start = now()
        for step in range(16):
            driver.move(120, 140 + step * 40)
            time.sleep(0.08)
        log.quiet()
        result["agents_hover"] = frames(start, now())
        print("agents_hover", json.dumps(result["agents_hover"]), flush=True)
        if args.hops:
            hops_section(result)
    finally:
        driver.close()
    return result


def main() -> None:
    parser = argparse.ArgumentParser(description="Time frames and input hops on the board, a card's drawer and Agents.")
    target = ROOT / os.environ.get("CARGO_TARGET_DIR", "target")
    parser.add_argument("--binary", type=Path, default=target / "release" / "trame-desktop")
    parser.add_argument("--cards", type=int, default=200)
    parser.add_argument("--shells", type=int, default=30)
    parser.add_argument("--switches", type=int, default=8)
    parser.add_argument("--label", default="run")
    parser.add_argument("--hops", action="store_true", help="also time the navigation hops (page, board, agent view)")
    parser.add_argument("--big-page", action="store_true", help="open one long seeded page in the page hops")
    parser.add_argument("--rounds", type=int, default=5)
    parser.add_argument("--transcript", type=int, default=20, help="copies of the sample conversation in the agent transcript")
    args = parser.parse_args()
    if [os.getenv(k) for k in ("TRAME_ISOLATED", "TRAME_DEMO", "TRACKER_PORT")] != ["1", "1", "0"]:
        parser.error("Launch through scripts/headless.sh --frames")
    local = Path(os.environ["TRAME_LOCAL_DIR"])
    with (Path(os.environ["ZDOTDIR"]) / ".zshrc").open("a") as zshrc:
        zshrc.write(LOOP)
    os.environ["TRAME_DESKTOP_TRACE_XTEST"] = "1"
    os.environ["TRAME_DESKTOP_TRACE_PERF"] = "1"
    OUT.mkdir(parents=True, exist_ok=True)
    (local / "gpui-preferences.json").write_text(
        json.dumps({"trame:native-appearance": json.dumps({"theme": "light", "scale": 1})}))
    log = OUT / f"{args.label}.log"
    capture.WINDOW_TITLE = "Trame"
    capture.WINDOW_SIZE = SIZE
    capture.DISPLAY_SIZE = (1600, 1000)
    with TemporaryDirectory(dir=ROOT / ".scratch") as private, running(["kwin_x11", "--replace"], OUT / "kwin.log") as wm:
        wait_for_wm(wm)
        if args.hops:
            # never the user's Claude logins: a private home with a fake login and the stand-in CLI
            home = Path(private)
            (home / "acme-api/src").mkdir(parents=True)
            (home / ".claude").mkdir()
            (home / ".claude.json").write_text(json.dumps({"oauthAccount": {"emailAddress": "dev@acme.test"}}))
            os.environ.update(HOME=str(home), TRAME_CLAUDE_BIN=str(fake_claude()), FAKE_LOG=str(home / "fake-claude.log"))
        with running([args.binary.resolve()], log) as app:
            result = run(app, log, args)
    (OUT / f"{args.label}.json").write_text(json.dumps(result, indent=1))
    print(OUT / f"{args.label}.json", flush=True)


if __name__ == "__main__":
    main()
