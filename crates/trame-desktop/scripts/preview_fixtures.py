import json
from pathlib import Path
from typing import TypedDict, cast
from urllib.parse import quote

from capture_workspace import Api


# Webview previews on the seeded page: seven HTML blocks or fences, two embeds and two diagrams.
PREVIEWS = 11


class Seeded(TypedDict):
    page: str
    report: str
    file: str


FRAGMENT = "<h2>Release notes</h2><p>Preview build <b>0.36</b> is ready for review.</p>"

# Agents write whole documents: head, styles, CDN assets and a script that builds the body.
REPORT = """<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Weekly sync report</title>
<link rel="preconnect" href="https://fonts.googleapis.com">
<link href="https://fonts.googleapis.com/css2?family=Inter:wght@400;600&display=swap" rel="stylesheet">
<script src="https://cdn.jsdelivr.net/npm/chart.js"></script>
<style>
  :root { --ok: #2f9e44; --warn: #e8590c; }
  * { box-sizing: border-box; }
  body { margin: 0; padding: 24px; font-family: Inter, system-ui, sans-serif; background: #fbfaf7; color: #23262c; }
  h1 { font-size: 22px; margin: 0 0 4px; }
  .sub { color: #6b7280; margin-bottom: 18px; }
  .grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px; margin-bottom: 18px; }
  .card { background: #fff; border: 1px solid #e5e2dc; border-radius: 10px; padding: 14px; }
  .card b { display: block; font-size: 26px; }
  table { width: 100%; border-collapse: collapse; background: #fff; }
  th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid #eee; }
  .ok { color: var(--ok); } .warn { color: var(--warn); }
</style>
</head>
<body>
<h1>Weekly sync report</h1>
<div class="sub">Generated for the desktop release</div>
<div class="grid">
  <div class="card"><b>42</b>checks passed</div>
  <div class="card"><b>3</b>platforms</div>
  <div class="card"><b class="warn">1</b>review pending</div>
</div>
<table id="runs"><thead><tr><th>Run</th><th>Platform</th><th>Status</th></tr></thead><tbody></tbody></table>
<canvas id="chart" height="80"></canvas>
<script>
  const rows = [["#101", "Linux", "passed"], ["#102", "macOS", "in review"], ["#103", "Windows", "passed"]];
  const body = document.querySelector("#runs tbody");
  for (const [run, platform, status] of rows) {
    const tr = document.createElement("tr");
    tr.innerHTML = `<td>${run}</td><td>${platform}</td><td class="${status === "passed" ? "ok" : "warn"}">${status}</td>`;
    body.append(tr);
  }
  if (window.Chart) new Chart(document.getElementById("chart"), { type: "bar", data: { labels: ["a"], datasets: [{ data: [1] }] } });
</script>
</body>
</html>
"""

TALL = "<!doctype html><html><head><title>Long log</title><style>body{margin:0;padding:16px;font:13px system-ui}" \
    "li{padding:6px 0;border-bottom:1px solid #ddd}</style></head><body><h2>Build log</h2><ol>" + \
    "".join(f"<li>Step {i + 1}: package verified on the preview channel.</li>" for i in range(220)) + \
    "</ol><p id='end'>End of the log.</p></body></html>"

VIEWPORT = """<!doctype html><html><head><title>Dashboard</title><style>
html, body { height: 100%; margin: 0; }
body { display: flex; flex-direction: column; font: 14px system-ui; background: #eef3f8; }
header { padding: 12px 16px; background: #1f3b57; color: white; font-weight: 600; }
main { flex: 1; padding: 16px; display: grid; grid-template-columns: 1fr 1fr; gap: 12px; }
section { background: white; border-radius: 8px; padding: 12px; min-height: 120px; }
</style></head><body><header>Release dashboard</header><main>
<section>Open issues: 4</section><section>Merged PRs: 17</section>
<section>Coverage: 81%</section><section>Deploys: 3</section>
</main></body></html>"""

INTERACTIVE = """<style>body{font:14px system-ui;padding:12px}button{padding:6px 10px}</style>
<p>Votes: <b id="votes">0</b></p><button id="vote">Vote</button>
<script>
  let votes = 0;
  const show = () => document.getElementById("votes").textContent = votes;
  addEventListener("trame:init", () => { votes = (window.trame.data && window.trame.data.votes) || 0; show(); });
  document.getElementById("vote").onclick = () => { votes += 1; show(); window.trame.send({ votes }); };
</script>"""

SCENE = {
    "type": "excalidraw",
    "elements": [
        {"id": "draft", "type": "rectangle", "x": 0, "y": 0, "width": 120, "height": 60,
         "strokeColor": "#9a593b", "backgroundColor": "#f5dac8", "fillStyle": "solid"},
        {"id": "label", "type": "text", "x": 22, "y": 18, "width": 80, "height": 24, "text": "Draft",
         "fontSize": 20, "strokeColor": "#3a2a14"},
    ],
    "appState": {"viewBackgroundColor": "#fffdf9"},
    "files": {},
}

