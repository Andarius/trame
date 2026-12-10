import argparse
import json
import os
import subprocess
import time
from collections.abc import Callable
from pathlib import Path

import capture
from capture import ROOT, SHOTS, running, wait_for_paint, wait_for_wm, xclick


def wait_until(app: subprocess.Popen[bytes], description: str, ready: Callable[[], bool]) -> None:
    deadline = time.monotonic() + 55
    while app.poll() is None and time.monotonic() < deadline:
        if ready():
            return
        time.sleep(0.08)
    raise RuntimeError(f"Waiting for {description} failed (app status {app.poll()})")


def main() -> None:
    capture.WINDOW_TITLE = "Trame Data Probe"
    parser = argparse.ArgumentParser(description="Capture the isolated probe before and after an API write.")
    target = ROOT / os.environ.get("CARGO_TARGET_DIR", "target")
    parser.add_argument("--binary", type=Path, default=target / "release" / "trame-desktop")
    parser.add_argument("--name", default="probe", choices=["probe"])
    binary = parser.parse_args().binary.resolve()
    port_file = Path(os.environ["TRAME_LOCAL_DIR"]) / "demo/port.json"
    SHOTS.mkdir(parents=True, exist_ok=True)
    log = SHOTS / "probe.log"
    with running(["kwin_x11", "--replace"], SHOTS / "probe-kwin.log") as wm:
        wait_for_wm(wm)
        with running([binary], log) as app:
            wait_until(app, "isolated port file", port_file.exists)
            owner = json.loads(port_file.read_text())
            if owner["pid"] != app.pid:
                raise RuntimeError("The isolated port belongs to another process")
            base = f"http://127.0.0.1:{int(owner['port'])}"

            def api(path: str, *options: str):
                command = ["curl", "--noproxy", "*", "-fsS", "--max-time", "5", *options, base + path]
                result = subprocess.check_output(command)
                return json.loads(result)

            def seeded() -> bool:
                state = api("/api/demo")
                if state["phase"] == "failed":
                    raise RuntimeError(state["error"])
                return state["active"] and state["seeded"]

            def rendered(count: int) -> bool:
                return f"debug: probe_board {count}" in log.read_text().splitlines()

            wait_until(app, "demo seed", seeded)
            pg_pid = int((port_file.parent / "postgres/postmaster.pid").read_text().splitlines()[0])
            supervisor = int(Path(f"/proc/{pg_pid}/stat").read_text().rsplit(")", 1)[1].split()[1])
            board = api("/api/board")
            count = len(board["sessions"])
            if not count:
                raise RuntimeError("Seeded board has no sessions")
            wait_until(app, "seeded board render", lambda: rendered(count))
            png, before, _ = wait_for_paint(app, log)
            (SHOTS / "probe.png").write_bytes(png)
            title = "Live probe session"
            status = board["statuses"][0]["key"]
            created = api("/api/sessions", "--json", json.dumps({"title": title, "status": status}))
            updated = api("/api/board")["sessions"]
            if len(updated) != count + 1 or not any(s["title"] == title for s in updated[:20]):
                raise RuntimeError(f"API write missing from visible sessions: {created}")
            wait_until(app, "live board render", lambda: rendered(count + 1))
            png, _, bounds = wait_for_paint(app, log, before=before)
            (SHOTS / "probe-live.png").write_bytes(png)
            print(f"{base} · {count} → {len(updated)} sessions · {title}", flush=True)

            # KWin places the close button at the right edge of the title bar.
            _, top, right, _ = bounds
            xclick(right - 12, top - 12)
            if app.wait(timeout=12) != 0 or port_file.exists():
                raise RuntimeError("Window close did not shut down the backend cleanly")
            if any(Path(f"/proc/{pid}").exists() for pid in (pg_pid, supervisor)):
                raise RuntimeError("A PostgreSQL process survived the window close")


if __name__ == "__main__":
    main()
