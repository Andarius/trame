import argparse
import json
import os
import shutil
import socket
import socketserver
import subprocess
import threading
import time
from collections.abc import Callable, Sequence
from pathlib import Path
from typing import TypedDict, cast

from PIL import Image, ImageChops, ImageDraw

import capture
from capture import ROOT, SHOTS, Box, running, wait_for_wm
from capture_m1b import GalleryDriver
from capture_workspace import SIZE, Board, open_api, screenshot, seeded_board, settled_bounds, settled_image, wait_for
from plugin_fixtures import (
    AVATAR, CONTEXTS, MISSING_AVATAR, PLOTLY, avatar_png, cells_page, chart_page, cockpit_fixture, cockpit_pages,
    kubectl_shim, seed_remote,
)

OUT = ROOT / ".scratch" / "parity-plugins"
# plotly.js as the cells load it from jsdelivr, fetched once beforehand: the runs stay offline
PLOTLY_FILE = ROOT / ".scratch" / "fixtures" / "plotly.min.js"
COMPOSED = ("notebook-cells", "k8s", "cockpit")


class Manifest(TypedDict):
    id: str
    enabled: bool


def capture_plugins(binary: Path, bundle: Path, jupyter: str | None, reference: Path | None) -> None:
    root = Path(os.environ["TRAME_LOCAL_DIR"]) / "demo"
    port_file = root / "port.json"
    if port_file.exists() or [os.getenv(k) for k in ("TRAME_ISOLATED", "TRAME_DEMO", "TRACKER_PORT")] != ["1", "1", "0"]:
        raise RuntimeError("Launch through scripts/headless.sh --plugins with a fresh isolated demo")
    web = root / "plugins/web"
    web.mkdir(parents=True)
    shutil.copyfile(bundle, web / "plugins.js")
    if bundle.with_suffix(".css").is_file():
        shutil.copyfile(bundle.with_suffix(".css"), web / "plugins.css")
    books = root / "books"
    books.mkdir()
    cells = [
        {"id": "heading", "cell_type": "markdown", "metadata": {}, "source": ["# Release verification\n", "Compute the pass rate for the isolated test run."]},
        {"id": "rate", "cell_type": "code", "metadata": {}, "execution_count": None, "outputs": [],
         "source": ["checks = [True, True, False, True]\n", "print(f'{sum(checks)} of {len(checks)} checks passed')"]},
    ]
    (books / "Release checks.ipynb").write_text(json.dumps({
        "nbformat": 4, "nbformat_minor": 5, "metadata": {
            "kernelspec": {"name": "python3", "display_name": "Python 3", "language": "python"},
            "language_info": {"name": "python"},
        }, "cells": cells,
    }))
    os.environ.update(JUPYTER_RUNTIME_DIR=str(root / "jupyter-runtime"), JUPYTER_CONFIG_DIR=str(root / "jupyter-config"),
                      IPYTHONDIR=str(root / "ipython"), TRACKER_DEPLOYMENTS_FIXTURE="sample")
    if reference:
        os.environ["TRAME_WEB_DIR"] = str(reference / "dist")
    capture.WINDOW_TITLE = "Trame"
    capture.WINDOW_SIZE = SIZE
    capture.DISPLAY_SIZE = (1600, 1000)
    SHOTS.mkdir(parents=True, exist_ok=True)
    log = SHOTS / "m8.log"
    with running(["kwin_x11", "--replace"], SHOTS / "m8-kwin.log") as wm:
        wait_for_wm(wm)
        with running([binary], log) as app:
            origin, api = open_api(app, port_file)
            wait_for(app, "seeded demo", lambda: seeded_board(api))
            manifests = cast(list[Manifest], api("/api/plugins"))
            if not {"notebook", "deployments"}.issubset(p["id"] for p in manifests):
                raise RuntimeError("Expected the composed deployments backend")
            bounds = settled_bounds(app)
            driver = GalleryDriver(log, bounds[:2], SHOTS, capture.snapshot)

            def shown(name: str) -> bool:
                return wait_for(app, name, lambda: True if name in driver.rects() else None)

            def click(name: str) -> None:
                shown(name)
                driver.click(name)

            def save(name: str) -> None:
                driver.move(1340, 65)
                image = settled_image(app, bounds)
                if image.size != SIZE:
                    raise RuntimeError(f"Unexpected capture size {image.size}")
                image.save(SHOTS / f"m8-{name}.png")

            try:
                click("rail-settings")
                click("settings-nav-plugins")
                for p in manifests:
                    if p["id"] in {"deployments", "notebook"} and not p["enabled"]:
                        click("toggle-plugin-" + p["id"])
                        shown("rail-plugin-" + p["id"])
                save("plugins")
                api("/api/plugins/deployments/refresh", {})
                state = cast(dict[str, list[object]], api("/api/plugins/deployments/state"))
                if not state["items"]:
                    raise RuntimeError("The deployments sample has no rows")
                click("rail-plugin-deployments")
                shown("Deployments settings")
                save("external")
                click("Deployments settings")
                shown("toggle-plugin-deployments")
                print(f"deployments={len(state['items'])} settings opened through plugin sidebar", flush=True)
                if reference:
                    subprocess.run(["node", ROOT / "scripts/capture-plugin-reference.mjs", reference, origin, SHOTS], check=True, timeout=80)

                if jupyter:
                    api("/api/plugins/notebook/settings", {"command": jupyter, "rootDir": str(books)})
                click("rail-plugin-notebook")
                shown("notebook-start")
                if jupyter:
                    click("notebook-start")
                    click("notebook-paths")
                    click("notebook-path-0")
                    click("notebook-run-1")
                    shown("notebook-output-1")
                    wait_for(app, "Python cell output", lambda: True if "3 of 4 checks passed" in driver.logs() else None)
                save("notebook")
                if jupyter:
                    click("notebook-stop")
                    shown("notebook-start")
                print(f"notebook={'executed Python cell' if jupyter else 'server state'}", flush=True)
            finally:
                driver.close()


