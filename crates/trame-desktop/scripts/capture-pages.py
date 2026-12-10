import argparse
import json
import os
import re
import statistics
import subprocess
import time
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import NotRequired, TypedDict, cast

import capture
from capture import ROOT, SHOTS, running, wait_for_wm, xclick
from capture_m1b import GalleryDriver
from capture_workspace import Api, SIZE, open_api, seeded_board, settled_bounds, settled_image, wait_for


class DemoPage(TypedDict):
    id: str
    title: str
    kind: str


class Database(TypedDict):
    id: str
    name: str
    row_count: int
    page_id: NotRequired[str | None]


class Row(TypedDict):
    id: str


class DatabaseDetail(TypedDict):
    rows: list[Row]


class StoredBlock(TypedDict):
    type: str
    id: NotRequired[str]
    text: NotRequired[str]
    done: NotRequired[bool]


class PageDetail(TypedDict):
    content: list[StoredBlock]
    databases: list[Database]
    children: list[Row]


def fixture(api: Api, release: str, database: str) -> str:
    def text(key: str, value: str, kind: str = "text", **fields: object) -> dict[str, object]:
        return {"id": key, "type": kind, "text": value, **fields}

    blocks = [
        text("summary", "Launch criteria", "heading"),
        text("intro", f"Release readiness for the **desktop client**. See the [release plan](trame://page/{release}) and [documentation](https://example.com/docs)."),
        text("coverage", "Validation {{green:On track}}", "heading"),
        text("todos", "Complete the release checklist", "todo", done=False),
        text("nested", "Verify offline sync {{trame:due=2026-11-30}}", "todo", indent=1, done=False),
        text("ordered", "Record the test results", "todo", numbered=True, done=True),
        text("list", "- Linux and macOS package checks\n- Signing and release notes\n  - [ ] Verify the changelog"),
        text("matrix", "| Platform | Channel | Status |\n| :--- | :--- | ---: |\n| Linux | Preview | {{green:Passed}} |\n| macOS | Internal | {{yellow:In review}} |"),
        text("metrics", "```cards\n42 | Checks passed | green\n3 | Platforms | copper\n1 | Review pending | yellow\n```"),
        text("code", '```ts\nconst channel = "preview";\nexport function ready(pending: number) {\n  return pending === 0;\n}\n```'),
        text("decision", "```decision\nWhich release channel should ship first?\nPreview | recommended\nStable\n```"),
        text("graph", "```graph\nbuild[Build|Desktop client] -> test[Verify|Package checks] : artifact\ntest -> publish[Publish|Preview channel] : approval\nstep Validate: build>test\n  Verify the signed package.\n```"),
        text("mermaid", "```mermaid\nflowchart LR\n    Preview --> Stable\n```"),
        text("drawing", '```excalidraw\n{"type":"excalidraw","elements":[]}\n```'),
        {"id": "html", "type": "html", "html": "<h2>Release notes</h2><p>Preview build</p>"},
        {"id": "embed", "type": "embed", "url": "https://example.com/status"},
        text("linux", "Linux {{tab}}", "heading"),
        text("linux-package", "Debian package verified."),
        text("mac", "macOS {{tab}}", "heading"),
        text("mac-package", "Universal application bundle verified."),
        text("related", f"[View release checklist](trame://page/{release})"),
        text("external", "[Public release notes](https://example.com/docs)"),
        text("notes", "Build notes {{fold}}", "heading"),
        text("notes-body", "> Artifacts use reproducible build inputs."),
        text("archive", "Run history {{tab}}", "heading"),
        {"id": "placed-db", "type": "database", "db_id": database},
        {"id": "reports-folder", "type": "folder", "path": "", "view": "list"},
        text("runs", "Verification log", "heading"),
        *[text(f"run-{i}", f"Run {i+1:03d} · Package verified on the preview channel.") for i in range(100)],
    ]
    page = cast(dict[str, str], api("/api/pages", {"title": "Desktop release review", "content": blocks}))["id"]
    child = cast(dict[str, str], api("/api/pages", {"parent_id": page, "title": "Packaging notes"}))["id"]
    api(f"/api/pages/{page}", {"content": [*blocks, {"type": "subpage", "page_id": child}]})
    for author, body in [
        ("Mina", "Can we ship the preview before the macOS review is complete?"),
        ("Owen", "Yes. The preview is opt-in and the stable channel stays pinned."),
    ]:
        api("/api/comments", {"page_id": page, "block_id": "intro", "anchor": "desktop client", "author": author, "body": body})
    return page


