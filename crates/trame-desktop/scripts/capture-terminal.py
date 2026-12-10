import argparse
import importlib
import json
import math
import os
import re
import shlex
import statistics
import subprocess
import time
from pathlib import Path
from textwrap import dedent

from PIL import Image, ImageChops

import capture
from capture import ROOT, SHOTS, running, wait_for_wm
from capture_m1b import GalleryDriver

board = importlib.import_module("capture-board")
PAINT = re.compile(rb"^trame_terminal_paint=(\d+)", re.M)
SHOW = r"""clear; printf '\033[1;34mNative terminal\033[0m\n\033[38;5;35m256 colors\033[0m  \033[3;38;2;162;112;200mtruecolor italic\033[0m  \033[4munderline\033[0m\n'; ls --color=always"""
ALT = """vim -Nu NONE -i NONE -n -R -c 'set number' -c 'call writefile([expand("%:t")], $XDG_STATE_HOME . "/m4-vim")' Cargo.toml"""


class Trace:
    def __init__(self, log: Path, app: subprocess.Popen[bytes]):
        self.log = log
        self.app = app

    def mark(self) -> int:
        return self.log.stat().st_size

    def wait(self, offset: int, pattern: re.Pattern[bytes], description: str) -> re.Match[bytes]:
        deadline = time.monotonic() + 15
        with self.log.open("rb") as stream:
            stream.seek(offset)
            data = bytearray()
            while self.app.poll() is None and time.monotonic() < deadline:
                data.extend(stream.read())
                match = pattern.search(data)
                if match:
                    return match
                time.sleep(0.0005)
        raise RuntimeError(f"Timed out waiting for {description}")


def paste(driver: GalleryDriver, value: str) -> None:
    subprocess.run(
        ["xsel", "--clipboard", "--input"], input=value.encode(), check=True,
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=3,
    )
    driver.key("v", "Control_L", "Shift_L")


def send(driver: GalleryDriver, command: str) -> None:
    paste(driver, command)
    driver.key("Return")


def shell_command(driver: GalleryDriver, trace: Trace, command: str, title: str) -> float:
    marker = rf"printf '\033]2;{title}\007'"
    paste(driver, f"{command}; {marker}")
    start = trace.mark()
    clock = time.monotonic()
    driver.key("Return", settle=0)
    trace.wait(start, re.compile(rb'onTitle \{"title":"' + title.encode() + rb'"\}'), title)
    return time.monotonic() - clock


def capture_screen(app: subprocess.Popen[bytes], bounds: capture.Box, name: str) -> None:
    image = board.settled_image(app, bounds)
    path = SHOTS / f"m4-{name}.png"
    image.save(path)
    print(path, flush=True)


def verify_font(driver: GalleryDriver, trace: Trace, bounds: capture.Box, pane: str) -> None:
    marker = r"\033[38;2;30;220;100m|\033[0m"
    samples = (
        ("0", "Wi1l0O [] {} === !=", 19),
        ("1", "Bold 0123456789", 15),
        ("3", "Italic 0123456789", 17),
        ("1;3", "Bold italic 0123456789", 22),
        ("0", "e\u0301 │ ├ │ 漢 🙂 fallback", 22),
    )
    rows = "".join(
        rf"{marker}\033[{style}m{label}\033[0m{' ' * (23 - columns)}{marker}\n"
        for style, label, columns in samples
    )
    shell_command(driver, trace, f"printf '\\033[2J\\033[H{rows}'", "bundled-font")
    image = board.settled_image(trace.app, bounds).convert("RGB")
    x, y, _, _ = driver.rects()[pane]
    left, top = round(x + 6), round(y + 6)
    if image.getpixel((left, top)) != (23, 25, 35):
        raise RuntimeError("The terminal did not apply the missing font fixture's background")
    width = 220
    crop = image.crop((left, top, left + width, top + 110))
    markers = []
    in_marker_row = False
    for row in range(crop.height):
        positions = [
            column for column in range(width)
            if (color := crop.getpixel((column, row)))[1] > 120
            and color[1] > 2 * color[0] and color[1] > 1.6 * color[2]
        ]
        if positions and not in_marker_row:
            markers.append((min(positions), max(positions)))
        in_marker_row = bool(positions)
    path = SHOTS / "m9-term-font.png"
    image.save(path)
    if (len(markers) != len(samples) or len(set(markers)) != 1
            or abs(markers[0][1] - markers[0][0] - 24 * 13 * .6) > 1):
        raise RuntimeError(f"Expected aligned JetBrains Mono cells, found markers {markers} in {path}")
    print(f"terminal_font_grid=ok marker_columns={markers[0]} {path}", flush=True)