ICON_CDN = "cdn.simpleicons.org"


class IconProxy(socketserver.ThreadingTCPServer):
    """A CONNECT proxy that reaches the public icon CDN the k8s plugin draws logos from, and nothing else."""

    daemon_threads = True

    def __init__(self) -> None:
        super().__init__(("127.0.0.1", 0), IconTunnel)
        threading.Thread(target=self.serve_forever, daemon=True).start()
        self.url = f"http://127.0.0.1:{self.server_address[1]}"


class IconTunnel(socketserver.StreamRequestHandler):
    def handle(self) -> None:
        request = self.rfile.readline(1024).split()
        while self.rfile.readline(1024) not in (b"\r\n", b"\n", b""):
            pass
        if request[:2] != [b"CONNECT", f"{ICON_CDN}:443".encode()]:
            self.wfile.write(b"HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n")
            return
        with socket.create_connection((ICON_CDN, 443), timeout=15) as upstream:
            self.wfile.write(b"HTTP/1.1 200 Connection established\r\n\r\n")
            self.wfile.flush()
            back = threading.Thread(target=relay, args=(upstream, self.connection), daemon=True)
            back.start()
            relay(self.connection, upstream)
            back.join(timeout=15)


def relay(source: socket.socket, sink: socket.socket) -> None:
    try:
        while data := source.recv(65536):
            sink.sendall(data)
        sink.shutdown(socket.SHUT_WR)
    except OSError:
        pass


K8S_VIEWS = {
    "Columns": "One column per cluster",
    "Infra": "Cluster → namespace → workload; distance grows with time since rollout",
    "Apps": "Apps shared across clusters; yellow = version differs from the latest rollout",
    "Traffic": "Hosts → workloads → what their env points at",
    "Capacity": "Cluster → node → pod; loose red pods are unscheduled",
}


def k8s_switches(driver: GalleryDriver, bounds: Box, shown: Callable[[str], None]) -> None:
    """Time each k8s view switch: the click to the screen's first change, and to the graph laid out (at most 30 s)."""
    shown("rail-plugin-k8s")
    time.sleep(3)
    times: dict[str, list[tuple[int, int]]] = {}
    for _ in range(2):
        # from Columns, where the panel opens
        for label, title in list(K8S_VIEWS.items())[1:] + [("Columns", K8S_VIEWS["Columns"])]:
            shown(title)
            previous = screenshot(bounds)
            start = time.monotonic()
            driver.click(title)
            while ImageChops.difference(previous, screenshot(bounds)).getbbox() is None and time.monotonic() - start < 30:
                time.sleep(0.01)
            first = time.monotonic()
            # a fresh layout shows "Laying out…" from the frame after the switch until it is drawn
            while label != "Columns" and "k8s-graph-settling" not in driver.rects() and time.monotonic() - first < 1:
                time.sleep(0.02)
            while "k8s-graph-settling" in driver.rects() and time.monotonic() - start < 30:
                time.sleep(0.05)
            times.setdefault(label, []).append((round((first - start) * 1000), round((time.monotonic() - start) * 1000)))
            time.sleep(1)
    print("k8s switches ms (first change, laid out) " + json.dumps(times), flush=True)


