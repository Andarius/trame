import argparse
import os
import subprocess
import time
from pathlib import Path
from typing import TypedDict, cast

from PIL import ImageChops

import capture
from capture import ROOT, SHOTS, running, wait_for_wm
from capture_m1b import GalleryDriver
from capture_workspace import SIZE, Api, get_board, open_api, seeded_board, settled_bounds, settled_image, wait_for

# One demo page per look; together they cover the whole graph.ts grammar.
GRAPHS = {
    "plain": """\
web[Web app|SPA · REST] -> api[API|axum] : REST + SSE
api -> pg[PostgreSQL|queue · events]#good : NOTIFY
api ..> cache[Cache|Redis]#warn : optional
worker[Worker|tokio]#bad -> pg : poll #bad
pg -> mail[Mailer] : LISTEN #good
// a comment line
step Create: web>api, api>pg
  Alice submits the task.

  The API inserts it and NOTIFYs a worker.
  > What the console shows while it happens.
step Deliver: worker, pg -> mail
  The mailer sends the receipt.""",
    "workshop": """\
style workshop
group client[Clients|browsers · CLI]: web, cli
group core[Core|platform]#good: api, worker
group data[Data]#bad: pg, s3
web[Web app] -> api[API] : HTTPS
cli[tramecli]#warn ..> api : token
api -> worker[Worker|jobs] : enqueue
api -> pg[PostgreSQL|primary] : SQL
worker -> s3[Object store]#bad : upload #bad
step Ingest: web>api, api>pg
step Fan-out: api>worker, worker>s3""",
    "sketch": """\
style sketch
width 900
group ops[saas-ops|platform]#bad: sec, ci
dev[Developer|laptop] -> ci[CI runners]#warn : push
ci ..> registry[Registry|images] : option B #bad
sec[Secrets]#good -> ci : inject
registry -> ops : deploy #good
step Ship: dev>ci, ci>registry
  A push builds and signs the image.
  > The registry keeps every digest.""",
    "neon": """\
style neon
wide
edge[Edge|TLS]#good -> lb[Load balancer] : HTTPS
lb -> app1[App 1] : round robin
lb -> app2[App 2]
lb -> app3[App 3]#bad : drained #bad
app1 -> db[DB|primary]
app2 -> db
app3 ..> db : replica lag #warn
step Healthy: edge>lb, lb>app1, lb>app2
step Drain: app3, lb>app3""",
}


class Page(TypedDict):
    id: str
    title: str


def title_of(style: str) -> str:
    return f"Graph {style}"


def fixture(api: Api) -> dict[str, str]:
    pages = {}
    for style, source in GRAPHS.items():
        blocks = [
            {"id": "lead", "type": "text", "text": f"The {style} look."},
            {"id": "graph", "type": "text", "text": f"```graph\n{source}\n```"},
        ]
        pages[style] = cast(Page, api("/api/pages", {"title": title_of(style), "content": blocks}))["id"]
    return pages


def busy_board(api: Api) -> None:
    """Adds projects whose cards share repos, so the sessions graph has to untangle clusters."""
    repos = ["web", "api", "infra", "docs", "mobile", "billing", "search", "auth"]
    statuses = [s["key"] for s in cast(list[dict[str, object]], get_board(api)["statuses"]) if not s.get("terminal")]
    for p in range(6):
        project = cast(Page, api("/api/pages", {"title": f"Client {chr(65 + p)}", "kind": "project"}))["id"]
        for c in range(9):
            repo = repos[(p * 2 + c % 3) % len(repos)]
            title = f"{repo} — task {p}.{c}" if c % 4 else f"GEN-{100 + p * 10 + c} — ticket {p}.{c}"
            api("/api/sessions", {"title": title, "client_id": project, "branch": f"graph-{p}-{c}",
                                  "status": statuses[c % len(statuses)]})


def reference_capture(reference: Path | None, origin: str, *specs: str) -> None:
    if reference is not None:
        subprocess.run(["node", ROOT / "scripts/capture-graph-reference.mjs", reference, origin, SHOTS, *specs],
                       check=True, timeout=120)


