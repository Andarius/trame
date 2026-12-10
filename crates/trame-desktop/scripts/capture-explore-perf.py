import argparse
import json
import os
import shutil
import subprocess
import time
from pathlib import Path
from typing import cast

import capture
from capture import ROOT, SHOTS, running, wait_for_wm
from capture_m1b import GalleryDriver
from capture_perf import Log, Mark, now, split, summary
from capture_workspace import SIZE, Api, open_api, seeded_board, settled_bounds, settled_image, wait_for

OUT = ROOT / ".scratch" / "parity-explore-perf"
TYPED = "review"


# Seeding

def survey(source: Path, limit: int) -> list[tuple[Path, Path]]:
    """Self-contained HTML reports under `source/<project>/.scratch`, newest first, as (file, relative path)."""
    found: list[tuple[float, Path, Path]] = []
    for project in sorted(p for p in source.iterdir() if p.is_dir() and not p.name.startswith(".")):
        for scratch in (project / ".scratch", *project.glob("*/.scratch")):
            if not scratch.is_dir():
                continue
            for path in scratch.glob("*.html"):
                found.append((path.stat().st_mtime, path, path.relative_to(source)))
            for path in scratch.glob("*/*.html"):
                if "node_modules" not in path.parts:
                    found.append((path.stat().st_mtime, path, path.relative_to(source)))
    found = [f for f in found if f[1].is_file() and f[1].stat().st_size <= 4 << 20]
    found.sort(key=lambda f: -f[0])
    return [(path, rel) for _, path, rel in found[:limit]]