FILE = """<!doctype html><html><head><meta charset="utf-8"><title>Scratch analysis</title>
<style>body{margin:0;padding:20px;font:14px system-ui;background:#fff8ee;color:#3a2a14}
h1{font-size:20px} code{background:#f3e3c8;padding:1px 4px;border-radius:4px}</style></head>
<body><h1>Scratch analysis</h1><p>An HTML file from <code>.scratch/</code>, previewed through
<code>/report-file</code>.</p><ul><li>Cold start: 412 ms</li><li>Warm start: 96 ms</li></ul></body></html>"""


def seed_previews(api: Api, reports: Path) -> Seeded:
    """Create the demo report, scratch file and page that cover every HTML preview type."""
    reports.mkdir(parents=True, exist_ok=True)
    path = reports / "scratch-analysis.html"
    path.write_text(FILE)
    settings = cast(dict[str, object], api("/api/settings"))
    paths = [str(p) for p in cast(list[str], settings.get("paths") or [])]
    if str(reports) not in paths:
        api("/api/settings", {"reportPaths": [*paths, str(reports)]})
    reports_list = cast(list[dict[str, str]], api("/api/reports"))
    report = next((r["id"] for r in reports_list if r["title"] == "Weekly sync report"), None) or \
        cast(dict[str, str], api("/api/reports", {"title": "Weekly sync report", "html": REPORT}))["id"]
    file_src = "/report-file?path=" + quote(str(path), safe="")

    def text(key: str, value: str, kind: str = "text") -> dict[str, object]:
        return {"id": key, "type": kind, "text": value}

    blocks: list[dict[str, object]] = [
        text("intro", "Every HTML preview type, as agents and people create them."),
        text("h-fragment", "HTML block: fragment", "heading"),
        {"id": "html-fragment", "type": "html", "html": FRAGMENT},
        text("h-report", "HTML block: full document with CDN assets", "heading"),
        {"id": "html-report", "type": "html", "html": REPORT},
        text("h-interactive", "HTML block: saved data", "heading"),
        {"id": "html-interactive", "type": "html", "html": INTERACTIVE, "data": {"votes": 3}},
        text("h-viewport", "HTML block: viewport-height layout", "heading"),
        {"id": "html-viewport", "type": "html", "html": VIEWPORT},
        text("h-fixed", "HTML block: fixed height", "heading"),
        {"id": "html-fixed", "type": "html", "html": FRAGMENT, "height": 120},
        text("h-fence", "HTML fence", "heading"),
        text("fence", "```html\n<p style=\"color:#9a593b\">An <b>html</b> fence inside a text block.</p>\n```"),
        text("h-report-embed", "Published report", "heading"),
        {"id": "report-embed", "type": "embed", "url": f"/report/{report}"},
        text("h-file-embed", "HTML file", "heading"),
        {"id": "file-embed", "type": "embed", "url": file_src},
        text("h-tall", "HTML block: long document", "heading"),
        {"id": "html-tall", "type": "html", "html": TALL},
        text("h-diagrams", "Diagrams", "heading"),
        text("mermaid", "```mermaid\nflowchart LR\n    Draft --> Review --> Ready\n```"),
        text("drawing", "```excalidraw\n" + json.dumps(SCENE) + "\n```"),
        text("folder", "Folder of HTML files", "heading"),
        {"id": "folder-block", "type": "folder", "path": str(reports), "view": "gallery"},
    ]
    pages = cast(list[dict[str, str]], api("/api/pages"))
    existing = next((p["id"] for p in pages if p["title"] == "HTML previews"), None)
    if existing:
        api(f"/api/pages/{existing}", {"content": blocks})
        page = existing
    else:
        page = cast(dict[str, str], api("/api/pages", {"title": "HTML previews", "content": blocks}))["id"]
    return {"page": page, "report": report, "file": str(path)}


if __name__ == "__main__":
    import argparse
    from urllib.request import ProxyHandler, Request, build_opener

    parser = argparse.ArgumentParser(description="Seed the HTML preview page into a running isolated backend.")
    parser.add_argument("root", type=Path, help="TRAME_LOCAL_DIR of the isolated backend")
    args = parser.parse_args()
    owner = json.loads((args.root / "demo/port.json").read_text())
    origin = f"http://127.0.0.1:{owner['port']}"
    opener = build_opener(ProxyHandler({}))

    def call(path: str, payload: object | None = None) -> object:
        request = Request(origin + path)
        if payload is not None:
            request.data = json.dumps(payload).encode()
            request.add_header("Content-Type", "application/json")
        with opener.open(request, timeout=5) as response:
            return json.load(response)

    print(json.dumps(seed_previews(call, args.root.resolve() / "reports")))