def verify_styles(driver: GalleryDriver, trace: Trace, bounds: capture.Box, pane: str, rows: int) -> None:
    styles = ("0", "1", "3", "4")
    samples = "".join(rf"\033[{style}mStyle test\033[0m\n" for style in styles)
    shell_command(driver, trace, f"clear; printf '{samples}'", "styled-text")
    image = board.settled_image(trace.app, bounds).convert("RGB")
    x, y, _, height = driver.rects()[pane]
    x, y = round(x + 6), round(y + 6)
    cell_height = int((height - 12) / rows)
    masks = set()
    for row in range(len(styles)):
        top = y + cell_height * row
        line = image.crop((x, top, x + 100, top + cell_height))
        background = Image.new("RGB", line.size, line.getpixel((99, 0)))
        mask = ImageChops.difference(line, background).convert("L").point(lambda v: 255 if v > 45 else 0)
        box = mask.getbbox()
        if box is None:
            raise RuntimeError(f"Missing glyphs for SGR {styles[row]}")
        glyphs = mask.crop(box)
        masks.add((glyphs.size, glyphs.tobytes()))
    if len(masks) != len(styles):
        raise RuntimeError("Normal, bold, italic and underlined text must have distinct glyph pixels")
    print("normal_bold_italic_underline_pixels=ok", flush=True)


def verify_pointer(driver: GalleryDriver, trace: Trace, pane: str, size: tuple[int, int], card: str) -> None:
    x, y, width, height = driver.rects()[pane]
    rows, cols = size
    cell_w, cell_h = (width - 12) / cols, (height - 12) / rows

    def move_cell(column: int, row: int) -> None:
        driver.move(x + 6 + (column + .5) * cell_w, y + 6 + (row + .5) * cell_h)

    def click(count: int = 1) -> None:
        for _ in range(count):
            driver.button(1, True)
            driver.button(1, False)
            time.sleep(.04)

    def copy_word(expected: str) -> None:
        move_cell(2, 0)
        click(2)
        driver.key("c", "Shift_L", "Control_L")
        driver.wait(lambda: subprocess.check_output(["xsel", "--clipboard", "--output"], timeout=3).decode() == expected,
                    f"selected word {expected!r} on the clipboard")

    label = "trame://board"
    plain = "trame://board/"
    command = rf"clear; printf 'Selection\n\033]8;;{label}\007board\033]8;;\007\n{plain}\n'"
    shell_command(driver, trace, command, "link-check")
    copy_word("Selection")
    for row, target in [(1, label), (2, plain)]:
        mark = trace.mark()
        move_cell(2, row)
        click()
        trace.wait(mark, re.compile(rb'onLink \{"url":"' + re.escape(target.encode()) + rb'"\}'), "clicked link")
        driver.wait(lambda: not board.visible_rect(driver.rects(), pane), "board navigation")
        driver.click("agents-toggle")
        driver.wait(lambda: bool(board.visible_rect(driver.rects(), pane)), "restored terminal view")
    # a card link previews on hover, as Trame's LinkPreview, and opens the card on click
    driver.click(pane)
    shell_command(driver, trace, f"clear; printf 'trame://card/{card}\\n'", "preview-check")
    move_cell(4, 0)
    driver.wait(lambda: "term-link-preview" in driver.rects(), "card link preview on hover")
    move_cell(4, 3)
    driver.wait(lambda: "term-link-preview" not in driver.rects(), "preview gone off the link")
    mark = trace.mark()
    move_cell(4, 0)
    click()
    trace.wait(mark, re.compile(rb'onLink \{"url":"trame://card/' + card.encode() + rb'"\}'), "clicked card link")
    driver.wait(lambda: "drawer-title" in driver.rects() or "session-full" in driver.rects(), "card opened from the terminal")
    driver.click("agents-toggle")
    driver.wait(lambda: bool(board.visible_rect(driver.rects(), pane)), "restored terminal view")
    driver.click(pane)
    shell_command(driver, trace, "clear; seq 1 160", "scroll-check")
    move_cell(2, 2)
    for _ in range(3):
        driver.button(4, True)
        driver.button(4, False)
    time.sleep(.12)
    move_cell(1, 0)
    click(2)
    driver.key("c", "Control_L", "Shift_L")
    driver.wait(lambda: subprocess.check_output(["xsel", "--clipboard", "--output"], timeout=3).strip().isdigit(),
                "selected scrollback line")
    number = subprocess.check_output(["xsel", "--clipboard", "--output"], timeout=3).decode().strip()
    if not number.isdigit() or not 1 <= int(number) < 160 - rows:
        raise RuntimeError(f"Wheel did not expose earlier terminal history: {number!r}")
    state = Path(os.environ["XDG_STATE_HOME"])
    probe = dedent(r"""
        import os
        import termios
        import tty
        from pathlib import Path

        old = termios.tcgetattr(0)
        tty.setraw(0)
        try:
            # a link printed while the program reports the mouse still shows its card on hover
            os.write(1, b"\x1b[?1000h\x1b[?1006h\x1b[2J\x1b[Htrame://card/CARD\r\n\x1b]2;mouse-ready\x07")
            data = b""
            while part := os.read(0, 128):
                data += part
                if data.endswith(b"m"):
                    break
        finally:
            os.write(1, b"\x1b[?1000l\x1b[?1006l")
            termios.tcsetattr(0, termios.TCSANOW, old)
        (Path(os.environ["XDG_STATE_HOME"]) / "m4-mouse").write_bytes(data)
    """).replace("CARD", card)
    mark = trace.mark()
    send(driver, "python3 -c " + shlex.quote(probe))
    trace.wait(mark, re.compile(rb'onTitle \{"title":"mouse-ready"\}'), "mouse-reporting mode")
    move_cell(4, 0)
    driver.wait(lambda: "term-link-preview" in driver.rects(), "card link preview while the program reports the mouse")
    move_cell(2, 2)
    click()
    driver.wait(lambda: (state / "m4-mouse").is_file(), "PTY mouse report")
    if not (state / "m4-mouse").read_bytes().startswith(b"\x1b[<0;3;3M"):
        raise RuntimeError("Unexpected SGR mouse press at row 3, column 3")
    print(f"selection=ok osc8=ok plain_link=ok link_preview=ok reported_link_preview=ok scrollback_row={number} sgr_mouse=ok", flush=True)