def seed(api: Api, local: Path, source: Path, files: int, published: int) -> dict[str, object]:
    root = local / "reports"
    chosen = survey(source, files)
    for path, rel in chosen:
        target = root / rel
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(path, target)
    api("/api/settings", {"reportPaths": [str(root)]})
    small = [path for path, _ in chosen if path.stat().st_size <= 1 << 20]
    for path in small[:published]:
        api("/api/reports", {"title": path.stem.replace("-", " "), "html": path.read_text(errors="replace")})
    hits = cast(list[dict[str, str]], api("/api/report-files?force=1"))
    reports = cast(list[dict[str, str]], api("/api/reports"))
    sizes = sorted(Path(h["path"]).stat().st_size for h in hits)
    return {"root": str(root), "files": len(hits), "published": len(reports),
            "file_p50_kb": round(sizes[len(sizes) // 2] / 1024, 1) if sizes else 0,
            "hits": [h["path"] for h in hits]}


# GPUI

def run_gpui(app: subprocess.Popen[bytes], log_path: Path, local: Path, args: argparse.Namespace) -> dict[str, object]:
    bounds = settled_bounds(app)
    driver = GalleryDriver(log_path, bounds[:2], SHOTS, capture.snapshot)
    log = Log(log_path)
    result: dict[str, object] = {}
    try:
        origin, api = open_api(app, local / "demo/port.json")
        wait_for(app, "seeded demo", lambda: seeded_board(api))
        data = seed(api, local, args.reports_from, args.files, args.published)
        hits = cast(list[str], data.pop("hits"))
        result["data"] = data
        print("data", json.dumps(data), flush=True)
        (OUT / "origin").write_text(origin)

        def center(name: str) -> tuple[float, float]:
            log.wait(lambda: name in log.bounds, name)
            x, y, w, h = log.bounds[name]
            return x + w / 2, y + h / 2

        def click(name: str) -> tuple[float, int]:
            driver.move(*center(name))
            time.sleep(args.dwell / 1000)
            log.poll()
            line, t = log.lines, now()
            driver.button(1, True)
            driver.button(1, False)
            return t, line

        def reveal(name: str, margin: float = 40) -> None:
            """Wheels the sidebar until `name` sits inside it; unmounted reports lie above, files below."""
            for step in range(600):
                box = log.bounds["explore-sidebar"]
                row = log.bounds.get(name)
                if row and box[1] + margin <= row[1] and row[1] + row[3] <= box[1] + box[3] - margin:
                    return
                driver.move(box[0] + box[2] / 2, box[1] + box[3] / 2)
                if row:
                    button = 5 if row[1] > box[1] + box[3] / 2 else 4
                else:
                    button = 4 if name.startswith("explore-report-") or step >= 300 else 5
                driver.button(button, True)
                driver.button(button, False)
                time.sleep(0.08)
                log.poll()
            raise RuntimeError(f"Could not scroll {name} into view")

        def shot(name: str) -> None:
            log.quiet(0.5)
            path = OUT / f"gpui{args.suffix}-{name}.png"
            settled_image(app, bounds).save(path)
            print(path, flush=True)

        reports = cast(list[dict[str, str]], api("/api/reports"))
        top_row = f"explore-report-{reports[0]['id']}"

        def listed(t: float, line: int) -> float | None:
            """The first frame showing the top row once the scanned files reached JS."""
            scan = next((m for m in log.since(t) if m.kind == "fetch" and m.fields.get("path") == "/api/report-files"),
                        None)
            turn = scan and next((m for m in log.since(scan.t) if m.kind == "turn"
                                  and m.fields.get("ev") == "__trameIoEvent" and m.num("in") >= scan.num("bytes")), None)
            if not turn:
                return None
            frame = next((m for m in log.since(turn.t) if m.kind == "frame"), None)
            painted = log.painted(top_row, line)
            return max(frame.t, painted) if frame and painted else None

        log.wait(lambda: "rail-explore" in log.bounds, "rail")
        log.quiet(1.5)
        if args.web_only:
            names = [f"explore-report-{r['id']}" for r in reports[1:1 + args.picks // 2]]
            step = max(1, len(hits) // (args.picks - len(names)))
            names += [f"explore-file-{hits[i]}" for i in range(1, len(hits), step)][:args.picks - len(names)]
            web(args, origin, hits, [top_row, *names])
            return result
        phases = set(args.phases.split(","))
        # Opening Explore: click to the first frame that shows the newest file.
        for label in ("open_cold", "open_warm"):
            api("/api/report-files")
            t, line = click("rail-explore")
            painted = cast(float, log.wait(lambda: listed(t, line), "file list"))
            log.quiet()
            result[label] = {"ms": round(painted - t, 1), **split(log, t, painted)}
            print(label, json.dumps(result[label]), flush=True)
            if label == "open_cold":
                click("rail-sessions")
                log.quiet(1.0)
        # wait for the auto-selected first report's preview
        log.wait(lambda: any(m.kind == "webview_first_paint" for m in log.marks), "first preview", 40)
        log.quiet(1.0)
        shot("open")

        def pick(name: str) -> dict[str, object]:
            reveal(name)
            log.quiet(0.5)
            t, line = click(name)
            first = cast(Mark, log.wait(
                lambda: next((m for m in log.since(t) if m.kind == "webview_first_paint"), None), "preview", 40))
            log.quiet(0.8)
            marks = list(log.since(t))
            stamp = {m.kind: m.t for m in reversed(marks) if m.t <= first.t}
            load = next((m for m in marks if m.kind == "webview_load"), None)
            frame = next((m for m in marks if m.kind == "webview_frame"), None)
            out: dict[str, object] = {"ms": round(first.t - t, 1), **split(log, t, first.t)}
            if load:
                out["html_bytes"] = int(load.num("html"))
                out["to_load_ms"] = round(load.t - t, 1)
                out["helper_load_ms"] = round(stamp.get("helper_load", load.t) - load.t, 1)
                out["webkit_ready_ms"] = round(stamp.get("helper_ready", load.t) - stamp.get("helper_load", load.t), 1)
                out["snapshot_ms"] = round(stamp.get("helper_frame_sent", load.t) - stamp.get("helper_ready", load.t), 1)
            if frame:
                out["frame_size"] = frame.fields.get("size")
                out["upload_paint_ms"] = round(first.t - frame.t, 1)
            later = [m for m in marks if m.kind == "webview_frame" and m.t > first.t]
            out["later_frames"] = len(later)
            return out

        # Switching between published reports and files spread over the list
        names = [f"explore-report-{r['id']}" for r in reports[1:1 + args.picks // 2]]
        step = max(1, len(hits) // (args.picks - len(names)))
        names += [f"explore-file-{hits[i]}" for i in range(1, len(hits), step)][:args.picks - len(names)]
        picks = []
        for name in names if "pick" in phases else []:
            picks.append({"target": name.split("-", 2)[1], **pick(name)})
            print("pick", json.dumps(picks[-1]), flush=True)
            if len(picks) == len(names) // 2 + 1:
                shot("files")
        result["pick"] = {"ms": summary([cast(float, p["ms"]) for p in picks]), "runs": picks}
        print("pick", json.dumps(result["pick"]["ms"]), flush=True)
        # Switching back to reports already shown once
        back = []
        for name in [names[0], names[len(names) // 2]] * 2 if "pick" in phases else []:
            back.append({"target": name.split("-", 2)[1], **pick(name)})
        result["switch"] = {"ms": summary([cast(float, p["ms"]) for p in back]), "runs": back}
        print("switch", json.dumps(result["switch"]["ms"]), flush=True)

        # Typing in the search
        reveal("explore-search", 0)
        log.quiet(0.5)
        driver.move(*center("explore-search"))
        driver.button(1, True)
        driver.button(1, False)
        log.quiet()
        keys = []
        for _ in range(args.rounds if "type" in phases else 0):
            for letter in TYPED:
                keys.append(typed(driver, log, letter))
            for _ in TYPED:
                keys.append(typed(driver, log, "BackSpace"))
        result["type"] = {"ms": summary([cast(float, k["ms"]) for k in keys]), "runs": keys}
        print("type", json.dumps(result["type"]["ms"]), flush=True)

        # Scrolling the list
        sidebar = center("explore-sidebar")
        driver.move(*sidebar)
        log.quiet()
        start = now()
        for step in range(args.scroll_steps if "scroll" in phases else 0):
            driver.button(5 if step < args.scroll_steps // 2 else 4, True)
            driver.button(5 if step < args.scroll_steps // 2 else 4, False)
            time.sleep(0.05)
        log.quiet()
        frames = [m for m in log.since(start) if m.kind == "frame"]
        result["scroll"] = {**split(log, start, now()),
                            "frame_ms": summary([m.num("total_ms") for m in frames]),
                            "layout_ms": summary([m.num("layout_ms") for m in frames]),
                            "build_ms": summary([m.num("build_ms") for m in frames])}
        print("scroll", json.dumps(result["scroll"]), flush=True)
        # Hovering rows: every hover change re-renders the window
        start = now()
        x, y = sidebar
        for step in range(20 if "hover" in phases else 0):
            driver.move(x, 120 + step * 28)
            time.sleep(0.05)
        log.quiet()
        frames = [m for m in log.since(start) if m.kind == "frame"]
        result["hover"] = {"frame_ms": summary([m.num("total_ms") for m in frames]),
                           "layout_ms": summary([m.num("layout_ms") for m in frames]),
                           "prepaint_ms": summary([m.num("prepaint_ms") for m in frames]),
                           "build_ms": summary([m.num("build_ms") for m in frames]),
                           "nodes": int(max((m.num("nodes") for m in frames), default=0))}
        print("hover", json.dumps(result["hover"]), flush=True)
        if args.reference:
            # leave Explore so the idle app doesn't compete with Chromium
            click("rail-sessions")
            log.quiet()
            web(args, origin, hits, [top_row, *names])
    finally:
        driver.close()
    return result


def web(args: argparse.Namespace, origin: str, hits: list[str], names: list[str]) -> None:
    subprocess.run(["node", ROOT / "scripts/capture-explore-perf-reference.mjs", args.reference, origin,
                    OUT / f"web{args.suffix}.json", json.dumps({"first": hits[0], "top": names[0], "picks": names[1:]}),
                    TYPED],
                   check=True, timeout=300)


def typed(driver: GalleryDriver, log: Log, key: str) -> dict[str, object]:
    """Key press to the first frame painted after the last commit it caused."""
    log.poll()
    t = now()
    driver.key(key, settle=0)
    log.quiet(0.4)
    marks = list(log.since(t))
    commits = [m for m in marks if m.kind == "turn" and m.num("ops") > 0]
    last = commits[-1].t if commits else t
    frame = next((m for m in marks if m.kind == "frame" and m.t >= last), None)
    end = frame.t if frame else last
    return {"key": key, "ms": round(end - t, 1), **split(log, t, end)}


def main() -> None:
    parser = argparse.ArgumentParser(description="Measure Explore against the v0.38.0 web reference.")
    target = ROOT / os.environ.get("CARGO_TARGET_DIR", "target")
    parser.add_argument("--binary", type=Path, default=target / "release" / "trame-desktop")
    parser.add_argument("--reference", type=Path, metavar="APP_WEB", help="Built web app directory to compare")
    parser.add_argument("--reports-from", type=Path, default=Path.home() / "Projects",
                        help="Copy <project>/.scratch HTML reports from here (read-only)")
    parser.add_argument("--files", type=int, default=560)
    parser.add_argument("--published", type=int, default=80)
    parser.add_argument("--picks", type=int, default=8)
    parser.add_argument("--rounds", type=int, default=2)
    parser.add_argument("--scroll-steps", type=int, default=40)
    parser.add_argument("--label", default="run")
    parser.add_argument("--web-only", action="store_true", help="Seed, then measure only the web reference")
    parser.add_argument("--dwell", type=float, default=0, help="Milliseconds the pointer rests on a row before the click")
    parser.add_argument("--phases", default="open,pick,type,scroll,hover", help="Comma-separated GPUI phases")
    args = parser.parse_args()
    if [os.getenv(k) for k in ("TRAME_ISOLATED", "TRAME_DEMO", "TRACKER_PORT")] != ["1", "1", "0"]:
        parser.error("Launch through scripts/headless.sh --explore-perf")
    local = Path(os.environ["TRAME_LOCAL_DIR"])
    os.environ["TRAME_DESKTOP_TRACE_XTEST"] = "1"
    os.environ["TRAME_DESKTOP_TRACE_PERF"] = "1"
    if args.reference:
        args.reference = args.reference.resolve()
        os.environ["TRAME_WEB_DIR"] = str(args.reference / "dist")
    args.suffix = f"-{args.label}"
    OUT.mkdir(parents=True, exist_ok=True)
    SHOTS.mkdir(parents=True, exist_ok=True)
    (local / "gpui-preferences.json").write_text(
        json.dumps({"trame:native-appearance": json.dumps({"theme": "light", "scale": 1})}))
    log = OUT / f"gpui{args.suffix}.log"
    capture.WINDOW_TITLE = "Trame"
    capture.WINDOW_SIZE = SIZE
    capture.DISPLAY_SIZE = (1600, 1000)
    with running(["kwin_x11", "--replace"], OUT / "kwin.log") as wm:
        wait_for_wm(wm)
        with running([args.binary.resolve()], log) as app:
            result = run_gpui(app, log, local, args)
    (OUT / f"gpui{args.suffix}.json").write_text(json.dumps(result, indent=1))
    print(OUT / f"gpui{args.suffix}.json", flush=True)


if __name__ == "__main__":
    main()