# Demo pages covering the page dialect, each short enough for one 1440x900 screen.
DIALECT: dict[str, tuple[str, str, str]] = {
    "text": ("Dialect: text", "Overview", """\
## Overview

Release readiness for the **desktop client**, with *italic* notes, ~~dropped~~ scope, `inline code` \
and a [documentation link](https://example.com/docs).

Symbols → ✓ ⚑ ⌗ ✦ ◌ ☸ ⎈ ✅ ⭐ ❌ ☸️ end

### Status {{green:done}}

Build {{green:done}} · QA {{yellow:in review}} · Docs {{red:blocked}} · Infra {{copper:queued}} · Later {{gray:parked}}

- Linux and macOS package checks
- Signing with `gpg` and release notes
  - Nested changelog review
- Final sign-off

1. Freeze the branch
2. Tag the release

- [ ] Complete the release checklist
- [x] Verify offline sync
  - [ ] Nested follow-up

> Artifacts use reproducible build inputs.
> A second quoted line with a [link](https://example.com).

Closing paragraph after the quote.
"""),
    "fences": ("Dialect: fences", "Metrics", """\
## Metrics

```cards
42 | Checks passed | green
3 | Platforms | copper
1 | Review pending | yellow
7 | Open issues | red
```

```decision
Which release channel should ship first?
Preview | recommended
Stable
```

| Platform | Channel | Status |
| :--- | :--- | ---: |
| Linux | Preview | {{green:Passed}} |
| macOS | Internal | {{yellow:In review}} |
| Windows | Later | {{gray:Skipped}} |

```ts
const channel = "preview";
export function ready(pending: number) {
  return pending === 0;
}
```
"""),
    "sections": ("Dialect: sections", "Linux", """\
## Linux {{tab}}

Debian package verified with `dpkg -I`.

## macOS {{tab}}

Universal bundle verified.

## Windows {{tab}}

Installer pending.

## Build notes {{fold}}

> Artifacts use reproducible build inputs.

## Release notes {{fold}}

The preview is opt-in.
"""),
    # an auto table sized by its content, and one wider than the text column
    "tables": ("Dialect: tables", "Narrow", """\
## Narrow

| Platform | Channel | Status |
| :--- | :--- | ---: |
| Linux | Preview | passed |
| macOS | Internal review with a longer note on signing | in review |

## Wide

| Column 1 | Column 2 | Column 3 | Column 4 | Column 5 | Column 6 | Column 7 | Column 8 | Column 9 | Column 10 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Value 1 is long | Value 2 is long | Value 3 is long | Value 4 is long | Value 5 is long | Value 6 is long | Value 7 is long | Value 8 is long | Value 9 is long | Value 10 is long |
"""),
}


def dialect_blocks(reference: Path, title: str, markdown: str) -> list[object]:
    """Split Markdown into page blocks with the reference's own parser, as tramecli does."""
    script = ('const {markdownToPageBlocks} = await import(process.argv[1]); let s = ""; '
              'process.stdin.on("data", (d) => s += d).on("end", () => '
              'console.log(JSON.stringify(markdownToPageBlocks(s, process.argv[2]))));')
    parser = (reference / "../../core/page-markdown.ts").resolve()
    output = subprocess.run(["node", "--experimental-strip-types", "--no-warnings", "--input-type=module", "-e", script,
                             parser, title], input=markdown, capture_output=True, text=True, check=True, timeout=30)
    return cast(list[object], json.loads(output.stdout))