def measure_echo(driver: GalleryDriver, trace: Trace) -> None:
    destination = Path(os.environ["XDG_STATE_HOME"]) / "m4-echo"
    start = trace.mark()
    send(driver, rf"printf '\033]2;echo-sample\007'; cat > {shlex.quote(str(destination))}")
    trace.wait(start, re.compile(rb'onTitle \{"title":"echo-sample"\}'), "echo reader")
    time.sleep(0.2)
    last = int(PAINT.findall(trace.log.read_bytes())[-1])
    latencies = []
    keys = "abcdefgklm" * 5
    for key in keys:
        mark = trace.mark()
        clock = time.monotonic_ns()
        driver.key(key, settle=0)
        # A generation changes only when the emulator receives PTY output.
        while True:
            match = trace.wait(mark, PAINT, "PTY echo paint")
            if int(match[1]) > last:
                last = int(match[1])
                break
            mark += match.end()
        latencies.append((time.monotonic_ns() - clock) / 1e6)
    driver.key("Return")
    driver.key("d", "Control_L")
    driver.wait(lambda: destination.is_file() and destination.read_text() == keys + "\n", "50 PTY echo bytes")
    print(f"echo_keys=50 input_to_paint_median_ms={statistics.median(latencies):.2f} "
          f"p95_ms={sorted(latencies)[math.ceil(len(latencies) * .95) - 1]:.2f}", flush=True)


