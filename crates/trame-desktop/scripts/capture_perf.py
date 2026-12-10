import json
import re
import statistics
import time
from collections.abc import Callable, Iterator
from pathlib import Path

PERF = re.compile(r"^trame_perf t=([\d.]+) (\S+) ?(.*)$")
SPLIT = re.compile(r"(?=trame_perf t=)")


def now() -> float:
    return time.time() * 1000


class Mark:
    def __init__(self, t: float, kind: str, fields: dict[str, str], line: int):
        self.t, self.kind, self.fields, self.line = t, kind, fields, line

    def num(self, key: str) -> float:
        return float(self.fields.get(key, 0))


class Log:
    """Reads the app's stderr incrementally: `trame_perf` marks and the latest `trame_bounds`."""

    def __init__(self, path: Path):
        self.path = path
        self.offset = 0
        self.partial = b""
        self.marks: list[Mark] = []
        self.bounds: dict[str, list[float]] = {}
        # (line index, ids painted) for every bounds dump
        self.dumps: list[tuple[int, dict[str, list[float]]]] = []
        self.lines = 0

    def poll(self) -> None:
        with self.path.open("rb") as stream:
            stream.seek(self.offset)
            chunk = stream.read()
        self.offset += len(chunk)
        data = self.partial + chunk
        *complete, self.partial = data.split(b"\n")
        # the helper process writes to the same stream, sometimes inside a long host line
        segments = [part for raw in complete for part in SPLIT.split(raw.decode(errors="replace")) if part]
        for line in segments:
            self.lines += 1
            if line.startswith("trame_bounds="):
                try:
                    self.bounds = json.JSONDecoder().raw_decode(line[len("trame_bounds="):])[0]
                except json.JSONDecodeError:
                    continue
                self.dumps.append((self.lines, self.bounds))
            elif match := PERF.match(line):
                fields = dict(part.split("=", 1) for part in match[3].split() if "=" in part)
                self.marks.append(Mark(float(match[1]), match[2], fields, self.lines))

    def wait(self, predicate: Callable[[], object], what: str, timeout: float = 30) -> object:
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            self.poll()
            if result := predicate():
                return result
            time.sleep(0.01)
        raise RuntimeError(f"Timed out waiting for {what}")

    def quiet(self, seconds: float = 0.6) -> None:
        """Waits until no turn, commit or frame mark arrives for `seconds`."""
        seen, changed = len(self.marks), time.monotonic()
        while time.monotonic() - changed < seconds:
            time.sleep(0.03)
            self.poll()
            # a focused input or terminal repaints on its own
            busy = [m for m in self.marks[seen:] if m.kind not in ("turn", "frame", "region-render") or m.num("ops") > 0]
            if busy:
                changed = time.monotonic()
            seen = len(self.marks)

    def since(self, t: float) -> Iterator[Mark]:
        return (m for m in self.marks if m.t >= t)

    def painted(self, name: str, after_line: int) -> float | None:
        """The paint time of the first frame whose bounds dump shows `name`."""
        for line, dump in self.dumps:
            if line > after_line and name in dump:
                frames = [m for m in self.marks if m.kind == "frame" and m.line < line]
                return frames[-1].t if frames else None
        return None


def summary(values: list[float]) -> dict[str, float]:
    if not values:
        return {}
    ordered = sorted(values)
    return {"n": len(values), "p50": round(statistics.median(ordered), 1),
            "p95": round(ordered[min(len(ordered) - 1, round(0.95 * (len(ordered) - 1)))], 1),
            "max": round(ordered[-1], 1)}


def split(log: Log, start: float, end: float) -> dict[str, float]:
    """Main-thread time between `start` and `end`: JS turns, commits and frames."""
    marks = [m for m in log.marks if start <= m.t <= end]
    turns = [m for m in marks if m.kind == "turn"]
    frames = [m for m in marks if m.kind == "frame"]
    commit = sum(m.num("commit_ms") for m in turns)
    return {
        "js_ms": round(sum(m.num("ms") for m in turns) - commit, 1),
        "commit_ms": round(commit, 1),
        "ops": sum(int(m.num("ops")) for m in turns),
        "commit_bytes": sum(int(m.num("out")) for m in turns),
        "frames": len(frames),
        "build_ms": round(sum(m.num("build_ms") for m in frames), 1),
        "frame_ms": round(sum(m.num("total_ms") for m in frames), 1),
        "max_frame_ms": round(max((m.num("total_ms") for m in frames), default=0), 1),
        "nodes": int(max((m.num("nodes") for m in frames), default=0)),
        "fetch_ms": round(sum(m.num("ms") for m in marks if m.kind == "fetch"), 1),
        "fetch_bytes": sum(int(m.num("bytes")) for m in marks if m.kind == "fetch"),
        "io_turn_ms": round(sum(m.num("ms") for m in turns if m.fields.get("ev") == "__trameIoEvent"), 1),
    }
