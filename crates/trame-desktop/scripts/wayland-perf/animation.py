import argparse
import re
import time
from collections.abc import Iterator
from contextlib import contextmanager, suppress
from dataclasses import asdict
from pathlib import Path
from tempfile import NamedTemporaryFile

from PIL import Image

import compare_gpui
from compare_gpui import trace_bounds
from compare_measure import Pixels, isolation, open_api, save, wait_for
from compare_namespace import namespace_attestation
from harness import AppRun, Session
from perf_probes import verify_gpu
from provenance import binary_digest


FIXTURE_DIR = Path(__file__).resolve().parent
MIN_QUIET_SECONDS = 1.5


@contextmanager
def launched(binary: Path, env: dict[str, str], log: Path) -> Iterator[AppRun]:
    files = ("perf-host.js", "animation.js")
    bundle_source = b"\n".join((FIXTURE_DIR / name).read_bytes() for name in files)
    with NamedTemporaryFile(prefix="wake-animation-", suffix=".js", dir=env["HOME"]) as bundle:
        bundle.write(bundle_source)
        bundle.flush()
        flags = {"TRAME_DESKTOP_BUNDLE": bundle.name, "TRAME_DESKTOP_TRACE_XTEST": "1", "WAYLAND_DEBUG": "client"}
        with launch_comparison(binary, env | flags, log) as app:
            yield app


def pixel_state(frame: Image.Image) -> tuple[bool, int | None] | None:
    if min(frame.getpixel((4, 4))) < 240:
        return None
    caret = frame.crop((21, 22, 24, 46)).convert("L").histogram()
    dark = sum(caret[:50])
    if dark not in (0, 72):
        return None
    active = []
    for phase, (x, y) in enumerate(((82, 12), (122, 12), (122, 48), (82, 48))):
        dot = frame.crop((x + 3, y + 3, x + 15, y + 15))
        red, green, blue = dot.getpixel((6, 6))
        if red < 50 and green > 170 and 45 < blue < 100 and dot.getcolors(maxcolors=1):
            active.append(phase)
    if len(active) > 1:
        return None
    return bool(dark), active[0] if active else None


def benchmark(args: argparse.Namespace, session: Session, app: AppRun, data: Path, binary: Path, env: dict) -> None:
    if session.backend != "wayland" or "DISPLAY" in env:
        raise RuntimeError("The animation check requires private Wayland")
    namespaces = namespace_attestation(app.process.pid)
    owner, _ = open_api(app, data)
    window = wait_for(app, "private GPUI animation window", lambda: next(iter(session.windows()), None))
    with session.controls(window) as controls:
        pixels = Pixels(session, controls, controls.bounds())
        stage = trace_bounds(app, "animation-stage")
        if (stage.width, stage.height) != (168, 80):
            raise RuntimeError(f"Unexpected animation stage bounds: {stage}")
        isolated = isolation(app, env, data, binary)
        renderer = verify_gpu(app.process.pid, "gpui")
        timeline = []

        def capture() -> Image.Image:
            return pixels.read((stage.x, stage.y, stage.width, stage.height))

        def wait_pixels(name: str, expected: tuple[bool, int | None], timeout: float = 2) -> None:
            def sample() -> Image.Image | None:
                frame = capture()
                return frame if pixel_state(frame) == expected else None

            frame = wait_for(app, name, sample, timeout=timeout)
            elapsed = time.monotonic() - started
            frame.save(args.output / f"{name}.png")
            timeline.append({"state": name, "elapsed_ms": round(elapsed * 1000, 2)})

        started = time.monotonic()
        try:
            wait_pixels("idle", (False, None), timeout=3)
            idle_start = app.log.stat().st_size
            deadline = time.monotonic() + MIN_QUIET_SECONDS
            while time.monotonic() < deadline:
                if pixel_state(capture()) != (False, None):
                    raise RuntimeError("The fixture began changing pixels during the starting idle period")
                time.sleep(0.03)
            with app.log.open("rb") as trace:
                trace.seek(idle_start)
                idle_requests = len(re.findall(rb"wl_surface[@#]\d+\.frame\(", trace.read()))
            for index in range(4):
                wait_pixels(f"blink-{index}", (index % 2 == 0, None), timeout=6 if index == 0 else 2)
            for index in range(8):
                wait_pixels(f"spinner-{index}", (False, index % 4))
            wait_pixels("settled", (False, None))
        except RuntimeError:
            with suppress(RuntimeError):
                pixels.shot(args.output, "animation-failure")
            raise

        save(args.output, {
            "product": "gpui", "backend": "wayland", "locale": args.numeric, "port_file": owner,
            "binary_sha256": binary_digest(binary), "isolation": isolated, "namespaces": namespaces,
            "renderer": renderer, "stage_bounds": asdict(stage), "minimum_initial_idle_seconds": MIN_QUIET_SECONDS,
            "frame_requests_while_idle": idle_requests, "pixel_capture": "Wayland wlr-screencopy", "transitions": timeline,
        })


run_comparison = compare_gpui.run
launch_comparison = compare_gpui.launched


def run(args: argparse.Namespace) -> None:
    if args.backend != "wayland" or not args.calibration or args.full:
        raise SystemExit("Pass wayland C --calibration <fixture> --output <new directory>")
    run_comparison(args)


if __name__ == "__main__":
    compare_gpui.run = run
    compare_gpui.launched = launched
    compare_gpui.benchmark = benchmark
    compare_gpui.main()