def k8s_drag(driver: GalleryDriver, bounds: Box, shown: Callable[[str], None]) -> None:
    """Drag an Infra node, then the empty canvas: the node must follow the pointer and the canvas must pan."""
    for name in ("rail-plugin-k8s", K8S_VIEWS["Infra"]):
        shown(name)
        driver.click(name)
    time.sleep(6)  # laid out and at rest

    def grab(start: tuple[int, int], by: tuple[int, int]) -> tuple[Image.Image, Image.Image]:
        driver.move(5, 5)
        time.sleep(0.5)
        before = screenshot(bounds).convert("RGB")
        driver.move(*start)
        time.sleep(0.1)
        driver.button(1, True)
        for step in range(1, 13):
            time.sleep(0.03)
            driver.move(start[0] + by[0] * step / 12, start[1] + by[1] * step / 12)
        time.sleep(1.0)
        held = screenshot(bounds).convert("RGB")
        driver.button(1, False)
        time.sleep(0.5)
        return before, held

    image = screenshot(bounds).convert("RGB")
    saturation = image.convert("HSV").getchannel("S").load()
    if saturation is None:
        raise RuntimeError("Cannot read the k8s graph's pixels")
    w, h = image.size
    # a node: the centre of a 7×7 patch that is all colour, in the graph area
    node = max(((x, y) for x in range(320, w - 40, 3) for y in range(160, h - 40, 3)),
               key=lambda p: min(saturation[p[0] + dx, p[1] + dy] for dx in (-3, 0, 3) for dy in (-3, 0, 3)))
    by = (120, 80)
    before, held = grab(node, by)
    before.save(OUT / "k8s-drag-before.png")
    held.save(OUT / "k8s-drag-node.png")
    colour, landed = before.getpixel(node), held.getpixel((node[0] + by[0], node[1] + by[1]))
    print(f"k8s drag node at {node} {colour} → {landed}", flush=True)
    if max(abs(a - b) for a, b in zip(cast(tuple[int, ...], colour), cast(tuple[int, ...], landed))) > 40:
        raise RuntimeError("The dragged k8s node did not follow the pointer")
    # the canvas: a corner far from the graph's centre
    before, held = grab((340, h - 60), (100, -60))
    held.save(OUT / "k8s-drag-pan.png")
    if ImageChops.difference(before, held).getbbox() is None:
        raise RuntimeError("Dragging the k8s canvas did not pan it")


def isolate(home: Path, fixtures: Path | None, proxy: str | None = None) -> Path:
    """No kubeconfig, credentials or network for the plugins: a fresh HOME, a fixture kubectl and a dead proxy
    (or one that reaches the icon CDN only)."""
    home.mkdir(parents=True, exist_ok=True)
    shim = kubectl_shim(home)
    for key in ("KUBECONFIG", "GITHUB_TOKEN", "GH_TOKEN", "SUPABASE_ACCESS_TOKEN"):
        os.environ.pop(key, None)
    dead = proxy or "http://127.0.0.1:9"
    os.environ.update(HOME=str(home), PATH=f"{shim.parent}:{os.environ['PATH']}", HTTP_PROXY=dead, HTTPS_PROXY=dead,
                      ALL_PROXY=dead, http_proxy=dead, https_proxy=dead, all_proxy=dead,
                      NO_PROXY="127.0.0.1,localhost,::1", no_proxy="127.0.0.1,localhost,::1")
    cockpit = fixtures / "Getsoren__trame-cockpit/fixture.sample.json" if fixtures else None
    if cockpit and cockpit.is_file():
        os.environ["TRACKER_COCKPIT_FIXTURE"] = str(cockpit_fixture(cockpit, home / "cockpit-fixture.json"))
    return shim


def pair(theme: str, name: str) -> None:
    """Native left, web right, a caption above each."""
    native, web = OUT / f"{name}-{theme}.png", OUT / f"{name}-{theme}-ref.png"
    images = [Image.open(p).convert("RGB") if p.exists() else Image.new("RGB", SIZE, "#888") for p in (native, web)]
    sheet = Image.new("RGB", (SIZE[0] * 2 + 16, SIZE[1] + 28), "#202020")
    draw = ImageDraw.Draw(sheet)
    for i, (image, label) in enumerate(zip(images, ("native", "web v0.38.0"), strict=True)):
        x = i * (SIZE[0] + 16)
        sheet.paste(image.resize(SIZE), (x, 28))
        draw.text((x + 8, 8), f"{label} · {theme} · {name}", fill="#fff")
    sheet.save(OUT / f"side-{name}-{theme}.png")


