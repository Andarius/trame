import argparse
import itertools
import json
import os
import re
import time
from collections.abc import Callable
from contextlib import suppress
from dataclasses import asdict
from pathlib import Path
from typing import Any
from urllib.parse import urlencode

from PIL import Image, ImageChops

import compare_gpui
from compare_gpui import TRACE_BOUNDS, open_page, trace_bounds
from compare_measure import (
    BUNDLE_DIGEST, CLIENT_SIZE, TARGET_TITLE, Pixels, isolation, open_api, save, seeded, wait_for,
)
from compare_namespace import namespace_attestation
from harness import AppRun, Controls, Rect, Session
from provenance import binary_digest


IDLE_SECONDS = 2
WAKE_TITLE = "Wayland Wake Verification"
Api = Callable[..., Any]


def frame_targets(app: AppRun) -> dict[str, list[float]]:
    frames = TRACE_BOUNDS.findall(app.log.read_text(errors="replace"))
    return json.loads(frames[-1]) if frames else {}


def read_rect(pixels: Pixels, rect: Rect) -> Image.Image:
    return pixels.read((rect.x, rect.y, rect.width, rect.height))


def difference(before: Image.Image, after: Image.Image, threshold: int = 24) -> Image.Image:
    return ImageChops.difference(before, after).convert("L").point(lambda value: 255 if value > threshold else 0)


def evidence(output: Path, name: str, before: Image.Image, after: Image.Image, started: float) -> dict:
    observed_ms = round((time.monotonic() - started) * 1000, 2)
    before.save(output / f"{name}-before.png")
    after.save(output / f"{name}-after.png")
    return {"observed_ms": observed_ms, "changed_pixels": difference(before, after).histogram()[255]}


def check_board(app: AppRun, pixels: Pixels, api: Api, card: dict, output: Path) -> dict:
    card_name = f"session-card-{card['id']}"
    card_rect = trace_bounds(app, card_name)
    title_rect = Rect(card_rect.x + 6, card_rect.y + 6, min(140, card_rect.width - 12), 20)
    baseline = wait_for(app, "painted board title", lambda: compare_gpui.crop_with_text(
        pixels, (title_rect.x, title_rect.y, title_rect.width, title_rect.height),
    ))
    time.sleep(IDLE_SECONDS)
    before = read_rect(pixels, title_rect)
    if difference(baseline, before).getbbox() is not None:
        raise RuntimeError("The card title pixels changed before the external API write")
    started = time.monotonic()
    api("/api/sessions", {"card": card["id"], "no_event": True, "branch": card["branch"], "title": WAKE_TITLE})
    row = next(item for item in api("/api/board")["sessions"] if item["id"] == card["id"])
    if row["title"] != WAKE_TITLE:
        raise RuntimeError("The external API write did not persist the fixture title")

    def renamed_title() -> Image.Image | None:
        target = frame_targets(app).get(card_name)
        if target is None or tuple(round(value) for value in target[:2]) != (card_rect.x, card_rect.y):
            return None
        current = read_rect(pixels, title_rect)
        if current.getcolors(maxcolors=32) is None and difference(before, current).histogram()[255] >= 100:
            return current
        return None

    after = wait_for(app, "externally renamed card title pixels", renamed_title, timeout=9)
    return evidence(output, "board", before, after, started) | {"title": WAKE_TITLE, "idle_seconds": IDLE_SECONDS}


def check_search_timer(app: AppRun, controls: Controls, pixels: Pixels, api: Api, output: Path) -> dict:
    # The palette waits 120 ms before sending search, then renders the reply.
    no_result = WAKE_TITLE + "zzz"
    if api("/api/search?" + urlencode({"q": no_result})):
        raise RuntimeError("The empty-search fixture unexpectedly matches")
    hits = api("/api/search?" + urlencode({"q": WAKE_TITLE}))
    if [hit["title"] for hit in hits] != [WAKE_TITLE]:
        raise RuntimeError("The positive search fixture must match the one renamed card")
    controls.send_key("p", "Control_L")
    field = trace_bounds(app, "palette-input")
    controls.click(field)
    controls.type_text(no_result)
    time.sleep(IDLE_SECONDS)
    if "palette-hit-0" in frame_targets(app):
        raise RuntimeError("Expected the command palette to show no matches")
    width = min(field.width - 24, 450)
    result_area = Rect(field.x + 12, field.y + field.height + 5, width, 34)
    before = read_rect(pixels, result_area)
    started = time.monotonic()
    for _ in range(3):
        controls.send_key("BackSpace")

    def painted_result() -> Image.Image | None:
        if "palette-hit-0" not in frame_targets(app):
            return None
        current = read_rect(pixels, result_area)
        if difference(before, current).histogram()[255] >= 200:
            return current
        return None

    after = wait_for(app, "timer-driven search result pixels", painted_result, timeout=5)
    result = evidence(output, "search-timer", before, after, started)
    controls.send_key("Escape")
    return result | {"idle_seconds": IDLE_SECONDS}