def run(app: subprocess.Popen[bytes], log: Path, port_file: Path, reference: Path | None, opened: Path,
        parity: str | None = None, suffix: str = "", scroll_page: Path | None = None) -> None:
    bounds = settled_bounds(app)
    driver = GalleryDriver(log, bounds[:2], SHOTS, capture.snapshot)

    def save(name: str) -> None:
        image = settled_image(app, bounds)
        if image.size != SIZE:
            raise RuntimeError(f"Unexpected screenshot size: {image.size}")
        name = name.removesuffix(".png") + suffix + ".png"
        image.save(SHOTS / name)
        print(name, flush=True)

    def wheel(direction: int, count: int, x: int = 900, y: int = 530) -> None:
        driver.move(x, y)
        for _ in range(count):
            driver.button(direction, True)
            driver.button(direction, False)
            time.sleep(0.018)

    def scroll_stats(label: str) -> None:
        """Wheel down then up over the page, and print the wheel-to-paint samples."""
        settled_image(app, bounds)
        start = len(driver.logs())
        wheel(5, 40)
        wheel(4, 40)
        time.sleep(0.5)
        samples = [tuple(map(int, m)) for m in re.findall(
            r"trame_scroll_frame_us=(\d+) input_to_paint_us=(\d+) frame_interval_us=(\d+)", driver.logs()[start:])]
        if len(samples) < 10:
            raise RuntimeError(f"Only {len(samples)} scroll samples")
        for name, series in zip(("draw", "input_to_paint", "paint_interval"), zip(*samples), strict=True):
            values = sorted(v / 1000 for v in series[1:] if v)
            print(f"{label}scroll_{name} n={len(values)} p50_ms={statistics.median(values):.2f} "
                  f"p95_ms={values[int(.95*(len(values)-1))]:.2f} max_ms={values[-1]:.2f}", flush=True)

    def reveal(name: str, *, sidebar: bool = False, target: int = 480, tolerance: int = 260) -> None:
        driver.wait(lambda: name in driver.rects(), name)
        for _ in range(110):
            rect = driver.rects().get(name)
            if rect is None:
                driver.wait(lambda: name in driver.rects(), name)
                continue
            _, y, _, height = rect
            center = y + height / 2
            if max(125, target - tolerance) <= center <= min(870, target + tolerance):
                return
            wheel(5 if center > target else 4, 1, 160 if sidebar else 1220, 500)
            deadline = time.monotonic() + 0.7
            # A layout shift can push the target out of the painted bounds for a frame.
            while (now := driver.rects().get(name)) and now[1] == y and time.monotonic() < deadline:
                time.sleep(0.025)
            if tolerance < 260:
                settled_image(app, bounds)
            else:
                time.sleep(0.035)
            # At either end the target can still be comfortably inside the window.
            after = driver.rects().get(name)
            if after and y == after[1] and 100 < center < 870:
                return
        raise RuntimeError(f"Cannot reveal {name}: {driver.rects().get(name)}")

    def click(name: str, *, sidebar: bool = False, target: int = 480) -> None:
        reveal(name, sidebar=sidebar, target=target)
        settled_image(app, bounds)
        driver.click(name)

    def click_link(block: str) -> None:
        reveal(block)
        settled_image(app, bounds)
        x, y, _, h = driver.rects()[block]
        driver.move(x + 12, y + h / 2)
        driver.button(1, True)
        driver.button(1, False)

    def toggle_comments(shown: bool) -> None:
        """The toolbar lands once the comments load and can shift the page: click it settled, once more if it missed."""
        for attempt in range(2):
            click("page-comments-toggle", target=300)
            try:
                driver.wait(lambda: ("comments-panel" in driver.rects()) == shown, "comment panel " + ("open" if shown else "closed"))
                return
            except RuntimeError:
                if attempt:
                    raise
                print("comment toggle missed; clicking again", flush=True)

    def navigate(page_id: str, read: bool = True) -> None:
        name = "page-tree-" + page_id
        wait_for(app, name, lambda: True if name in driver.rects() else None)
        click(name, sidebar=True)
        driver.wait(lambda: "page-view-" + page_id in driver.rects(), "page " + page_id)
        if read:
            click("page-more")
            click("page-edit-toggle")
        driver.move(1200, 60)

    def open_page(page: str) -> None:
        if cast(dict[str, object], api("/api/open", {"page_id": page})).get("opened") is not True:
            raise RuntimeError("POST /api/open did not reach the window")
        driver.wait(lambda: "page-view-" + page in driver.rects(), "page " + page)

    def page_actions(page: str, project: str) -> None:
        """The ⋯ menu: copy id in place, Show as Markdown, then a project's page to a story and a page below it to a card."""
        click("page-more")
        click("page-copy-id")
        wait_for(app, "page id on the clipboard", lambda: True if subprocess.run(
            ["xsel", "-o", "-b"], capture_output=True, text=True, timeout=5).stdout == page else None)
        if "page-copy-id" not in driver.rects():
            raise RuntimeError("Copy page id closed the menu instead of confirming in it")
        click("page-show-markdown")
        driver.wait(lambda: "page-markdown" in driver.rects(), "Markdown panel")
        click("page-markdown-close")
        driver.wait(lambda: "page-markdown" not in driver.rects(), "Markdown panel closed")
        # a story lives under a project
        story = cast(dict[str, str], api("/api/pages", {"parent_id": project, "title": "Story probe"}))["id"]
        open_page(story)
        click("page-more")
        click("page-to-story")
        wait_for(app, "page converted to a story", lambda: True if cast(dict[str, str], api(f"/api/pages/{story}"))["kind"] == "story" else None)
        below = cast(dict[str, str], api("/api/pages", {"parent_id": story, "title": "Convert probe"}))["id"]
        open_page(below)
        click("page-more")
        driver.wait(lambda: "page-to-session" in driver.rects(), "Convert to session")
        if "page-to-story" in driver.rects():
            raise RuntimeError("A page under a story offers Convert to user story")
        click("page-to-session")
        wait_for(app, "page converted to a card", lambda: True if any(
            s.get("specs_page_id") == below for s in cast(list[dict[str, object]], api("/api/board")["sessions"])) else None)
        print("page actions: copy id, Markdown, to story, to session", flush=True)

    try:
        origin, api = open_api(app, port_file)
        board = wait_for(app, "seeded demo", lambda: seeded_board(api))
        if scroll_page:
            blocks = cast(PageDetail, json.loads(scroll_page.read_text()))["content"]
            page_id = cast(dict[str, str], api("/api/pages", {"title": "Scroll probe", "content": blocks}))["id"]
            navigate(page_id, read=False)
            scroll_stats("edit_")
            click("page-more")
            click("page-edit-toggle")
            driver.move(900, 530)
            scroll_stats("read_")
            return
        if parity:
            if reference is None:
                raise RuntimeError("--parity needs --reference")
            for name, (title, heading, markdown) in DIALECT.items():
                blocks = dialect_blocks(reference, title, markdown)
                page_id = cast(dict[str, str], api("/api/pages", {"title": title, "content": blocks}))["id"]
                navigate(page_id, read=False)
                shot = f"parity-{name}" + ("" if parity == "dark" else f"-{parity}")
                save(f"{shot}.png")
                subprocess.run(["node", ROOT / "scripts/capture-page-reference.mjs", reference, origin, page_id,
                                title, SHOTS / f"{shot}-ref.png", heading, parity], check=True, timeout=60)
            return
        pages = cast(list[DemoPage], api("/api/pages"))
        release = next(p for p in pages if p["title"].startswith("Release plan"))
        evals = next(p for p in pages if p["title"] == "Agent evals")
        dbs = cast(PageDetail, api(f"/api/pages/{evals['id']}"))["databases"]
        page_id = fixture(api, release["id"], dbs[0]["id"])

        navigate(release["id"])
        driver.wait(lambda: "block-b8" in driver.rects(), "release checklist")
        save("m5-page.png")
        if reference is not None:
            subprocess.run(["node", ROOT / "scripts/capture-page-reference.mjs", reference, origin, release["id"],
                            release["title"], SHOTS / "ref-page.png"], check=True, timeout=60)
        navigate(evals["id"])
        for db in dbs:
            driver.wait(lambda: "page-database-" + db["id"] in driver.rects(), db["name"])
            rows = cast(DatabaseDetail, api("/api/udb/" + db["id"]))["rows"]
            if not rows:
                raise RuntimeError("Empty demo database")
            driver.wait(lambda: any(key in driver.rects() for key in ("page-database-row-" + rows[0]["id"], "udb-chart", "udb-board", "udb-summary")), "rendered database view")
            save("m5-evals.png")
            print(f"database={db['name']} rows={len(rows)}", flush=True)
        click("expand-page-" + evals["id"], sidebar=True)
        click("sidebar-db-" + dbs[0]["id"], sidebar=True)
        driver.wait(lambda: "page-database-" + dbs[0]["id"] in driver.rects(), "sidebar database view")
        loose = next(db for db in cast(list[Database], api("/api/udb")) if not db.get("page_id"))
        click("sidebar-db-" + loose["id"], sidebar=True)
        driver.wait(lambda: "page-database-table-" + loose["id"] in driver.rects(), "standalone database")
        project_id = board["projects"][0]["id"]
        navigate(project_id)
        driver.wait(lambda: "project-page" in driver.rects(), "project children")
        save("m5-project.png")
        children = cast(PageDetail, api(f"/api/pages/{project_id}"))["children"]
        if children:
            click("expand-page-" + project_id, sidebar=True)
            navigate(children[0]["id"])
            click("expand-page-" + project_id, sidebar=True)
        for project in board["projects"][1:]:
            navigate(project["id"])
            driver.wait(lambda: "project-page" in driver.rects(), project["name"])
        navigate(page_id)
        save("m5-blocks-1.png")
        toggle_comments(True)
        save("m5-comments.png")
        toggle_comments(False)
        click("todo-todos")

        def content() -> list[StoredBlock]:
            return cast(PageDetail, api(f"/api/pages/{page_id}"))["content"]

        wait_for(app, "persisted todo", lambda: True if any(
            b.get("id") == "todos" and b.get("done") and "{{trame:completed_at=" in b.get("text", "")
            for b in content()
        ) else None)
        updated = content()
        parent = next(i for i, b in enumerate(updated) if b.get("id") == "todos")
        if updated[parent+1].get("id") != "nested":
            raise RuntimeError("The parent todo lost its nested item")
        click("decision-0")
        wait_for(app, "decision persisted", lambda: True if "{{trame:answer=Preview}}" in next(b["text"] for b in content() if b.get("id") == "decision") else None)
        # mermaid renders in a live preview, as in v0.38 (no browser fallback)
        reveal("block-mermaid", target=415, tolerance=45)
        save("m5-blocks-2.png")
        click("tab-linux-1")
        driver.wait(lambda: "block-mac-package" in driver.rects() and "block-linux-package" not in driver.rects(), "second tab")
        click("fold-notes")
        driver.wait(lambda: "block-notes-body" in driver.rects(), "expanded fold")
        click_link("block-external")
        wait_for(app, "external link handoff", lambda: True if opened.exists() and opened.read_text().strip() == "https://example.com/docs" else None)
        click_link("block-related")
        driver.wait(lambda: "page-view-" + release["id"] in driver.rects(), "internal page link")
        driver.key("Left", "Alt_L")
        driver.wait(lambda: "page-view-" + page_id in driver.rects(), "page history")
        click("page-more")
        click("page-edit-toggle")
        reveal("block-run-15")
        settled_image(app, bounds)
        previous = driver.rects()["block-run-99"][1]
        start = len(driver.logs())
        wheel(5, 36)
        wheel(4, 30)
        wheel(5, 35)
        driver.wait(lambda: driver.rects()["block-run-99"][1] < previous - 300, "scroll on long page")
        samples = [tuple(map(int, m)) for m in re.findall(
            r"trame_scroll_frame_us=(\d+) input_to_paint_us=(\d+) frame_interval_us=(\d+)", driver.logs()[start:])]
        if len(samples) < 10:
            raise RuntimeError(f"Only {len(samples)} scroll samples")
        for name, series in zip(("draw", "input_to_paint", "paint_interval"), zip(*samples), strict=True):
            values = sorted(v / 1000 for v in series[1:] if v)
            print(f"scroll_{name} n={len(values)} p50_ms={statistics.median(values):.2f} p95_ms={values[int(.95*(len(values)-1))]:.2f}", flush=True)
        child_id = cast(PageDetail, api(f"/api/pages/{page_id}"))["children"][0]["id"]
        click("page-child-" + child_id)
        driver.wait(lambda: "page-view-" + child_id in driver.rects(), "last block opens its subpage")
        page_actions(child_id, board["projects"][0]["id"])
        print(f"verified {len(updated)} blocks, 2 comments, {len(board['projects'])} projects and {len(dbs)} attached databases", flush=True)
        pg_pid = int((port_file.parent / "postgres/postmaster.pid").read_text().splitlines()[0])
        supervisor = int(Path(f"/proc/{pg_pid}/stat").read_text().rsplit(")", 1)[1].split()[1])
        xclick(bounds[2] - 12, bounds[1] - 12)
        if app.wait(timeout=12) != 0 or port_file.exists() or any(Path(f"/proc/{pid}").exists() for pid in (pg_pid, supervisor)):
            raise RuntimeError("The isolated backend did not shut down")
    finally:
        driver.close()


