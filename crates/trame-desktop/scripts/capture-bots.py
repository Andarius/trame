import argparse
import json
import os
import subprocess
import time
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import Request, urlopen

import capture
from capture import ROOT, running, wait_for_wm
from capture_m1b import GalleryDriver
from capture_workspace import SIZE, open_api, seeded_board, settled_bounds, settled_image, wait_for

OUT = ROOT / ".scratch" / "parity-agents2" / "bots"
SAVED = capture.SHOTS / "bot-icon.png"
PICTURE = capture.SHOTS / "bot-picture.png"
# the app-level token names its app, which opens the install page
APP_TOKEN, BOT_TOKEN = "xapp-1-A0AB12CD3-1-9f8e7d", "xoxb9Z8Y7X6W"
# (name, face, hue, role, agent)
BOTS = [
    ("triage", "s1", 28, "Triages failing checks and opens a fix PR", "claude"),
    ("docs-sync", "f2", 200, "Keeps the docs in step with the code", "codex"),
    ("release-notes", "b3", 320, "Drafts release notes from merged PRs", "pi"),
    ("lint-bot", "c4", 130, "", "codex"),
]


def picture() -> None:
    """A photo-like PNG over 256 KiB, so the upload has to shrink it."""
    import random

    from PIL import Image, ImageDraw

    rng = random.Random(7)
    image = Image.linear_gradient("L").resize((900, 900)).convert("RGB")
    draw = ImageDraw.Draw(image)
    for _ in range(60):
        x, y, r = rng.randrange(900), rng.randrange(900), rng.randrange(20, 160)
        draw.ellipse((x - r, y - r, x + r, y + r), fill=(rng.randrange(256), rng.randrange(120, 256), rng.randrange(256)))
    noise = Image.effect_noise((900, 900), 24).convert("RGB")
    Image.blend(image, noise, 0.15).save(PICTURE)


def has_image(origin: str, bot: str) -> bool:
    token = json.load(urlopen(origin + "/api/term/token"))["token"]
    bots = json.load(urlopen(Request(origin + "/api/agent/bots", headers={"x-trame-term": token})))
    return any(b["id"] == bot and b["hasImage"] for b in bots)


def seed_bots(origin: str) -> list[dict[str, str]]:
    """Create the bots through the dev backend's own API; no Slack, no runs."""
    token = json.load(urlopen(origin + "/api/term/token"))["token"]
    made = []
    for name, face, hue, role, provider in BOTS:
        body = {"name": name, "face": face, "hue": hue, "role": role, "provider": provider}
        if provider == "claude":
            body["mode"] = "auto"
        request = Request(origin + "/api/agent/bots", json.dumps(body).encode(),
                          {"content-type": "application/json", "x-trame-term": token})
        try:
            made.append(json.load(urlopen(request)))
        except HTTPError as error:
            raise RuntimeError(f"{error} {error.read().decode()}") from error
    return made