def run(app: subprocess.Popen[bytes], log: Path, port_file: Path, reference: Path | None) -> None:
    bounds = settled_bounds(app)
    driver = GalleryDriver(log, bounds[:2], SHOTS, capture.snapshot)

    def save(name: str, marker: str | None = None) -> None:
        driver.move(1430, 890)
        image = settled_image(app, bounds)
        if image.size != SIZE:
            raise RuntimeError(f"Unexpected screenshot size: {image.size}")
        image.save(SHOTS / f"graph-{name}.png")
        if marker:
            x, y, w, h = driver.rects()[marker]
            image.crop((max(0, round(x) - 6), max(0, round(y) - 6), min(SIZE[0], round(x + w) + 6),
                        min(SIZE[1], round(y + h) + 6))).save(SHOTS / f"graph-{name}-crop.png")
        print(f"graph-{name}.png", flush=True)

    def wheel(direction: int, x: int, y: int) -> None:
        driver.move(x, y)
        driver.button(direction, True)
        driver.button(direction, False)
        time.sleep(0.05)

    def reveal_sidebar(name: str) -> None:
        for _ in range(80):
            rect = driver.rects().get(name)
            if rect and 120 < rect[1] + rect[3] / 2 < 860:
                return
            wheel(5 if not rect or rect[1] > 480 else 4, 160, 500)
        raise RuntimeError(f"Cannot reveal {name}")

    try:
        origin, api = open_api(app, port_file)
        wait_for(app, "seeded demo", lambda: seeded_board(api))
        pages = fixture(api)
        for style, page_id in pages.items():
            name = "page-tree-" + page_id
            wait_for(app, name, lambda: True if name in driver.rects() else None)
            reveal_sidebar(name)
            settled_image(app, bounds)
            driver.click(name)
            driver.wait(lambda: "graph-fence" in driver.rects() and "page-view-" + page_id in driver.rects(), style)
            time.sleep(1.5)  # the edge layer rasterizes off the main thread
            save(style, "graph-fence")
            steps = sorted(k for k in driver.rects() if k.startswith("graph-step-"))
            if len(steps) > 1:
                driver.click(steps[1])
                save(f"{style}-step2", "graph-fence")
        driver.click("rail-sessions")
        driver.click("tab-graph")
        driver.wait(lambda: "sessions-graph" in driver.rects(), "sessions graph")
        time.sleep(4)  # the layout animates to rest
        save("sessions")
        reference_capture(reference, origin, *[f"{style}={pid}={title_of(style)}" for style, pid in pages.items()],
                          "view=sessions")
        busy_board(api)
        count = len(get_board(api)["sessions"])
        wait_for(app, "busy board", lambda: True if f"debug: sessions_board {count}\n" in driver.logs() else None)
        driver.wait(lambda: "sessions-graph" in driver.rects(), "busy sessions graph")
        time.sleep(4)  # the layout animates to rest
        save("sessions-busy")
        reference_capture(reference, origin, "view=sessions-busy")
        # a press on the empty canvas pans the graph
        x, y, _, h = driver.rects()["sessions-graph"]
        driver.move(x + 20, y + h - 20)
        before = settled_image(app, bounds)
        driver.button(1, True)
        for step in range(1, 11):
            time.sleep(0.03)
            driver.move(x + 20 + step * 10, y + h - 20 - step * 6)
        time.sleep(0.5)
        panned = ImageChops.difference(before, settled_image(app, bounds)).getbbox()
        driver.button(1, False)
        if panned is None:
            raise RuntimeError("Dragging the sessions graph did not pan it")
    finally:
        driver.close()


def main() -> None:
    parser = argparse.ArgumentParser(description="Capture graph fences and the sessions graph via headless.sh --graph.")
    parser.add_argument("--reference", type=Path, help="Built upstream app/web directory for comparison")
    parser.add_argument("--binary", type=Path, default=ROOT.parents[1] / "target/release/trame-desktop")
    args = parser.parse_args()
    reference = args.reference.resolve() if args.reference else None
    if reference is not None:
        if not (reference / "dist/index.html").is_file():
            parser.error("The reference web UI must be built first")
        os.environ["TRAME_WEB_DIR"] = str(reference / "dist")
    if [os.getenv(k) for k in ("TRAME_ISOLATED", "TRAME_DEMO", "TRACKER_PORT")] != ["1", "1", "0"]:
        parser.error("Launch through scripts/headless.sh --graph")
    port_file = Path(os.environ["TRAME_LOCAL_DIR"]) / "demo/port.json"
    if port_file.exists():
        parser.error("Expected a fresh isolated database")
    os.environ.update(TRAME_DESKTOP_DISABLE_WEBVIEW="1")
    capture.WINDOW_TITLE = "Trame"
    capture.WINDOW_SIZE = SIZE
    capture.DISPLAY_SIZE = (1600, 1000)
    SHOTS.mkdir(parents=True, exist_ok=True)
    log = SHOTS / "graph.log"
    with running(["kwin_x11", "--replace"], SHOTS / "graph-kwin.log") as wm:
        wait_for_wm(wm)
        with running([args.binary.resolve()], log) as app:
            run(app, log, port_file, reference)


if __name__ == "__main__":
    main()
