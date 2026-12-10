import argparse
import ctypes
import json
import math
import os
import statistics
import subprocess
import time
from collections.abc import Callable
from datetime import date
from pathlib import Path
from typing import NotRequired, TypedDict, cast

from PIL import Image, ImageChops

import capture
from capture import ROOT, SHOTS, running, wait_for_wm
from capture_editor_contracts import verify_editor_contracts
from capture_m1b import GalleryDriver
from capture_workspace import Api, Board, SIZE, get_board, open_api, seeded_board, settled_bounds, settled_image, visible_rect, wait_for


class Block(TypedDict):
    id: str
    type: str
    text: NotRequired[str]
    indent: NotRequired[int]
    db_id: NotRequired[str]
    data: NotRequired[dict[str, object]]


class Page(TypedDict):
    id: str
    title: str
    content: list[Block]


class Comment(TypedDict):
    id: str
    body: str
    block_id: str
    anchor: str
    resolved: bool


class XImage(ctypes.Structure):
    _fields_ = [
        ("width", ctypes.c_int), ("height", ctypes.c_int), ("xoffset", ctypes.c_int),
        ("format", ctypes.c_int), ("data", ctypes.c_void_p), ("byte_order", ctypes.c_int),
        ("bitmap_unit", ctypes.c_int), ("bitmap_bit_order", ctypes.c_int), ("bitmap_pad", ctypes.c_int),
        ("depth", ctypes.c_int), ("bytes_per_line", ctypes.c_int), ("bits_per_pixel", ctypes.c_int),
    ]


class EditorDriver(GalleryDriver):
    def region_reader(self, left: int, top: int, width: int, height: int) -> Callable[[], Image.Image]:
        """Read only the input's pixels from the 24-bit Xvfb root window."""
        ptr, ulong, integer, uint = ctypes.c_void_p, ctypes.c_ulong, ctypes.c_int, ctypes.c_uint
        self.x.XDefaultRootWindow.argtypes = [ptr]
        self.x.XDefaultRootWindow.restype = ulong
        root = self.x.XDefaultRootWindow(self.display)
        self.x.XGetImage.argtypes = [ptr, ulong, integer, integer, uint, uint, ulong, integer]
        self.x.XGetImage.restype = ctypes.POINTER(XImage)
        self.x.XDestroyImage.argtypes = [ctypes.POINTER(XImage)]

        def read() -> Image.Image:
            image = self.x.XGetImage(self.display, root, left, top, width, height, ulong(-1), 2)
            if not image:
                raise RuntimeError("XGetImage failed to read the editor")
            try:
                frame = image.contents
                if frame.bits_per_pixel != 32 or frame.byte_order != 0:
                    raise RuntimeError("Expected the Xvfb little-endian BGRX visual")
                pixels = ctypes.string_at(frame.data, frame.bytes_per_line * height)
                return Image.frombytes("RGB", (width, height), pixels, "raw", "BGRX", frame.bytes_per_line)
            finally:
                self.x.XDestroyImage(image)

        return read

    def type(self, text: str) -> None:
        plain = {" ": "space", ".": "period", "/": "slash", "-": "minus", "[": "bracketleft",
                 "]": "bracketright", "=": "equal", ";": "semicolon"}
        shifted = {"#": "3", ":": "semicolon", "(": "9", ")": "0", "?": "slash", "*": "8"}
        for char in text:
            if char in shifted:
                self.key(shifted[char], "Shift_L")
            elif char.isupper():
                self.key(char.lower(), "Shift_L")
            else:
                self.key(plain.get(char, char))

    def paste(self, text: str) -> None:
        subprocess.run(["xsel", "--clipboard", "--input"], input=text.encode(), check=True, timeout=5)
        self.key("v", "Control_L")

    def reveal(self, name: str, sidebar: bool = False) -> None:
        self.center(name)
        for _ in range(120):
            x, y = self.center(name)
            if 115 < y < 840:
                return
            self.move(160 if sidebar else min(max(x, 350), 1390), 500)
            direction = 5 if y >= 840 else 4
            self.button(direction, True)
            self.button(direction, False)
            time.sleep(.04)
        raise RuntimeError(f"Cannot reveal {name}: {self.rects().get(name)}")

    def hit(self, name: str, sidebar: bool = False) -> None:
        self.reveal(name, sidebar)
        self.click(name)

    def select_word(self) -> None:
        self.key("Left", "Control_L", "Shift_L")