def check_caret(app: AppRun, controls: Controls, pixels: Pixels, api: Api, binary: Path, env: dict, output: Path) -> dict:
    page_id = api("/api/pages", {
        "title": "Wayland wake check",
        "content": [{"type": "text", "id": "wake-0", "text": "Wake check"}],
    })["id"]
    open_page(binary, env, page_id)
    controls.click(trace_bounds(app, "block-wake-0"))
    editor = trace_bounds(app, "editor-wake-0")
    area = Rect(editor.x, editor.y, min(150, editor.width), min(30, editor.height))
    controls.send_key("End")
    time.sleep(0.25)
    baseline = read_rect(pixels, area)
    time.sleep(IDLE_SECONDS)
    before = read_rect(pixels, area)
    if difference(baseline, before).getbbox() is not None:
        raise RuntimeError("The focused editor pixels changed before caret movement")
    started = time.monotonic()
    controls.send_key("Home")

    def moved_caret() -> Image.Image | None:
        frame = read_rect(pixels, area)
        mask = difference(before, frame, threshold=12)
        columns = [bool(mask.crop((x, 0, x + 1, mask.height)).getbbox()) for x in range(mask.width)]
        runs = [sum(1 for _ in group) for active, group in itertools.groupby(columns) if active]
        if len(runs) == 2 and max(runs) <= 4 and mask.histogram()[255] >= 20:
            return frame
        return None

    after = wait_for(app, "focused caret move with unchanged text pixels", moved_caret, timeout=5)
    return evidence(output, "caret-move", before, after, started) | {"idle_seconds": IDLE_SECONDS}


def check_terminal(app: AppRun, controls: Controls, pixels: Pixels, home: Path, output: Path) -> dict:
    pipe = home / "wake-pipe"
    ready = home / "wake-ready"
    written = home / "wake-written"
    os.mkfifo(pipe, mode=0o600)
    controls.send_key("grave", "Control_L")
    terminal = trace_bounds(app, "term-shell-")
    controls.click(terminal)
    controls.type_text(
        r"""clear; printf '\033[?25l'; touch "$HOME/wake-ready"; read -r line < "$HOME/wake-pipe"; """
        r"""printf '\033[1;1H\033[48;2;29;197;73m        \033[0m%s\n' "$line"; touch "$HOME/wake-written"; cat >/dev/null"""
    )
    controls.send_key("Return")
    wait_for(app, "shell waiting on the private FIFO", lambda: True if ready.is_file() else None)
    area = Rect(terminal.x + 5, terminal.y + 5, min(320, terminal.width - 5), 22)

    def blank_terminal() -> Image.Image | None:
        frame = read_rect(pixels, area)
        return frame if frame.getcolors(maxcolors=1) is not None else None

    baseline = wait_for(app, "cleared terminal pixels", blank_terminal)
    time.sleep(IDLE_SECONDS)
    before = read_rect(pixels, area)
    if baseline.tobytes() != before.tobytes() or written.exists():
        raise RuntimeError("The terminal changed before the FIFO release")
    started = time.monotonic()
    trace_start = app.log.stat().st_size
    fd = os.open(pipe, os.O_WRONLY | os.O_NONBLOCK | os.O_NOFOLLOW)
    with os.fdopen(fd, "wb") as stream:
        stream.write(b"WAYLAND WAKE\n")

    def terminal_output() -> Image.Image | None:
        if not written.is_file():
            return None
        current = read_rect(pixels, area)
        colors = current.getcolors(maxcolors=current.width * current.height)
        if sum(count for count, (r, g, b) in colors if r < 50 and g > 170 and 45 < b < 100) >= 300:
            return current
        return None

    after = wait_for(app, "green PTY output without keyboard input", terminal_output, timeout=5)
    with app.log.open("rb") as log:
        log.seek(trace_start)
        lines = log.read().decode(errors="replace").splitlines()
    protocol = [line for line in lines if re.search(
        r"trame_terminal_paint=|wl_surface[@#]\d+\.(?:frame|attach|commit)\(|wl_callback[@#]\d+\.done\(", line)]
    (output / "terminal-present.log").write_text("\n".join(protocol) + "\n")
    paint = next(i for i, line in enumerate(protocol) if "trame_terminal_paint=" in line)
    attach = next(i for i, line in enumerate(protocol[paint + 1:], paint + 1) if ".attach(" in line)
    if any(".done(" in line for line in protocol[paint:attach]):
        raise RuntimeError("The changed terminal paint waited for a Wayland callback before attaching")
    return evidence(output, "terminal", before, after, started) | {"idle_seconds": IDLE_SECONDS}


