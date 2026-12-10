import argparse
import json
import os
import socket
import subprocess
import time
from pathlib import Path
from typing import TypedDict, cast
from urllib.request import Request, urlopen

from PIL import Image, ImageDraw

import capture
from capture import ROOT, SHOTS, running, wait_for_wm
from capture_m1b import GalleryDriver
from capture_workspace import SIZE, Api, Board, open_api, seeded_board, settled_bounds, settled_image, wait_for

OUT = ROOT / ".scratch" / "parity-audit"
NIL = "00000000-0000-4000-8000-000000000000"


class Step(TypedDict):
    name: str
    native: list[str]
    web: str
    webActions: list[str]


def step(name: str, native: list[str], web: str, web_actions: list[str] | None = None) -> Step:
    return {"name": name, "native": native, "web": web, "webActions": web_actions or []}


def seed_bot(origin: str) -> str:
    """One bot, so the Agents column shows its BOTS section on both sides."""
    token = json.load(urlopen(origin + "/api/term/token"))["token"]
    body = {"name": "triage", "face": "s1", "hue": 28, "role": "Triages failing checks", "provider": "codex"}
    request = Request(origin + "/api/agent/bots", json.dumps(body).encode(),
                      {"content-type": "application/json", "x-trame-term": token})
    return json.load(urlopen(request))["id"]


def seed_presence(origin: str, api: Api, board: Board) -> None:
    """Two live agents (one working, one waiting) so Working now, the tree markers and the footer show."""
    token = json.load(urlopen(origin + "/api/term/token"))["token"]
    pages = [p for p in cast(list[dict[str, str]], api("/api/pages")) if p["kind"] != "project"]
    linked = [(p["id"], b["id"]) for p in pages for b in cast(dict, api(f"/api/pages/{p['id']}"))["content"][:1]]
    for i, (card, state) in enumerate(zip(board["sessions"][:2], ("working", "waiting"))):
        body = {"state": state, "harness": "claude", "model": "opus", "question": "Ship it?" if state == "waiting" else None}
        if i < len(linked):
            body |= {"page_id": linked[i][0], "block_id": linked[i][1]}
        request = Request(f"{origin}/api/sessions/{card['id']}/presence", json.dumps(body).encode(),
                          {"content-type": "application/json", "x-trame-term": token})
        urlopen(request).read()


DRAG: dict[str, str] = {}


def verify_drag(api: Api, origin: str, failures: dict[str, str]) -> None:
    """The dropped page must now sit under the target project; then put it back for the web run."""
    pages = cast(list[dict[str, str | None]], api("/api/pages"))
    parent = next(p["parent_id"] for p in pages if p["id"] == DRAG["page"])
    if parent != DRAG["target"]:
        failures["native:sidebar-drag"] = f"parent is {parent}, expected {DRAG['target']}"
        print(f"drag FAILED: parent {parent}", flush=True)
        return
    print("drag ok: parent changed", flush=True)
    token = json.load(urlopen(origin + "/api/term/token"))["token"]
    request = Request(f"{origin}/api/pages/{DRAG['page']}/move", json.dumps({"parent_id": None}).encode(),
                      {"content-type": "application/json", "x-trame-term": token})
    urlopen(request).read()