def markdown(page: Page) -> str:
    code = """import { blocksToMarkdown } from './ui/src/page/page-serialize.ts';
const {title, content} = JSON.parse(await new Response(process.stdin).text());
process.stdout.write(blocksToMarkdown(title, content));"""
    return subprocess.check_output(["node", "--experimental-strip-types", "--input-type=module", "-e", code],
                                   input=json.dumps(page), text=True, cwd=ROOT)


def verify_specs(d: EditorDriver, app: subprocess.Popen[bytes], api: Api, board: Board) -> None:
    rects = d.rects()
    candidates = [s for s in board["sessions"] if visible_rect(rects, "session-card-" + s["id"])]
    session = next((s for s in candidates if s["specs_page_id"] is None), candidates[0])
    # the title row: the centre may hit the story chip, which filters the board
    x, y, _, _ = d.rects()["session-card-" + session["id"]]
    d.move(x + 40, y + 14)
    d.button(1, True)
    d.button(1, False)
    # the side panel no longer edits specs: the card view does
    d.click("drawer-expand")
    if not session["specs_page_id"]:
        d.hit("create-card-spec")
    spec = wait_for(app, "linked specs page", lambda: next(
        (s["specs_page_id"] for s in get_board(api)["sessions"] if s["id"] == session["id"]), None))
    d.hit("append-block")
    d.type("Drawer edit")
    d.click("rail-sessions")
    wait_for(app, "specs saved on leaving the card", lambda: next(
        (b for b in cast(Page, api("/api/pages/" + spec))["content"] if b.get("text") == "Drawer edit"), None))
    print("Card specs edit persisted on leaving the card", flush=True)


def measure_typing(d: EditorDriver, app: subprocess.Popen[bytes], api: Api) -> None:
    blocks = [{"type": "text", "id": f"speed-{i}", "text": f"Paragraph {i+1}"} for i in range(500)]
    page_id = cast(Page, api("/api/pages", {"title": "Typing sample", "content": blocks}))["id"]
    nav = "page-tree-" + page_id
    wait_for(app, "500-block page in sidebar", lambda: nav if nav in d.rects() else None)
    d.hit(nav, sidebar=True)
    d.hit("block-speed-0")
    field = "editor-speed-0"
    d.center(field)
    d.key("End")
    x, y, w, h = d.rects()[field]
    ox, oy = d.origin
    read = d.region_reader(round(ox+x), round(oy+y), round(w), round(h))
    symbol = d.x.XStringToKeysym(b"r")
    keycode = d.x.XKeysymToKeycode(d.display, symbol)
    latency: list[float] = []
    for _ in range(100):
        before = read()
        start = time.perf_counter()
        d.test.XTestFakeKeyEvent(d.display, keycode, True, 0)
        d.test.XTestFakeKeyEvent(d.display, keycode, False, 0)
        d.x.XSync(d.display, False)
        while True:
            frame = read()
            delta = ImageChops.difference(before, frame).getbbox()
            if delta and delta[2] - delta[0] >= 3:
                break
            if time.perf_counter() - start > 3:
                raise RuntimeError(f"No painted glyph for key {len(latency)+1}")
            time.sleep(.001)
        latency.append((time.perf_counter() - start) * 1000)
    expected = "Paragraph 1" + "r" * 100
    wait_for(app, "all 100 measured glyphs in API", lambda: True if
             cast(Page, api("/api/pages/" + page_id))["content"][0]["text"] == expected else None)
    print(f"keypress_to_visible_glyph n=100 blocks=500 median_ms={statistics.median(latency):.2f} "
          f"p95_ms={sorted(latency)[math.ceil(.95*len(latency))-1]:.2f}", flush=True)
    for _ in range(200):
        if "block-speed-80" in d.rects():
            break
        d.move(800, 650)
        d.button(5, True)
        d.button(5, False)
        time.sleep(.025)
    d.hit("block-speed-80")
    d.key("End")
    d.type(" checked")
    wait_for(app, "previously offscreen paragraph saved", lambda: True if
             cast(Page, api("/api/pages/" + page_id))["content"][80]["text"] == "Paragraph 81 checked" else None)


def verify_plugin(d: EditorDriver, app: subprocess.Popen[bytes], api: Api, shot: Callable[[str], None]) -> None:
    block = {"type": "editor-counter", "id": "counter", "count": 0}
    paragraph = {"type": "text", "id": "draft", "text": "Draft"}
    page_id = cast(Page, api("/api/pages", {"title": "Plugin block", "content": [block, paragraph]}))["id"]
    nav = "page-tree-" + page_id
    wait_for(app, "plugin fixture in sidebar", lambda: d.rects().get(nav))
    d.hit(nav, sidebar=True)
    d.center("plugin-count-0")
    shot("plugin")
    d.hit("plugin-count-0")
    wait_for(app, "plugin patch saved in edit mode", lambda: True if
             cast(Page, api("/api/pages/" + page_id))["content"] == [{**block, "count": 1}, paragraph] else None)
    d.hit("block-draft")
    d.key("End")
    d.type(" changed")
    d.center("header-Draft changed")
    d.hit("page-more")
    d.hit("page-edit-toggle")
    d.hit("plugin-count-1")
    d.hit("page-more")
    d.hit("page-edit-toggle")
    d.center("plugin-count-2")
    print("Registered plugin rendered and patched in edit and read mode", flush=True)