# Each step: (screenshot name, native clicks (element ids), web steps (test selectors as `kind:text`))
def steps(bots: list[dict[str, str]]) -> list[tuple[str, list[str], list[str], str]]:
    first, second = bots[0]["id"], bots[1]["id"]
    avatar = "label:change the face, color or picture"
    return [
        ("all", ["bots-all"], ["text:All bots"], "all-bots"),
        ("new", ["bots-new"], ["text:+"], "bot-create"),
        ("new-look", ["bots-new", "bot-create-look"], ["text:+", "label:change the look"], "face-s1"),
        ("overview", [f"bot-row-{first}"], [f"text:{BOTS[0][0]}"], "bot-page"),
        ("wiring", [f"bot-row-{first}", "bot-tab-wiring"], [f"text:{BOTS[0][0]}", "tab:Wiring"], "bot-wiring"),
        ("settings", [f"bot-row-{first}", "bot-tab-settings"], [f"text:{BOTS[0][0]}", "tab:Settings"], "bot-settings"),
        ("slack", [f"bot-row-{first}", "bot-way-slack"], [f"text:{BOTS[0][0]}", "btn:^Slack"], "bot-way-slack"),
        # Native only: the other way in, for a Slack app that exists already.
        ("slack-existing", [f"bot-row-{first}", "bot-way-slack", "bot-slack-existing"], [], "bot-slack-install"),
        ("run", [f"bot-row-{first}", "bot-run-now"], [f"text:{BOTS[0][0]}", "btn:Run now"], "bot-run-task"),
        ("trust", [f"bot-row-{first}", "bot-trust"], [f"text:{BOTS[0][0]}", "btn:Sandboxed|Not sandboxed"], "bot-trust"),
        # Native only: the host writes the icon where TRAME_DESKTOP_SAVE_PATH says instead of opening the dialog.
        ("download", [f"bot-row-{first}", "bot-way-slack", "bot-slack-icon"], [], "bot-way-slack"),
        ("slack-typed", [f"bot-row-{first}", "bot-way-slack", f"type:bot-slack-app-token:{APP_TOKEN}",
                         f"type:bot-slack-bot-token:{BOT_TOKEN}"],
         [f"text:{BOTS[0][0]}", "btn:^Slack", f"fill:app-level token={APP_TOKEN}", f"fill:bot token={BOT_TOKEN}"],
         "bot-slack-bot-token"),
        ("avatar", [f"bot-row-{first}", "bot-avatar"], [f"text:{BOTS[0][0]}", avatar], "bot-avatar-upload"),
        # The second bot takes the picture, so the first one's screens stay the same for the reference.
        ("picture", [f"bot-row-{second}", "bot-avatar", "bot-avatar-upload"], [f"text:{BOTS[1][0]}", avatar, f"file:{PICTURE}"],
         "bot-avatar-upload"),
        # Native only: Enter in a Settings field saves the form.
        ("settings-enter", [f"bot-row-{first}", "bot-tab-settings", "type:bot-settings-role:x\n"], [], "bot-settings"),
    ]


def run(app: subprocess.Popen[bytes], log: Path, port_file: Path, reference: Path | None, theme: str) -> None:
    bounds = settled_bounds(app)
    driver = GalleryDriver(log, bounds[:2], capture.SHOTS, capture.snapshot)
    only = os.environ.get("BOTS_ONLY")
    try:
        origin, api = open_api(app, port_file)
        wait_for(app, "seeded demo", lambda: seeded_board(api))
        bots = seed_bots(origin)
        driver.click("bots-toggle")
        driver.wait(lambda: "bots-all" in driver.rects() or "bots-new" in driver.rects(), "bots section")
        for name, native, web, ready in steps(bots):
            if only and name not in only.split(","):
                continue
            for element in (["bots-all"] if name not in ("all", "new") else []) + native:
                if element.startswith("type:"):
                    _, target, text = element.split(":", 2)
                    driver.click(target)
                    driver.key("End")
                    for char in text:
                        if char.isupper():
                            driver.key(char.lower(), "Shift_L")
                        else:
                            driver.key({"\n": "Return", "-": "minus"}.get(char, char))
                else:
                    driver.click(element)
                time.sleep(0.4)
            if name == "download":
                wait_for(app, "the saved icon", lambda: SAVED.exists() and SAVED.stat().st_size > 0 or time.sleep(0.2))
                from PIL import Image
                with Image.open(SAVED) as icon:
                    if icon.format != "PNG" or icon.size != (512, 512):
                        raise RuntimeError(f"Unexpected icon {icon.format} {icon.size}")
                    icon.convert("RGBA").save(OUT / f"icon-{theme}.png")
            if name == "settings-enter":
                token = json.load(urlopen(origin + "/api/term/token"))["token"]
                request = Request(origin + "/api/agent/bots", headers={"x-trame-term": token})
                wait_for(app, "the saved role", lambda: any(b["id"] == bots[0]["id"] and b["role"].endswith("x") for b in json.load(urlopen(request))) or time.sleep(0.2))
            if name == "picture":
                wait_for(app, "the uploaded picture", lambda: has_image(origin, bots[1]["id"]) or time.sleep(0.2))
                time.sleep(1.5)
            driver.wait(lambda: ready in driver.rects(), ready)
            time.sleep(1.2)
            driver.move(5, 5)
            image = settled_image(app, bounds)
            if image.size != SIZE:
                raise RuntimeError(f"Unexpected screenshot size: {image.size}")
            path = OUT / f"{name}-{theme}{'' if SIZE[0] == 1440 else f'-{SIZE[0]}'}.png"
            image.save(path)
            print(path, flush=True)
            for element in reversed(native):
                if element in ("bot-run-now", "bot-trust", "bot-create-look", "bot-avatar"):
                    driver.key("Escape")
                    time.sleep(0.2)
                    break
        if reference is not None:
            subprocess.run(["node", ROOT / "scripts/capture-bots-reference.mjs", reference, origin, theme, OUT,
                            json.dumps([[n, w] for n, _, w, _ in steps(bots) if w and (not only or n in only.split(","))]),
                            str(SIZE[0]), str(SIZE[1])],
                           check=True, timeout=180)
    finally:
        driver.close()