def benchmark(args: argparse.Namespace, session: Session, app: AppRun, data: Path, binary: Path, env: dict) -> None:
    from perf_probes import verify_gpu

    if session.backend != "wayland" or "DISPLAY" in env or env.get("TRAME_DESKTOP_TRACE_XTEST") != "1":
        raise RuntimeError("The wake checks require a private, traced Wayland app")
    namespaces = namespace_attestation(app.process.pid)
    owner, api = open_api(app, data)
    board = wait_for(app, "private demo board", lambda: seeded(api))
    target_status = next(row["status"] for row in board["sessions"] if TARGET_TITLE in row["title"])
    card = max((row for row in board["sessions"] if row["status"] == target_status), key=lambda row: row["last_touched"])
    window = wait_for(app, "private GPUI window", lambda: next(iter(session.windows()), None))
    with session.controls(window) as controls:
        controls.focus()
        if (controls.bounds().width, controls.bounds().height) != CLIENT_SIZE:
            controls.resize(*CLIENT_SIZE)

        def fixed_bounds() -> Rect | None:
            rect = controls.bounds()
            return rect if (rect.width, rect.height) == CLIENT_SIZE else None

        bounds = wait_for(app, "private GPUI client size", fixed_bounds)
        pixels = Pixels(session, controls, bounds)
        isolated = isolation(app, env, data, binary)
        renderer = verify_gpu(app.process.pid, "gpui")
        result = {
            "product": "gpui", "backend": "wayland", "locale": args.numeric, "port_file": owner,
            "bounds": asdict(bounds), "board_sessions": len(board["sessions"]),
            "binary_sha256": binary_digest(binary), "bundle_sha256": BUNDLE_DIGEST,
            "isolation": isolated, "namespaces": namespaces, "pixel_capture": "Wayland wlr-screencopy",
            "renderer": renderer,
            "unsupported": {
                "caret_blink": "src/renderer/input/layout.rs keeps the focused caret visible.",
                "spinner_animation": "ui/src/screens/Explore.tsx uses animate-spin, unsupported by src/renderer/style/utility.rs.",
            },
        }
        save(args.output, result)
        try:
            for name, check in (
                ("board", lambda: check_board(app, pixels, api, card, args.output)),
                ("search_timer", lambda: check_search_timer(app, controls, pixels, api, args.output)),
                ("caret_movement", lambda: check_caret(app, controls, pixels, api, binary, env, args.output)),
                ("terminal_output", lambda: check_terminal(app, controls, pixels, Path(env["HOME"]), args.output)),
            ):
                result[name] = check()
                save(args.output, result)
                print(f"{name}: {result[name]['observed_ms']} ms", flush=True)
        except RuntimeError:
            with suppress(RuntimeError):
                pixels.shot(args.output, "wake-failure")
            raise


run_comparison = compare_gpui.run


def run(args: argparse.Namespace) -> None:
    if args.backend != "wayland" or not args.calibration or args.full:
        raise SystemExit("Pass wayland C --calibration <fixture> --output <new directory>")
    args.wake = True
    run_comparison(args)


if __name__ == "__main__":
    compare_gpui.benchmark = benchmark
    compare_gpui.run = run
    compare_gpui.main()