def verify_html(d: EditorDriver, app: subprocess.Popen[bytes], api: Api, return_to: str) -> None:
    source = """<button style="width:100%;height:108px">Increment</button><script>
const button = document.querySelector('button'), token = Math.random().toString(36);
let count = 0;
addEventListener('trame:init', () => { count = trame.data.count; button.textContent = count; });
button.onclick = () => { button.textContent = ++count; trame.send({count, token}); };
</script>"""
    block = {"type": "html", "id": "bridge-demo", "height": 110, "html": source, "data": {"count": 2}}
    page_id = cast(Page, api("/api/pages", {"title": "Interactive HTML", "content": [block]}))["id"]

    def open_html() -> None:
        before = len(d.logs())
        d.hit("page-tree-" + page_id, sidebar=True)
        wait_for(app, "interactive HTML paint", lambda: True if "webview_first_paint_ms=" in d.logs()[before:] else None)

    def increment(count: int) -> str:
        d.hit("block-bridge-demo")
        def saved_token() -> str | None:
            data = cast(Page, api("/api/pages/" + page_id))["content"][0]["data"]
            token = data.get("token")
            return token if isinstance(token, str) and data.get("count") == count else None
        return wait_for(app, f"HTML action persisted count {count}", saved_token)

    wait_for(app, "HTML fixture in sidebar", lambda: d.rects().get("page-tree-" + page_id))
    open_html()
    token = increment(3)
    if increment(4) != token:
        raise RuntimeError("HTML document reloaded after its own save")
    d.hit("page-tree-" + return_to, sidebar=True)
    open_html()
    if increment(5) == token:
        raise RuntimeError("Expected a newly mounted document after changing pages")
    print("API verified interactive HTML state across clicks and reload", flush=True)