def typing_latency(app: subprocess.Popen[bytes], driver: GalleryDriver, page: str) -> None:
    """Keypress to visible glyph in a cell's native editor, as capture-editing.py measures the page editor."""
    import math
    import statistics

    from PIL import ImageChops, ImageGrab

    driver.click("rail-sessions")
    driver.click(f"page-tree-{page}")
    field = "cell-editor-cell-def"
    wait_for(app, field, lambda: True if field in driver.rects() else None)
    driver.click(field)
    driver.key("End", "Control_L")
    time.sleep(0.5)
    x, y, w, h = driver.rects()[field]
    ox, oy = driver.origin
    box = (round(ox + x), round(oy + y), round(ox + x + w), round(oy + y + h))
    def read():
        return ImageGrab.grab(bbox=box, xdisplay=os.environ["DISPLAY"])
    latency: list[float] = []
    for _ in range(60):
        before = read()
        start = time.perf_counter()
        driver.key("r", settle=0)
        while True:
            delta = ImageChops.difference(before, read()).getbbox()
            if delta and delta[2] - delta[0] >= 3:
                break
            if time.perf_counter() - start > 3:
                raise RuntimeError(f"No painted glyph for key {len(latency) + 1}")
            time.sleep(0.001)
        latency.append((time.perf_counter() - start) * 1000)
    p95 = sorted(latency)[math.ceil(0.95 * len(latency)) - 1]
    print(f"cell_keypress_to_visible_glyph n=60 median_ms={statistics.median(latency):.2f} p95_ms={p95:.2f}", flush=True)


def cells_editing(app: subprocess.Popen[bytes], driver: GalleryDriver, page: str, save: Callable[[str], None]) -> None:
    """Multiple carets and the search panel in a cell's native editor: Alt+click, Ctrl+Alt+Down, Ctrl+D, Ctrl+F."""
    ctrl, alt, shift = "Control_L", "Alt_L", "Shift_L"
    driver.click("rail-sessions")
    driver.click(f"page-tree-{page}")
    field = "cell-editor-cell-def"
    wait_for(app, field, lambda: True if field in driver.rects() else None)
    driver.click(field)
    time.sleep(0.4)
    row = 19.5

    def at(line: int, column: int) -> tuple[float, float]:
        x, y, _, _ = driver.rects()[field]
        return x + 8 + column * 7.2, y + 6 + (line - 0.5) * row

    # carets on the last line, then up two lines with Ctrl+Alt+Up
    driver.key("End", ctrl)
    driver.key("Up", ctrl, alt)
    driver.key("Up", ctrl, alt)
    time.sleep(0.5)
    save("cells-carets")
    driver.key("x")
    driver.key("y")
    time.sleep(0.5)
    save("cells-typed")
    driver.key("Escape")
    driver.key("BackSpace")
    driver.key("BackSpace")
    time.sleep(0.3)
    # Alt+click adds a caret where it lands
    driver.click_at(*at(4, 4))
    driver.click_at(*at(2, 4), alt)
    time.sleep(0.5)
    save("cells-alt-click")
    driver.key("Escape")
    # Ctrl+D selects the word, then its next occurrence
    driver.click_at(*at(4, 8))
    driver.key("d", ctrl)
    driver.key("d", ctrl)
    time.sleep(0.5)
    save("cells-occurrences")
    for letter in "ok":
        driver.key(letter)
    time.sleep(0.5)
    save("cells-occurrences-typed")
    driver.key("f", ctrl)
    time.sleep(0.5)
    for letter in "rate":
        driver.key(letter)
    time.sleep(0.6)
    save("cells-search")
    driver.key("Return")
    driver.key("Return")
    time.sleep(0.5)
    save("cells-search-next")
    driver.key("Escape")
    time.sleep(0.3)