def main() -> None:
    global SIZE
    parser = argparse.ArgumentParser(description="Capture native bots screens and a same-backend web reference.")
    parser.add_argument("--reference", type=Path, help="Built upstream app/web directory for comparison")
    parser.add_argument("--binary", type=Path, default=ROOT.parents[1] / "target/release/trame-desktop")
    parser.add_argument("--theme", choices=("dark", "light"), default="light")
    parser.add_argument("--width", type=int, default=SIZE[0], help="Window width; under ~1000 the panes reflow")
    args = parser.parse_args()
    reference = args.reference.resolve() if args.reference else None
    if reference is not None:
        if not (reference / "dist/index.html").is_file():
            parser.error("The reference web UI must be built first")
        os.environ["TRAME_WEB_DIR"] = str(reference / "dist")
    if [os.getenv(k) for k in ("TRAME_ISOLATED", "TRAME_DEMO", "TRACKER_PORT")] != ["1", "1", "0"]:
        parser.error("Launch through scripts/headless.sh --bots")
    port_file = Path(os.environ["TRAME_LOCAL_DIR"]) / "demo/port.json"
    if port_file.exists():
        parser.error("Expected a fresh isolated database")
    (Path(os.environ["TRAME_LOCAL_DIR"]) / "gpui-preferences.json").write_text(
        json.dumps({"trame:native-appearance": json.dumps({"theme": args.theme, "scale": 1})}))
    SIZE = (args.width, SIZE[1])
    os.environ.update(TRAME_DESKTOP_DISABLE_WEBVIEW="1", TRAME_DESKTOP_PICK_FILES=str(PICTURE),
                      TRAME_DESKTOP_SAVE_PATH=str(SAVED), TRAME_DESKTOP_WINDOW_SIZE=f"{SIZE[0]}x{SIZE[1]}")
    SAVED.unlink(missing_ok=True)
    capture.SHOTS.mkdir(parents=True, exist_ok=True)
    picture()
    capture.WINDOW_TITLE = "Trame"
    capture.WINDOW_SIZE = SIZE
    capture.DISPLAY_SIZE = (1600, 1000)
    capture.SHOTS.mkdir(parents=True, exist_ok=True)
    OUT.mkdir(parents=True, exist_ok=True)
    log = capture.SHOTS / "bots.log"
    with running(["kwin_x11", "--replace"], capture.SHOTS / "bots-kwin.log") as wm:
        wait_for_wm(wm)
        with running([args.binary.resolve()], log) as app:
            run(app, log, port_file, reference, args.theme)


if __name__ == "__main__":
    main()