def verify(app: subprocess.Popen[bytes], log: Path, port_file: Path, reference: Path | None, typing_only: bool) -> None:
    bounds = settled_bounds(app)
    d = EditorDriver(log, bounds[:2], SHOTS, capture.snapshot)
    origin, api = open_api(app, port_file)

    def shot(name: str) -> None:
        image = settled_image(app, bounds)
        if image.size != SIZE:
            raise RuntimeError(f"Wrong dimensions: {image.size}")
        image.save(SHOTS / f"m6-{name}.png")
        print(f"m6-{name}.png", flush=True)

    try:
        board = wait_for(app, "isolated demo seed", lambda: seeded_board(api))
        wait_for(app, "painted session cards", lambda: next((name for name in d.rects() if name.startswith("session-card-")), None))
        if typing_only:
            measure_typing(d, app, api)
            return
        verify_specs(d, app, api, board)
        d.hit("new-page", sidebar=True)
        d.hit("page-title")
        d.type("Release notes")
        d.key("Return")
        page_id = next(key.removeprefix("page-view-") for key in d.rects() if key.startswith("page-view-"))

        def page() -> Page:
            return cast(Page, api("/api/pages/" + page_id))

        def contains(text: str) -> Block:
            return wait_for(app, f"saved block {text!r}", lambda: next(
                (b for b in page()["content"] if text in b.get("text", "")), None))

        def comments() -> list[Comment]:
            return cast(list[Comment], api("/api/comments?page=" + page_id))

        first = wait_for(app, "first anchored block", lambda: next(iter(page()["content"]), None))
        d.hit("editor-" + first["id"])
        d.type("/")
        shot("slash")
        d.hit("slash-heading")
        d.type("Cafx")
        d.key("Left", "Shift_L")
        after = len(d.logs())
        d.key("dead_acute")
        d.event("onCompositionUpdate", after)
        wait_for(app, "preedit leaves selected source intact", lambda: True if page()["content"][0]["text"] == "Cafx" else None)
        d.key("e")
        for event in ["onCompositionStart", "onCompositionUpdate", "onCompositionEnd"]:
            d.event(event, after)
        d.type(" rollout")
        d.key("Return")
        d.type("Read the brief")
        d.select_word()
        shot("toolbar")
        d.hit("format-bold")
        d.key("End")
        d.type(" and guide")
        d.select_word()
        d.key("k", "Control_L")
        d.type("https://example.org")
        d.key("End")
        d.type(".")
        d.key("Return")
        d.type("[] ")
        d.type("Review")
        d.key("Return")
        d.key("Tab")
        d.type("Verify")
        para = contains("and [guide](https://example.org).")
        child = contains("Verify")
        if child.get("indent") != 1:
            raise RuntimeError(f"Expected an indented todo: {child}")
        d.hit("append-block")
        d.paste("```ts\n\n```")
        d.key("Home", "Control_L")
        d.key("Down")
        d.key("Home")
        d.type("const ready = true;")
        shot("editing")
        code = contains("const ready")
        d.key("Escape")
        d.hit("append-block")
        d.paste("```decision\nShip today?\nPreview\nStable\n```")
        d.key("Escape")
        d.hit("decision-0")
        contains("{{trame:answer=Preview}}")
        d.hit("append-block")
        rich_start = len(d.logs())
        d.paste("```mermaid\nflowchart LR\n  Review --> Ship\n```")
        d.key("Escape")
        diagram = contains("Review --> Ship")
        d.reveal("block-" + diagram["id"])
        def mermaid_painted() -> bool | None:
            events = d.logs()[rich_start:]
            if "onUnavailable" in events:
                raise RuntimeError("WebKit preview unavailable: " + events.split("onUnavailable", 1)[1].splitlines()[0])
            return True if "webview_first_paint_ms=" in events else None

        wait_for(app, "Mermaid webview paint", mermaid_painted)
        shot("rich")

        source = "drag-" + code["id"]
        parent = next(b for b in page()["content"] if b["type"] == "todo" and b["text"].startswith("Review"))
        dest = "block-" + parent["id"]
        d.reveal(source)
        d.reveal(dest)
        start = d.center(source)
        x, y, w, _ = d.rects()[dest]
        end = (x + w / 3, y + 2)
        d.move(*start)
        d.button(1, True)
        drag_start = len(d.logs())
        for i in range(1, 14):
            d.move(*(a + (b-a)*i/13 for a, b in zip(start, end, strict=True)))
            time.sleep(.04)
        d.event("onDragEnter", drag_start)
        shot("drag")
        d.button(1, False)
        d.event("onDrop", drag_start)

        def moved() -> bool:
            ids = [b["id"] for b in page()["content"]]
            return ids.index(code["id"]) < ids.index(parent["id"])

        wait_for(app, "drag saved before todo", lambda: True if moved() else None)
        d.key("z", "Control_L")
        wait_for(app, "undo reordered blocks", lambda: True if not moved() else None)
        d.key("y", "Control_L")
        wait_for(app, "redo reordered blocks", lambda: True if moved() else None)
        d.hit("block-" + para["id"])
        d.key("Home", "Control_L")
        for _ in "Read":
            d.key("Right", "Shift_L")
        d.hit("format-comment")
        thread = para["id"]
        d.hit("comment-body-" + thread)
        d.type("Reviewed?")
        d.hit("comment-post-" + thread)
        wait_for(app, "selected-text comment", lambda: next((c for c in comments() if c["anchor"] == "Read"), None))
        d.hit("comment-reply-" + thread)
        d.hit("comment-body-" + thread)
        d.type("Ready.")
        d.hit("comment-post-" + thread)
        wait_for(app, "reply persisted", lambda: True if [c["body"] for c in comments()] == ["Reviewed?", "Ready."] else None)
        shot("comments")
        author = cast(dict[str, str], api("/api/identity")).get("name") or "me"
        day = date.today().isoformat()
        expected = (f"# Release notes\n\n## Café rollout\nRead the **brief** and [guide](https://example.org).\n"
                    f"```ts\nconst ready = true;\n```\n- [ ] Review {{{{trame:created_at={day}}}}}\n"
                    f"  - [ ] Verify {{{{trame:created_at={day}}}}}\n```decision\nShip today?\nPreview\nStable\n"
                    f"{{{{trame:answer=Preview}}}} {{{{trame:answered_by={author}}}}} {{{{trame:completed_at={day}}}}}\n```\n"
                    "```mermaid\nflowchart LR\n  Review --> Ship\n```\n")
        actual = markdown(page())
        if actual != expected:
            raise RuntimeError(f"Markdown mismatch. Expected {expected!r}, got {actual!r}")
        print("API Markdown verified:\n" + actual, flush=True)
        if reference:
            subprocess.run(["node", ROOT / "scripts/capture-page-reference.mjs", reference, origin, page_id,
                            "Release notes", SHOTS / "ref-m6.png", "Café rollout"], check=True, timeout=60)
        verify_editor_contracts(d, app, api, page_id, thread)
        d.hit("block-" + para["id"])
        d.center("editor-" + para["id"])
        d.key("End", "Control_L")
        d.key("Down", "Shift_L")
        d.key("c", "Control_L")
        selected_markdown = para["text"] + "\n" + code["text"] + "\n"
        d.wait(lambda: subprocess.check_output(["xsel", "--clipboard", "--output"], timeout=3).decode() == selected_markdown,
               f"cross-block clipboard {selected_markdown!r}")
        d.key("Escape")
        d.hit("drag-" + diagram["id"])
        d.hit("edit-" + diagram["id"])
        d.center("editor-" + diagram["id"])
        d.key("a", "Control_L")
        d.paste(diagram["text"].replace("Review --> Ship", "Review --> Publish"))
        contains("Review --> Publish")
        d.key("z", "Control_L")
        contains("Review --> Ship")
        d.key("Escape")
        verify_html(d, app, api, page_id)
        verify_plugin(d, app, api, shot)
        measure_typing(d, app, api)
        d.hit("page-tree-" + page_id, sidebar=True)
        d.center("block-" + para["id"])
        if markdown(page()) != expected or len(comments()) != 2:
            raise RuntimeError("Reopened document differs from its saved version")
        d.hit("append-block")
        d.type("/database")
        d.hit("slash-database")
        db_id = wait_for(app, "saved database block", lambda: next(
            (b["db_id"] for b in page()["content"] if b["type"] == "database"), None))

        def row_count() -> int:
            return len(cast(dict[str, list[object]], api("/api/udb/" + db_id))["rows"])

        before = row_count()
        # a page database reads as tabs and rows until Edit, which brings its New row
        d.hit("udb-edit-toggle")
        d.hit("udb-new-row-inline")
        wait_for(app, "row created from the embedded editor", lambda: True if row_count() == before + 1 else None)
        d.center("udb-row-panel")
        shot("embedded-database")
    except Exception:
        if "page_id" in locals() and app.poll() is None:
            print("API state at failure:", page()["content"], flush=True)
        raise
    finally:
        d.close()