def plan(api: Api, board: Board, bot: str, extra: bool = False) -> list[Step]:
    """Every screen of the route tour: native actions, then the web query and actions reaching the same state."""
    sessions = board["sessions"]
    spec = next((s for s in sessions if s["specs_page_id"]), sessions[0])
    card = sessions[0]
    pages = cast(list[dict[str, str]], api("/api/pages"))
    page = next((p for p in pages if p["id"] not in {s["specs_page_id"] for s in sessions}), pages[0])
    dbs = cast(list[dict[str, str]], api("/api/udb"))
    project = board["projects"][0]
    pp = next(p for p in cast(list[dict[str, str]], api("/api/pages")) if p["kind"] == "project" and p["title"] == "Acme Web")
    loose = [d for d in dbs if not d.get("page_id")]
    if extra:
        unfiled = next(p for p in cast(list[dict[str, str]], api("/api/pages")) if p["title"].startswith("Release plan"))
        target = next(p for p in cast(list[dict[str, str]], api("/api/pages")) if p["title"] == "Acme Web")
        DRAG.update(page=unfiled["id"], target=target["id"])
        return [
            step("sidebar-drag", [f"drag:page-tree-{unfiled['id']}:page-tree-{target['id']}", "sleep:0.8"], "/",
                 [f"drag:^{unfiled['title']}:^Acme Web", "sleep:800"]),
        ]
    steps = [
        step("home", [], "/"),
        step("board-display", ["click:session-display"], "/", ["btn:^Display$"]),
        step("board-views", ["click:session-views"], "/", ["btn:^Views$"]),
        step("board-filter-empty", ["click:session-query", "type:zzzz", "sleep:0.6", "post:click:session-query",
                                    "post:key:Control_L+a", "post:key:BackSpace"], "/?q=zzzz"),
        step("list", ["click:tab-list"], "/?view=list"),
        step("list-display", ["click:tab-list", "click:session-display"], "/?view=list", ["btn:^Display$"]),
        step("graph", ["click:tab-graph", "sleep:2"], "/?view=graph", ["sleep:2000"]),
        step("timeline", ["click:tab-timeline"], "/?view=timeline"),
        step("drawer", [f"link:card/{spec['id']}", "wait:drawer-title"], f"/?session={spec['id']}&full=0"),
        step("drawer-scrolled", [f"link:card/{spec['id']}", "wait:drawer-title", "wheel:drawer-title:12"],
             f"/?session={spec['id']}&full=0", ["wheel:1200:500:1500"]),
        step("card-full",
             [f"link:card/{spec['id']}", "wait:drawer-title", "click:drawer-expand", "wait:session-full", "sleep:0.8"],
             f"/?card={spec['id']}"),
        step("card-full-scrolled", [f"link:card/{spec['id']}", "wait:drawer-title", "click:drawer-expand",
                                    "wait:session-full", "sleep:0.8", "wheel:session-full:15"],
             f"/?card={spec['id']}", ["wheel:800:500:1500"]),
        step("card-other", [f"open:card_id={card['id']}", "wait:drawer-title"], f"/?session={card['id']}&full=0"),
        step("card-not-found", [f"link:card/{NIL}", "sleep:1"], f"/?card={NIL}"),
        step("client", ["key:Control_L+p", "wait:palette-input", f"type:{project['name'].lower()}", "sleep:0.8",
                        "key:Return", "sleep:1"], f"/?client={project['id']}"),
        step("new-session", ["clickright:sync-now:60", "wait:new-session-dialog"], "/?new=session"),
        step("import", ["click:import-claude", "wait:import-claude-dialog", "sleep:1.5"], "/?new=import", ["sleep:1500"]),
        *([step("new-database", [f"wheel:page-tree-{pp['id']}:10", "click:sidebar-new-database", "wait:new-database-dialog"],
                "/?new=udb")] if loose else []),
        step("palette", ["key:Control_L+p", "wait:palette-input"], "/", ["key:Control+p"]),
        step("palette-query", ["key:Control_L+p", "wait:palette-input", "type:check", "sleep:0.8"], "/",
             ["key:Control+p", "type:check", "sleep:800"]),
        step("palette-terminals", ["key:Control_L+Shift_L+p", "sleep:0.6"], "/", ["key:Control+Shift+p"]),
        step("sidebar-starred", [f"hover:page-tree-{pp['id']}", f"click:star-{pp['id']}", "sleep:0.4",
                                 f"hover:page-tree-{pp['id']}"],
             "/", [f"hovertree:^{pp['title']}", "btn:^★$", "sleep:400", f"hovertree:^{pp['title']}"]),
        step("sidebar-hidden", ["key:Control_L+backslash", "sleep:0.4", "post:key:Control_L+backslash"], "/",
             ["key:Control+Backslash", "post:key:Control+Backslash"]),
        step("rail-tooltip", ["hover:agents-toggle", "sleep:0.6"], "/", ["hover:^Agents", "sleep:600"]),
        step("due", ["click:rail-due", "sleep:0.6", "post:click:rail-due"], "/", ["btn:^Due", "sleep:600"]),
        step("insights", ["click:rail-insights", "sleep:1.5"], "/?view=insights", ["sleep:1500"]),
        step("explore", ["click:rail-explore", "sleep:1.5"], "/?view=explore", ["sleep:1500"]),
        *(step(f"settings-{s}", ["click:rail-settings", f"click:settings-nav-{s}", "sleep:0.6"],
               f"/?view=settings&section={s}", ["sleep:600"])
          for s in ("appearance", "terminals", "agents", "hub", "plugins", "keymap", "embeds", "explore", "about")),
        step("settings-agents-scrolled",
             ["click:rail-settings", "click:settings-nav-agents", "wheel:settings-view-agents:25"],
             "/?view=settings&section=agents", ["wheel:800:500:3000"]),
        step("settings-plugin-notebook", ["click:rail-settings", "click:settings-nav-plugin:notebook", "sleep:0.6"],
             "/?view=settings&section=plugin:notebook", ["sleep:600"]),
        step("diagnostics",
             ["click:rail-settings", "click:settings-nav-about", "click:settings-open-diagnostics", "sleep:1"],
             "/?view=diagnostics", ["sleep:1000"]),
        step("agents", ["click:agents-toggle", "sleep:1"], "/?view=terminals&term=all", ["sleep:1000"]),
        step("agents-new-terminal", ["click:agents-toggle", "sleep:2", "click:agents-new-terminal", "sleep:0.8"],
             "/?view=terminals&term=all", ["btn:^New terminal", "sleep:800"]),
        step("agents-history", ["click:agents-toggle", "sleep:2", "click:recent-all", "sleep:1.5"],
             "/?view=terminals&term=history", ["sleep:1500"]),
        step("bots", ["click:bots-toggle", "sleep:2", "click:bots-all", "sleep:1"],
             "/?view=bots", ["sleep:1000"]),
        step("bot-new", ["click:bots-toggle", "sleep:2", "click:bots-new", "sleep:1"],
             "/?view=bots&bot=new", ["sleep:1000"]),
        step("confirm", ["click:bots-toggle", "sleep:2", f"click:bot-row-{bot}", "click:bot-tab-settings", "wheel:bot-settings:20",
                         "click:bot-delete", "sleep:0.6"],
             f"/?view=bots&bot={bot}", ["tab:Settings", "btn:^Delete bot", "sleep:600"]),
        step("page", [f"link:page/{page['id']}", "sleep:1.5"], f"/?page={page['id']}", ["sleep:1500"]),
        step("share", [f"trame:page/{page['id']}", "click:share-page", "sleep:0.8"], f"/?page={page['id']}",
             ["btn:^(Share|Export)", "sleep:800"]),
    ]
    if dbs:
        steps += [
            step("database-rename", [f"link:db/{dbs[0]['id']}", "click:db-name", "key:Control_L+a", "type:Renamed", "key:Return",
                                     "sleep:1"], f"/?db={dbs[0]['id']}", ["sleep:600"]),
            step("database-icon", [f"link:db/{dbs[0]['id']}", "click:db-icon", "sleep:0.8"], f"/?db={dbs[0]['id']}",
                 ["sleep:600"]),
        ]
        steps.append(step("database", [f"link:db/{dbs[0]['id']}", "sleep:1.5"], f"/?db={dbs[0]['id']}", ["sleep:1500"]))
    steps.append(step("page-zen", [f"link:page/{page['id']}", "sleep:1.5", "click:page-zen", "sleep:0.6"], f"/?page={page['id']}&zen=1",
                      ["sleep:600"]))
    return steps