def capture_composed(binary: Path, reference: Path | None, theme: str, fixtures: Path | None, only: set[str],
                     logos: bool = False, switch: bool = False, drag: bool = False, packages: Sequence[Path] = ()) -> None:
    """The user's plugins on offline fixtures, native then web: composed into `binary`, or `packages` it runs as programs."""
    local = Path(os.environ["TRAME_LOCAL_DIR"])
    root = local / "demo"
    port_file = root / "port.json"
    if port_file.exists() or [os.getenv(k) for k in ("TRAME_ISOLATED", "TRAME_DEMO", "TRACKER_PORT")] != ["1", "1", "0"]:
        raise RuntimeError("Launch through scripts/headless.sh --plugins with a fresh isolated demo")
    expected = {json.loads((p / "plugin.json").read_text())["id"]: p for p in packages} or dict.fromkeys(COMPOSED)
    for plugin, package in expected.items():
        if package:
            shutil.copytree(package, root / "plugins/native" / plugin)
    shim = isolate(Path(os.environ["XDG_STATE_HOME"]).parent / "home", fixtures, IconProxy().url if logos else None)
    (local / "gpui-preferences.json").write_text(json.dumps({"trame:native-appearance": json.dumps({"theme": theme, "scale": 1})}))
    if reference:
        os.environ["TRAME_WEB_DIR"] = str(reference / "dist")
    # the network the cells and Cockpit would reach, answered from the disk cache and the web reference's routes
    remote = {AVATAR: avatar_png()}
    if PLOTLY_FILE.is_file():
        remote[PLOTLY] = PLOTLY_FILE.read_bytes()
    seed_remote(Path(os.environ["XDG_CACHE_HOME"]), remote)
    served = OUT / "remote"
    served.mkdir(parents=True, exist_ok=True)
    routes = {}
    for url, body in remote.items():
        (served / url.rsplit("/", 1)[-1]).write_bytes(body)
        routes[url] = str(served / url.rsplit("/", 1)[-1])
    capture.WINDOW_TITLE = "Trame"
    capture.WINDOW_SIZE = SIZE
    capture.DISPLAY_SIZE = (1600, 1000)
    SHOTS.mkdir(parents=True, exist_ok=True)
    OUT.mkdir(parents=True, exist_ok=True)
    log = SHOTS / "plugins.log"
    with running(["kwin_x11", "--replace"], SHOTS / "plugins-kwin.log") as wm:
        wait_for_wm(wm)
        with running([binary], log) as app:
            origin, api = open_api(app, port_file)
            board = cast(Board, wait_for(app, "seeded demo", lambda: seeded_board(api)))
            manifests = cast(list[Manifest], api("/api/plugins"))
            missing = expected.keys() - {p["id"] for p in manifests}
            if missing:
                raise RuntimeError(f"Trame lacks the plugins {sorted(missing)}")
            card = next(s for s in board["sessions"] if s["specs_page_id"])
            cells = cells_page(api)
            charts = chart_page(api)
            filed = cockpit_pages(api, cast(str, card["specs_page_id"]))
            api("/api/plugins/k8s/settings", {"contexts": CONTEXTS, "kubectl": str(shim), "autoLogos": logos})
            api("/api/plugins/cockpit/settings", {"baseUrl": "https://cockpit.example.test"})
            bounds = settled_bounds(app)
            driver = GalleryDriver(log, bounds[:2], SHOTS, capture.snapshot)

            def shown(name: str) -> None:
                wait_for(app, name, lambda: True if name in driver.rects() else None)

            def click(name: str) -> None:
                if name.startswith("card:"):
                    # the card's title row opens the drawer (its centre hits the story chip), then the full view
                    tile = "session-card-" + name[5:]
                    shown(tile)
                    time.sleep(1.0)
                    x, y, _, _ = driver.rects()[tile]
                    driver.move(x + 40, y + 14)
                    driver.button(1, True)
                    driver.button(1, False)
                    click("drawer-expand")
                    return
                shown(name)
                driver.click(name)
                time.sleep(0.3)

            def save(name: str) -> None:
                time.sleep(1.2)
                driver.move(5, 5)
                image = settled_image(app, bounds)
                if image.size != SIZE:
                    raise RuntimeError(f"Unexpected capture size {image.size}")
                image.save(OUT / f"{name}-{theme}.png")
                print(OUT / f"{name}-{theme}.png", flush=True)

            # (name, web query, web ready text, web clicks by text)
            plan: list[tuple[str, str, str, list[str]]] = []
            try:
                click("rail-settings")
                click("settings-nav-plugins")
                for p in manifests:
                    if p["id"] in expected and not p["enabled"]:
                        click("toggle-plugin-" + p["id"])
                for panel in ("k8s", "cockpit"):
                    shown("rail-plugin-" + panel)
                api("/api/plugins/cockpit/refresh", {})
                api("/api/plugins/k8s/refresh", {})
                infra = "Cluster → namespace → workload; distance grows with time since rollout"
                columns = "One column per cluster"
                scenes = [
                    ("plugins", ["settings-nav-plugins"], "view=settings&section=plugins", "Plugins", []),
                    ("k8s-settings", ["settings-nav-plugins", "plugin-settings-k8s"], "view=settings&section=plugin:k8s", "Kubernetes", []),
                    ("cockpit-settings", ["settings-nav-plugins", "plugin-settings-cockpit"], "view=settings&section=plugin:cockpit", "Cockpit", []),
                    ("cells-settings", ["settings-nav-plugins", "plugin-settings-notebook-cells"],
                     "view=settings&section=plugin:notebook-cells", "Notebook cells", []),
                    ("k8s", ["rail-plugin-k8s"], "plugin=k8s", "demo-eu", []),
                    ("k8s-infra", ["rail-plugin-k8s", infra], "plugin=k8s", "demo-eu", ["Infra"]),
                    ("cockpit", ["rail-plugin-k8s", columns, "rail-plugin-cockpit"], "plugin=cockpit", "GEN-7015", []),
                    ("cells-page", ["rail-sessions", f"page-tree-{cells}"], f"page={cells}", "3 of 4 checks passed", []),
                    ("cells-chart", ["rail-sessions", f"page-tree-{charts}"], f"page={charts}", "rate", []),
                    ("cells-fold", ["rail-sessions", f"page-tree-{charts}", "Fold line"], f"page={charts}", "rate", ["title:Fold line"]),
                    ("cockpit-page", ["rail-sessions", f"page-tree-{filed}"], f"page={filed}", "Open in Cockpit", []),
                    ("cockpit-card", ["rail-sessions", f"card:{card['id']}"], f"card={card['id']}", "GEN-7020", []),
                ]
                for name, steps, query, ready, clicks in scenes:
                    if only and name not in only:
                        continue
                    for step in steps:
                        click(step)
                    save(name)
                    plan.append((name, query, ready, clicks))
                if switch:
                    k8s_switches(driver, bounds, shown)
                if drag:
                    k8s_drag(driver, bounds, shown)
                if reference:
                    subprocess.run(["node", ROOT / "scripts/capture-plugins-reference.mjs", reference, origin, theme, OUT, json.dumps(plan),
                                    json.dumps(routes)], check=True, timeout=240)
                    for name, *_ in plan:
                        pair(theme, name)
                if not only or "cells-editing" in only:
                    cells_editing(app, driver, charts, save)
                if not only or "cells-typing" in only:
                    typing_latency(app, driver, charts)
            finally:
                driver.close()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description="Capture composed plugin frontends natively and in the same-backend web reference.")
    parser.add_argument("--binary", type=Path, required=True)
    parser.add_argument("--bundle", type=Path, help="A served plugins bundle: captures the Deployments sample instead")
    parser.add_argument("--jupyter", default=shutil.which("jupyter-lab"))
    parser.add_argument("--reference", type=Path, help="The web app built with the same plugins (app/web)")
    parser.add_argument("--theme", choices=("light", "dark"), default="light")
    parser.add_argument("--fixtures", type=Path, help="The composed plugin checkouts (STAGE/plugins), for the Cockpit fixture")
    parser.add_argument("--packages", type=Path, nargs="+", default=[], help="Plugin packages (scripts/package-plugin.ts) to run as programs")
    parser.add_argument("--only", default="", help="Comma-separated scene names")
    parser.add_argument("--logos", action="store_true", help="Draw the k8s workload logos (reaches the public icon CDN only)")
    parser.add_argument("--k8s-switch", action="store_true", help="Time the switches between the k8s views (TRAME_K8S_SNAPSHOT sets the scale)")
    parser.add_argument("--k8s-drag", action="store_true", help="Drag a k8s Infra node and the canvas")
    args = parser.parse_args()
    reference = args.reference.resolve() if args.reference else None
    if args.bundle:
        capture_plugins(args.binary.resolve(), args.bundle.resolve(), args.jupyter, reference)
    else:
        capture_composed(args.binary.resolve(), reference, args.theme, args.fixtures.resolve() if args.fixtures else None,
                         {n for n in args.only.split(",") if n}, args.logos, args.k8s_switch, args.k8s_drag, args.packages)