def main() -> None:
    parser = argparse.ArgumentParser(description="Capture native read-mode pages and a same-backend web reference.")
    parser.add_argument("--reference", type=Path, help="Built upstream app/web directory for comparison")
    parser.add_argument("--binary", type=Path, default=ROOT.parents[1] / "target/release/trame-desktop")
    parser.add_argument("--parity", choices=("dark", "light"), help="Only capture the dialect demo pages on both sides")
    parser.add_argument("--theme", choices=("dark", "light"), help="Theme of the full capture")
    parser.add_argument("--scroll-page", type=Path, help="A page's JSON (GET /api/pages/ID): only time scrolling it in both modes")
    args = parser.parse_args()
    reference = args.reference.resolve() if args.reference else None
    if reference is not None:
        if not (reference / "dist/index.html").is_file():
            parser.error("The reference web UI must be built first")
        os.environ["TRAME_WEB_DIR"] = str(reference / "dist")
    if [os.getenv(k) for k in ("TRAME_ISOLATED", "TRAME_DEMO", "TRACKER_PORT")] != ["1", "1", "0"]:
        parser.error("Launch through scripts/headless.sh --pages")
    port_file = Path(os.environ["TRAME_LOCAL_DIR"]) / "demo/port.json"
    if port_file.exists():
        parser.error("Expected a fresh isolated database")
    if theme := args.parity or args.theme:
        appearance = json.dumps({"theme": theme, "scale": 1})
        (Path(os.environ["TRAME_LOCAL_DIR"]) / "gpui-preferences.json").write_text(
            json.dumps({"trame:native-appearance": appearance}))
    os.environ.update(TRAME_DESKTOP_TRACE_SCROLL_FRAMES="1", TRAME_DESKTOP_DISABLE_WEBVIEW="1")
    capture.WINDOW_TITLE = "Trame"
    capture.WINDOW_SIZE = SIZE
    capture.DISPLAY_SIZE = (1600, 1000)
    SHOTS.mkdir(parents=True, exist_ok=True)
    suffix = "-dark" if args.theme == "dark" and not args.parity else ""
    log = SHOTS / f"m5{suffix}.log"
    with TemporaryDirectory(dir=ROOT / ".scratch") as private:
        # headless.sh's xdg-open shim records each handoff here.
        opened = Path(private) / "opened"
        os.environ["TRAME_TEST_OPENED"] = str(opened)
        with running(["kwin_x11", "--replace"], SHOTS / "m5-kwin.log") as wm:
            wait_for_wm(wm)
            with running([args.binary.resolve()], log) as app:
                run(app, log, port_file, reference, opened, args.parity, suffix,
                    args.scroll_page.resolve() if args.scroll_page else None)


if __name__ == "__main__":
    main()