KEYSYMS = {" ": "space", "-": "minus", ".": "period", "/": "slash", "_": "underscore"}


def send_link(url: str, scheme: str = "trame-desktop") -> None:
    targets = list(Path(os.environ["TRAME_LOCAL_DIR"]).glob("**/.gpui-open"))
    if not targets:
        raise RuntimeError("No activation socket")
    cwd = Path.cwd()
    os.chdir(targets[0].parent)  # the absolute socket path overflows sockaddr_un
    try:
        with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as sock:
            sock.sendto(f"{scheme}://{url}".encode(), targets[0].name)
    finally:
        os.chdir(cwd)


def act(driver: GalleryDriver, action: str, api: Api) -> None:
    kind, _, arg = action.partition(":")
    if kind == "click":
        driver.click(arg)
    elif kind == "rclick":
        driver.click(arg, 3)
    elif kind == "hover":
        driver.move(*driver.center(arg))
    elif kind == "wait":
        driver.center(arg)
    elif kind == "sleep":
        time.sleep(float(arg))
    elif kind == "drag":
        source, _, destination = arg.partition(":")
        start, end = driver.center(source), driver.center(destination)
        driver.move(*start)
        driver.button(1, True)
        for i in range(1, 16):
            driver.move(*(a + (b - a) * i / 15 for a, b in zip(start, end, strict=True)))
            time.sleep(0.035)
        driver.button(1, False)
        time.sleep(0.3)
    elif kind == "link":
        send_link(arg)
        time.sleep(0.8)
    elif kind == "trame":
        send_link(arg, "trame")
        time.sleep(0.8)
    elif kind == "open":
        field, _, value = arg.partition("=")
        if cast(dict, api("/api/open", {field: value})).get("opened") is not True:
            raise RuntimeError(f"POST /api/open did not reach the window: {arg}")
        time.sleep(0.8)
    elif kind == "type":
        for char in arg:
            driver.key(KEYSYMS.get(char, char))
    elif kind == "key":
        *mods, key = arg.split("+")
        driver.key(key, *mods)
    elif kind in ("clickright", "clickleft", "clickbelow"):
        name, offset = arg.rsplit(":", 1)
        driver.center(name)
        x, y, w, h = driver.rects()[name]
        if kind == "clickright":
            point = (x + w + float(offset), y + h / 2)
        elif kind == "clickleft":
            point = (x - float(offset), y + h / 2)
        else:
            point = (x + 60, y + h + float(offset))
        driver.move(*point)
        driver.button(1, True)
        driver.button(1, False)
        time.sleep(0.2)
    elif kind == "wheel":
        name, count = arg.rsplit(":", 1)
        driver.move(*driver.center(name))
        for _ in range(int(count)):
            driver.button(5, True)
            driver.button(5, False)
            time.sleep(0.02)
        time.sleep(0.4)
    else:
        raise ValueError(f"Unknown native action {action}")