def verify_card_link(driver: GalleryDriver, trace: Trace, term: str, card: str) -> None:
    driver.click("term-shells-toggle")
    response = re.compile(rb'^trame_event=0 __trameIoEvent (\{[^\n]*"url":"[^"]*/api/term/'
                          + re.escape(term.encode()) + rb'"[^\n]+\})$', re.M)
    for target, expected in [(f"term-link-card-{card}", card), ("term-unlink-card", None)]:
        driver.click(f"term-sidebar-{term}", number=3)
        driver.click("term-link-card")
        start = trace.mark()
        driver.click(target)
        event = json.loads(trace.wait(start, response, "terminal card response")[1])
        # text bodies arrive as `text`, others as `body` bytes
        body = event["text"] if "text" in event else bytes(event["body"])
        if event["status"] != 200 or json.loads(body)["card"] != expected:
            raise RuntimeError("Terminal card association did not persist")
        driver.wait(lambda: target not in driver.rects(), "terminal card picker closed")
    print("terminal_card_link_unlink=ok", flush=True)


def run(app: subprocess.Popen[bytes], log: Path, args: argparse.Namespace) -> None:
    bounds = board.settled_bounds(app)
    origin, api = board.open_api(app, Path(os.environ["TRAME_LOCAL_DIR"]) / "demo/port.json")
    seed = board.wait_for(app, "demo seed", lambda: board.seeded_board(api))
    driver = GalleryDriver(log, bounds[:2], SHOTS, capture.snapshot)
    trace = Trace(log, app)
    try:
        board.wait_for(app, "board", lambda: board.painted_board(driver, bounds, board.CARD))
        driver.click("agents-toggle")
        driver.click("term-new")
        driver.center("term-open-here")
        board.settled_image(app, bounds)
        driver.click("term-open-here")
        trace.wait(0, re.compile(rb'onConnection \{"state":"connected"\}'), "native PTY attach")
        pane = next(name for name in driver.rects() if name.startswith("term-shell-"))
        driver.click(pane)
        if args.font_only:
            verify_font(driver, trace, bounds, pane)
            return
        shell_command(driver, trace, f"cd {shlex.quote(str(ROOT))} && {SHOW}", "workspace")
        capture_screen(app, bounds, "term")
        if args.reference:
            term_id = pane.removeprefix("term-shell-")
            subprocess.run(["node", "scripts/capture-term-reference.mjs", str(args.reference), origin, term_id,
                            str(SHOTS / "ref-m4-term.png")], check=True, timeout=60)
            mark = trace.mark()
            driver.click("term-reconnect-" + term_id)
            trace.wait(mark, re.compile(rb'onConnection \{"state":"connected"\}'), "reclaimed PTY")
            driver.click(pane)
        state = Path(os.environ["XDG_STATE_HOME"])
        def pty_size(label: str) -> tuple[int, int]:
            shell_command(driver, trace, 'stty size > "$XDG_STATE_HOME/m4-size"', label)
            rows, cols = map(int, (state / "m4-size").read_text().split())
            return rows, cols

        size = pty_size("original-size")
        driver.key("equal", "Control_L")
        enlarged = pty_size("larger-font")
        driver.key("minus", "Control_L")
        if pty_size("smaller-font") != size or enlarged[1] >= size[1]:
            raise RuntimeError(f"Font shortcuts did not resize the PTY: {size} → {enlarged}")
        driver.key("minus", "Control_L")
        driver.key("0", "Control_L")
        if pty_size("reset-font") != size:
            raise RuntimeError("Ctrl+0 did not restore the grid")
        print(f"pty_rows_cols={size} zoomed={enlarged}", flush=True)
        verify_styles(driver, trace, bounds, pane, size[0])
        verify_pointer(driver, trace, pane, size, seed["sessions"][0]["id"])
        measure_echo(driver, trace)
        gaps = []
        for sample in range(5):
            mark = trace.mark()
            elapsed = shell_command(driver, trace, "seq 1 200000", f"sequence-{sample + 1}-done")
            with log.open("rb") as transport_log:
                transport_log.seek(mark)
                transport = transport_log.read()
                skipped = sum(map(int, re.findall(rb"^trame_pty_attach .* skipped=(\d+)", transport, re.M)))
                reattaches = transport.count(b"trame_pty_lag ")
            if skipped:
                gaps.append(skipped)
                trace.wait(mark, re.compile(rb'onReplayGap \{"bytes":\d+\}'), "reported replay overflow")
            print(f"seq_lines=200000 sample={sample + 1} enter_to_parsed_marker_s={elapsed:.3f} "
                  f"lag_reattaches={reattaches} skipped_bytes={skipped}", flush=True)
        start = trace.mark()
        send(driver, ALT)
        trace.wait(start, PAINT, "Vim frame")
        driver.wait(lambda: (state / "m4-vim").is_file() and (state / "m4-vim").read_text().strip() == "Cargo.toml",
                    "Vim loaded Cargo.toml")
        capture_screen(app, bounds, "altscreen")
        start = trace.mark()
        driver.click("term-split-right")
        trace.wait(start, re.compile(rb'onConnection \{"state":"connected"\}'), "split PTY")
        second = next(n for n in driver.rects() if n.startswith("term-shell-") and n != pane)
        driver.click(second)
        split_size = pty_size("split-size")
        if split_size[1] >= size[1]:
            raise RuntimeError(f"Split did not shrink PTY: {size} → {split_size}")
        print(f"split_rows_cols={split_size}", flush=True)
        shell_command(driver, trace, f"cd {shlex.quote(str(ROOT))} && {SHOW}", "workspace")
        capture_screen(app, bounds, "split")
        divider = next(name for name in driver.rects() if name.startswith("term-divider-"))
        x, y = driver.center(divider)
        driver.move(x, y)
        driver.button(1, True)
        time.sleep(.1)
        driver.move(x + 96, y)
        time.sleep(.1)
        driver.button(1, False)
        driver.wait(lambda: driver.center(divider)[0] > x + 64, "dragged split divider")
        driver.click(second)
        if pty_size("dragged-size")[1] >= split_size[1]:
            raise RuntimeError("Dragging the divider did not resize the second PTY")
        mark = trace.mark()
        send(driver, "exit")
        trace.wait(mark, re.compile(rb'onExit \{"code":0\}'), "split shell exit")
        driver.wait(lambda: second not in driver.rects() and bool(board.visible_rect(driver.rects(), pane)), "surviving Vim pane")
        print("split_drag=ok split_shell_exit=ok", flush=True)
        verify_card_link(driver, trace, pane.removeprefix("term-shell-"), seed["sessions"][0]["id"])
        if gaps:
            raise RuntimeError(f"Server replay ring overran in {len(gaps)}/5 throughput samples, missing bytes: {gaps}")
    finally:
        driver.close()


