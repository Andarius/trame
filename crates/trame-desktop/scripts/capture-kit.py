import argparse
import os
import re
import time
from pathlib import Path

from PIL import Image

import capture
from capture import ROOT, SHOTS, running, wait_for_paint, wait_for_wm
from capture_m1b import GalleryDriver

OUT = ROOT / ".scratch" / "parity-renderer"


def main() -> None:
    parser = argparse.ArgumentParser(description="Capture the kit gallery's form controls and drive them with XTest.")
    parser.add_argument("--binary", type=Path, default=ROOT.parents[1] / "target/release/trame-desktop")
    parser.add_argument("--theme", choices=("light", "dark"), default="light")
    args = parser.parse_args()
    if os.environ.get("TRAME_DESKTOP_SCREEN") not in ("kit", "kit-dark"):
        parser.error("Launch through scripts/headless.sh --kit")
    os.environ.update(TRAME_DESKTOP_TRACE_XTEST="1", TRAME_DESKTOP_SCREEN="kit" if args.theme == "light" else "kit-dark")
    SHOTS.mkdir(parents=True, exist_ok=True)
    OUT.mkdir(parents=True, exist_ok=True)
    # The file input reads this path instead of opening the dialog.
    picture = SHOTS / "kit-picture.png"
    Image.new("RGB", (640, 320), (201, 138, 99)).save(picture)
    os.environ["TRAME_DESKTOP_PICK_FILES"] = str(picture)
    log = SHOTS / f"kit-{args.theme}.log"
    with running(["kwin_x11", "--replace"], SHOTS / "kit-kwin.log") as wm:
        wait_for_wm(wm)
        with running([args.binary.resolve()], log) as app:
            _, _, bounds = wait_for_paint(app, log)
            d = GalleryDriver(log, bounds[:2], SHOTS, capture.snapshot)
            try:
                def save(name: str) -> None:
                    time.sleep(0.4)
                    _, image = capture.snapshot()
                    x, y = d.origin
                    path = OUT / f"kit-{name}-{args.theme}.png"
                    image.crop((x, y, x + 900, y + 560)).save(path)
                    print(path, flush=True)

                save("gallery")
                x, y, w, h = d.rects()["kit-range"]
                d.move(x + w * 0.25, y + h / 2)
                d.button(1, True)
                for step in range(1, 11):
                    time.sleep(0.03)
                    d.move(x + w * (0.25 + step * 0.05), y + h / 2)
                d.button(1, False)
                d.wait(lambda: re.search(r'onChange \{"target":\{"value":"2[5-9]\d"', d.logs()) is not None, "a drag to 3/4")
                d.click("kit-password")
                for key in "abc":
                    d.key(key)
                d.event("onChange", value="hunter2abc")
                d.key("Right")
                d.click("kit-upload")
                d.wait(lambda: "image/jpeg" in d.logs() or "→ image/jpeg" in d.logs(), "resized picture")
                d.move(*d.center("kit-strip"))
                for _ in range(3):
                    d.button(5, True)
                    d.button(5, False)
                    time.sleep(0.05)
                d.wait(lambda: re.search(r'onScroll \{"scrollLeft":[1-9]', d.logs()) is not None, "the strip scrolled sideways")
                save("controls")
                d.click("kit-popover")
                d.event("onFocus")
                save("popover")
            finally:
                d.close()
    picture.unlink(missing_ok=True)


if __name__ == "__main__":
    main()