def reset(driver: GalleryDriver) -> None:
    for _ in range(2):
        driver.key("Escape")
        time.sleep(0.1)
    driver.click("rail-sessions")
    time.sleep(0.4)


def pair(theme: str, name: str, failures: dict[str, str]) -> None:
    """Native left, web right, a caption bar above each."""
    native, web = OUT / f"native-{theme}-{name}.png", OUT / f"web-{theme}-{name}.png"
    images = [Image.open(p).convert("RGB") if p.exists() else Image.new("RGB", SIZE, "#888") for p in (native, web)]
    sheet = Image.new("RGB", (SIZE[0] * 2 + 16, SIZE[1] + 28), "#202020")
    draw = ImageDraw.Draw(sheet)
    for i, (image, label) in enumerate(zip(images, ("native (parity/v038)", "web v0.38.0"), strict=True)):
        x = i * (SIZE[0] + 16)
        sheet.paste(image.resize(SIZE), (x, 28))
        note = failures.get(f"{'native' if i == 0 else 'web'}:{name}")
        draw.text((x + 8, 8), f"{label} · {theme} · {name}" + (f" · FAILED: {note[:120]}" if note else ""), fill="#fff")
    sheet.save(OUT / f"{theme}-{name}.png")
    for p in (native, web):
        p.unlink(missing_ok=True)