def main() -> None:
    parser = argparse.ArgumentParser(description="Verify the native terminal on an isolated demo.")
    parser.add_argument("--binary", type=Path, default=ROOT.parents[1] / "target/release/trame-desktop")
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--reference", type=Path, help="Built Trame app/web checkout")
    mode.add_argument("--font-only", action="store_true", help="Capture and verify the bundled terminal font grid")
    args = parser.parse_args()
    if (os.environ.get("TRAME_ISOLATED"), os.environ.get("TRAME_DEMO"), os.environ.get("TRACKER_PORT")) != ("1", "1", "0"):
        parser.error("use scripts/headless.sh --terminal")
    if args.reference:
        args.reference = args.reference.resolve()
        if not (args.reference / "dist/index.html").is_file():
            parser.error("--reference needs a Vite build")
        os.environ["TRAME_WEB_DIR"] = str(args.reference / "dist")
    if args.font_only:
        ghostty = Path(os.environ["XDG_CONFIG_HOME"]) / "ghostty-font-fixture"
        ghostty.mkdir()
        fixture = ghostty / "ghostty"
        fixture.write_text("#!/bin/sh\nprintf '%s\\n' 'font-family = Uninstalled Trame Test Font' "
                           "'font-size = 13' 'background = #171923' 'foreground = #eff0f3'\n")
        fixture.chmod(0o700)
        os.environ["PATH"] = f"{ghostty}:{os.environ['PATH']}"
    capture.WINDOW_TITLE = "Trame"
    capture.WINDOW_SIZE, capture.DISPLAY_SIZE = board.SIZE, (1600, 1000)
    SHOTS.mkdir(parents=True, exist_ok=True)
    prefix = "m9-term-font" if args.font_only else "m4"
    log = SHOTS / f"{prefix}.log"
    with running(["kwin_x11", "--replace"], SHOTS / f"{prefix}-kwin.log") as wm:
        wait_for_wm(wm)
        with running([args.binary.resolve()], log) as app:
            run(app, log, args)


if __name__ == "__main__":
    main()