def main() -> None:
    parser = argparse.ArgumentParser(description="Verify the native page editor on a fresh isolated demo.")
    parser.add_argument("--binary", type=Path, default=ROOT.parents[1] / "target/release/trame-desktop")
    parser.add_argument("--reference", type=Path, help="Optional built upstream app/web directory")
    parser.add_argument("--typing-only", action="store_true", help="Run the 500-block input latency benchmark alone")
    args = parser.parse_args()
    if [os.getenv(k) for k in ("TRAME_ISOLATED", "TRAME_DEMO", "TRACKER_PORT")] != ["1", "1", "0"]:
        parser.error("Launch through scripts/headless.sh --editing")
    port_file = Path(os.environ["TRAME_LOCAL_DIR"]) / "demo/port.json"
    if port_file.exists():
        parser.error("Expected a fresh ephemeral database")
    if not args.typing_only:
        web = port_file.parent / "plugins/web"
        web.mkdir(parents=True, exist_ok=True)
        (web / "plugins.js").write_text("""window.__trameRuntimePlugins.push({
  id: "editor-fixture",
  PageHeader: ({page}) => page.title === "Plugin block" && __trame.React.createElement(
    "span", {id: "header-" + page.content[1].text}, page.content[1].text
  ),
  blocks: [{
    type: "editor-counter", create: () => ({count: 0}),
    View: ({block, onPatch}) => __trame.React.createElement("button", {
      id: "plugin-count-" + block.count, onClick: () => onPatch({count: block.count + 1}),
    }, "Count " + block.count),
  }],
});""")
    if args.reference:
        os.environ["TRAME_WEB_DIR"] = str(args.reference.resolve() / "dist")
    capture.WINDOW_TITLE = "Trame"
    capture.WINDOW_SIZE = SIZE
    capture.DISPLAY_SIZE = (1600, 1000)
    SHOTS.mkdir(parents=True, exist_ok=True)
    log = SHOTS / "m6.log"
    with running(["kwin_x11", "--replace"], SHOTS / "m6-kwin.log") as wm:
        wait_for_wm(wm)
        subprocess.run(["setxkbmap", "-layout", "us", "-variant", "intl"], check=True)
        with running([args.binary.resolve()], log) as app:
            verify(app, log, port_file, args.reference, args.typing_only)


if __name__ == "__main__":
    main()