def run(app: subprocess.Popen[bytes], log: Path, port_file: Path, args: argparse.Namespace) -> None:
    bounds = settled_bounds(app)
    driver = GalleryDriver(log, bounds[:2], SHOTS, capture.snapshot)
    failures: dict[str, str] = {}
    try:
        origin, api = open_api(app, port_file)
        board = wait_for(app, "the seeded demo board", lambda: seeded_board(api))
        time.sleep(2)
        bot = seed_bot(origin)
        seed_presence(origin, api, board)
        time.sleep(6)
        steps = [s for s in plan(api, board, bot, args.extra) if not args.only or s["name"] in args.only.split(",")]
        for s in steps:
            post = [a[5:] for a in s["native"] if a.startswith("post:")]
            try:
                reset(driver)
                for action in s["native"]:
                    if not action.startswith("post:"):
                        act(driver, action, api)
                time.sleep(0.6)
            except (RuntimeError, ValueError, OSError) as exc:
                failures[f"native:{s['name']}"] = str(exc)
                print(f"native {s['name']} failed: {exc}", flush=True)
            if not any(a.startswith("hover:") for a in s["native"]):
                driver.move(SIZE[0] - 3, SIZE[1] - 3)
            settled_image(app, bounds).save(OUT / f"native-{args.theme}-{s['name']}.png")
            for action in post:
                act(driver, action, api)
            if s["name"] == "sidebar-drag":
                verify_drag(api, origin, failures)
            print(f"native {s['name']}", flush=True)
        if args.reference:
            result = subprocess.run(
                ["node", ROOT / "scripts/capture-tour-reference.mjs", args.reference, origin, OUT, args.theme,
                 json.dumps([{k: s[k] for k in ("name", "web", "webActions")} for s in steps])],
                capture_output=True, text=True, timeout=900)
            print(result.stdout, result.stderr, flush=True)
            for line in result.stdout.splitlines():
                if line.startswith("FAILED "):
                    name, _, note = line[7:].partition(" ")
                    failures[f"web:{name}"] = note
        for s in steps:
            pair(args.theme, s["name"], failures)
        (OUT / f"failures-{args.theme}.json").write_text(json.dumps(failures, indent=1))
        _, top, right, _ = bounds
        capture.xclick(right - 12, top - 12)
        app.wait(timeout=12)
        # the web side is only the reference: a step of the app itself failing fails the run
        if broken := sorted(k[7:] for k in failures if k.startswith("native:")):
            raise RuntimeError(f"Tour steps failed: {', '.join(broken)}")
    finally:
        driver.close()


def main() -> None:
    capture.WINDOW_TITLE = "Trame"
    capture.WINDOW_SIZE = SIZE
    capture.DISPLAY_SIZE = (1600, 1000)
    parser = argparse.ArgumentParser(description="Tour every screen natively and on the web reference via headless.sh --tour.")
    target = ROOT / os.environ.get("CARGO_TARGET_DIR", "target")
    parser.add_argument("--binary", type=Path, default=target / "release" / "trame-desktop")
    parser.add_argument("--reference", type=Path, metavar="APP_WEB", help="Built web app directory for the Chromium comparison")
    parser.add_argument("--theme", choices=["light", "dark"], default="light")
    parser.add_argument("--extra", action="store_true", help="Run the drag step instead (they change backend state)")
    parser.add_argument("--only", help="Comma-separated step names")
    args = parser.parse_args()
    if os.environ.get("TRAME_ISOLATED") != "1":
        parser.error("run through scripts/headless.sh --tour")
    port_file = Path(os.environ["TRAME_LOCAL_DIR"]) / "demo/port.json"
    if args.reference:
        args.reference = args.reference.resolve()
        os.environ["TRAME_WEB_DIR"] = str(args.reference / "dist")
    os.environ.update(TRAME_DESKTOP_DISABLE_WEBVIEW="1")
    # never the user's Claude logins or past sessions
    home = Path(os.environ["XDG_STATE_HOME"]) / "home"
    home.mkdir()
    os.environ["HOME"] = str(home)
    (Path(os.environ["TRAME_LOCAL_DIR"]) / "gpui-preferences.json").write_text(
        json.dumps({"trame:native-appearance": json.dumps({"theme": args.theme, "scale": 1})}))
    SHOTS.mkdir(parents=True, exist_ok=True)
    OUT.mkdir(parents=True, exist_ok=True)
    log = SHOTS / f"tour-{args.theme}.log"
    wm_log = SHOTS / f"tour-{args.theme}-kwin.log"
    try:
        with running(["kwin_x11", "--replace"], wm_log) as wm:
            wait_for_wm(wm)
            with running([args.binary.resolve()], log) as app:
                run(app, log, port_file, args)
    except (OSError, ValueError, RuntimeError, subprocess.SubprocessError) as exc:
        parser.exit(1, f"{exc}\nTrame log: {log}\nKWin log: {wm_log}\n")


if __name__ == "__main__":
    main()
