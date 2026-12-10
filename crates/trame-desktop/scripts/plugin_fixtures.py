import base64
import io
import json
import os
import sys
from collections.abc import Mapping
from pathlib import Path
from typing import Any, cast

from capture_workspace import Api

ROLLED = "2026-12-01T09:30:00Z"
# (context, provider, [(ns, kind, name, image, desired, ready, env, annotations)])
CLUSTERS: list[tuple[str, str, list[tuple[str, str, str, str, int, int, dict[str, str], dict[str, str]]]]] = [
    ("demo-eu", "gce", [
        ("shop", "Deployment", "web", "nginx:1.27", 3, 3, {"API_URL": "http://api.shop:8080"}, {"trame.dev/group": "storefront"}),
        ("shop", "Deployment", "api", "ghcr.io/acme/api:2.4.0", 2, 1,
         {"DATABASE_URL": "postgres://postgres.data:5432/shop", "REDIS_URL": "redis://redis.data:6379"}, {"trame.dev/group": "storefront"}),
        ("shop", "Deployment", "worker", "ghcr.io/acme/worker:2.4.0", 1, 0, {"REDIS_URL": "redis://redis.data:6379"}, {}),
        ("data", "StatefulSet", "postgres", "postgres:16", 1, 1, {}, {}),
        ("data", "Deployment", "redis", "redis:7", 1, 1, {}, {}),
    ]),
    ("demo-us", "aws", [
        ("shop", "Deployment", "web", "nginx:1.27", 2, 2, {"API_URL": "http://api.shop:8080"}, {"trame.dev/group": "storefront"}),
        ("shop", "Deployment", "api", "ghcr.io/acme/api:2.3.1", 2, 2,
         {"DATABASE_URL": "postgres://postgres.data:5432/shop"}, {"trame.dev/group": "storefront"}),
        ("data", "StatefulSet", "postgres", "postgres:16", 1, 1, {}, {}),
    ]),
]


def snapshot_clusters(snapshot: Mapping[str, Any]) -> list[tuple[str, str, list[tuple[str, str, str, str, int, int, dict[str, str], dict[str, str]]]]]:
    """Fixture clusters shaped like a saved `/api/plugins/k8s/state`, to check the views at a real cluster's scale."""
    clusters = []
    for cluster in snapshot["clusters"]:
        workloads = [
            (w["ns"], w["kind"] if w["kind"] in ("Deployment", "StatefulSet", "DaemonSet") else "Deployment", w["name"],
             (w.get("images") or ["busybox:1"])[0], max(int(w.get("desired") or 0), 1), int(w.get("ready") or 0),
             {f"DEP_{i}": f"http://{dep.split('/', 1)[-1]}.{dep.split('/', 1)[0]}:8080" for i, dep in enumerate(w.get("deps") or [])},
             {})
            for w in cluster["workloads"]
        ]
        clusters.append((cluster["context"], cluster.get("provider") or "gce", workloads))
    return clusters


if os.environ.get("TRAME_K8S_SNAPSHOT"):
    CLUSTERS = snapshot_clusters(json.loads(Path(os.environ["TRAME_K8S_SNAPSHOT"]).read_text()))
CONTEXTS = [context for context, _, _ in CLUSTERS]


def k8s_items(context: str) -> list[dict[str, Any]]:
    """What `kubectl get … -A -o json` lists for one fixture context."""
    provider, workloads = next((p, w) for c, p, w in CLUSTERS if c == context)
    items: list[dict[str, Any]] = []
    nodes = [f"{context}-node-{i}" for i in (1, 2)]
    for ns, kind, name, image, desired, ready, env, annotations in workloads:
        labels = {"app": name}
        container = {"name": name, "image": image, "env": [{"name": k, "value": v} for k, v in env.items()],
                     "resources": {"requests": {"cpu": "250m", "memory": "256Mi"}}}
        items.append({
            "kind": kind,
            "metadata": {"namespace": ns, "name": name, "annotations": annotations, "creationTimestamp": ROLLED},
            "spec": {"replicas": desired, "selector": {"matchLabels": labels},
                     "template": {"metadata": {"labels": labels}, "spec": {"containers": [container]}}},
            "status": {"replicas": desired, "readyReplicas": ready,
                       "conditions": [{"type": "Progressing", "status": "True", "lastUpdateTime": ROLLED}]},
        })
        owner = ({"kind": "ReplicaSet", "name": f"{name}-7c9f8"} if kind == "Deployment" else {"kind": kind, "name": name})
        for i in range(desired):
            up = i < ready
            items.append({
                "kind": "Pod",
                "metadata": {"namespace": ns, "name": f"{name}-7c9f8-{i}", "creationTimestamp": ROLLED, "ownerReferences": [owner],
                             "labels": {**labels, **({"pod-template-hash": "7c9f8"} if kind == "Deployment" else {})}},
                "spec": {"nodeName": nodes[i % 2], "containers": [container]},
                "status": {"phase": "Running" if up else "Pending",
                           "conditions": [{"type": "Ready", "status": "True" if up else "False"}],
                           "containerStatuses": [{"ready": up, "restartCount": 0 if up else 4,
                                                  "state": {} if up else {"waiting": {"reason": "CrashLoopBackOff"}}}]},
            })
        items.append({"kind": "Service", "metadata": {"namespace": ns, "name": name},
                      "spec": {"type": "ClusterIP", "selector": labels, "ports": [{"port": 8080, "protocol": "TCP"}]}})
    items.append({"kind": "Ingress", "metadata": {"namespace": "shop", "name": "web"},
                  "spec": {"rules": [{"host": f"shop.{context}.example.test", "http": {"paths": [
                      {"path": "/", "backend": {"service": {"name": "web", "port": {"number": 8080}}}}]}}]}})
    for node in nodes:
        items.append({"kind": "Node", "metadata": {"name": node, "labels": {"node-role.kubernetes.io/worker": ""}},
                      "spec": {"providerID": f"{provider}://{node}"},
                      "status": {"allocatable": {"cpu": "4", "memory": "16Gi"}, "conditions": [{"type": "Ready", "status": "True"}]}})
    return items


def kubectl_shim(home: Path) -> Path:
    """A fake kubectl that answers the k8s plugin from the fixture, so no cluster is ever reached."""
    data = home / "k8s"
    data.mkdir(parents=True, exist_ok=True)
    for context in CONTEXTS:
        (data / f"{context}.json").write_text(json.dumps({"kind": "List", "items": k8s_items(context)}))
    shim = home / "bin" / "kubectl"
    shim.parent.mkdir(parents=True, exist_ok=True)
    shim.write_text(f"""#!{sys.executable} -I
# DESCRIPTION: Answer the k8s plugin's kubectl calls from fixture files.
# USAGE: kubectl config get-contexts -o name | kubectl --context=NAME get KINDS -A -o json
import json, pathlib, sys
data = pathlib.Path({str(data)!r})
args = sys.argv[1:]
if args[:2] == ["config", "get-contexts"]:
    print("\\n".join({CONTEXTS!r}))
    sys.exit(0)
context = next((a.split("=", 1)[1] for a in args if a.startswith("--context=")), "")
kinds = next((a for a in args if "," in a or a.endswith(".io") or a in ("pods", "nodes")), "")
if not (data / f"{{context}}.json").is_file():
    sys.exit(f"error: context {{context}} does not exist")
if "." in kinds:
    sys.exit("error: the server doesn't have a resource type")
print((data / f"{{context}}.json").read_text())
""")
    shim.chmod(0o755)
    return shim


def png(width: int, height: int) -> str:
    """A small bar chart, as a kernel's image/png output."""
    from PIL import Image, ImageDraw

    image = Image.new("RGB", (width, height), (255, 255, 255))
    draw = ImageDraw.Draw(image)
    for i, value in enumerate((0.55, 0.8, 0.35, 0.95, 0.65)):
        x = 20 + i * (width - 40) // 5
        draw.rectangle((x + 6, height - 20 - value * (height - 40), x + (width - 40) // 5 - 6, height - 20), fill=(201, 138, 99))
    draw.line((16, height - 20, width - 16, height - 20), fill=(98, 106, 124), width=1)
    out = io.BytesIO()
    image.save(out, "PNG")
    return base64.b64encode(out.getvalue()).decode()


FRAME = ('<div><table border="1" class="dataframe"><thead><tr style="text-align: right;"><th></th><th>platform</th>'
         '<th>passed</th><th>failed</th></tr></thead><tbody><tr><th>0</th><td>linux</td><td>42</td><td>0</td></tr>'
         '<tr><th>1</th><td>macos</td><td>40</td><td>2</td></tr><tr><th>2</th><td>windows</td><td>41</td><td>1</td></tr>'
         '</tbody></table></div>')


def cells_page(api: Api) -> str:
    """A page of notebook cells with stored outputs: text, a DataFrame, an image and an error."""
    run = {"ms": 52, "ok": True, "at": ROLLED}
    blocks = [
        {"type": "text", "text": "Release checks for the isolated test run."},
        {"type": "code", "id": "cell-stream", "count": 1, "run": run,
         "source": "checks = [True, True, False, True]\nprint(f'{sum(checks)} of {len(checks)} checks passed')",
         "outputs": [{"output_type": "stream", "name": "stdout", "text": "3 of 4 checks passed\n"}]},
        {"type": "code", "id": "cell-frame", "count": 2, "run": {**run, "ms": 1240},
         "source": "import pandas as pd\npd.DataFrame({'platform': ['linux', 'macos', 'windows'],\n"
                   "              'passed': [42, 40, 41], 'failed': [0, 2, 1]})",
         "outputs": [{"output_type": "execute_result", "execution_count": 2, "metadata": {},
                      "data": {"text/html": FRAME, "text/plain": "  platform  passed  failed"}}]},
        {"type": "code", "id": "cell-plot", "count": 3, "run": {**run, "ms": 310},
         "source": "plt.bar(range(5), rates)\nplt.show()",
         "outputs": [{"output_type": "display_data", "metadata": {"image/png": {"width": 320, "height": 180}},
                      "data": {"image/png": png(320, 180), "text/plain": "<Figure size 320x180>"}}]},
        {"type": "code", "id": "cell-error", "count": 4, "run": {**run, "ok": False, "ms": 8},
         "source": "1 / 0",
         "outputs": [{"output_type": "error", "ename": "ZeroDivisionError", "evalue": "division by zero",
                      "traceback": ["ZeroDivisionError: division by zero"]}]},
        {"type": "code", "id": "cell-empty", "source": ""},
    ]
    page = cast(Mapping[str, str], api("/api/pages", {"title": "Notebook cells", "content": blocks}))
    return page["id"]


def cockpit_pages(api: Api, specs: str) -> str:
    """A page filed as a Cockpit ticket, and a card spec page that carries another one's mark."""
    filed = cast(Mapping[str, str], api("/api/pages", {"title": "Billing export", "content": [
        {"type": "text", "text": "Fix the invoice export rounding. {{trame:cockpit_ref=GEN-7015}}"},
    ]}))["id"]
    page = cast(Mapping[str, Any], api(f"/api/pages/{specs}"))
    content = [*cast(list[object], page.get("content") or []), {"type": "text", "text": "{{trame:cockpit_ref=GEN-7020}}"}]
    api(f"/api/pages/{specs}", {"content": content})
    return filed


PLOTLY = "https://cdn.jsdelivr.net/npm/plotly.js-dist-min@4.1.1/plotly.min.js"
AVATAR = "https://avatars.example.test/ada.png"
MISSING_AVATAR = "https://avatars.example.test/grace.png"


def avatar_png() -> bytes:
    """A round face for the remote avatar the cache holds."""
    from PIL import Image, ImageDraw

    image = Image.new("RGB", (64, 64), (201, 138, 99))
    draw = ImageDraw.Draw(image)
    draw.ellipse((18, 10, 46, 38), fill=(250, 232, 214))
    draw.ellipse((8, 40, 56, 88), fill=(250, 232, 214))
    out = io.BytesIO()
    image.save(out, "PNG")
    return out.getvalue()


def cache_key(url: str) -> str:
    """FNV-1a over the URL, as src/remote.rs names its cache files."""
    value = 0xCBF29CE484222325
    for byte in url.encode():
        value = ((value ^ byte) * 0x100000001B3) & 0xFFFFFFFFFFFFFFFF
    return f"{value:016x}"


def seed_remote(cache: Path, bodies: Mapping[str, bytes]) -> None:
    """Remote responses already in the host's disk cache, so an offline run loads them."""
    folder = cache / "trame-desktop" / "remote"
    folder.mkdir(parents=True, exist_ok=True)
    for url, body in bodies.items():
        (folder / f"{cache_key(url)}.url").write_text(url)
        (folder / f"{cache_key(url)}.body").write_bytes(body)


def cockpit_fixture(sample: Path, out: Path) -> Path:
    """Cockpit's sample fixture with its tickets' creators: one avatar cached, one unreachable."""
    fixture = json.loads(sample.read_text())
    for ticket, (name, avatar) in zip(fixture["tickets"], [("Ada Lovelace", AVATAR), ("Grace Hopper", MISSING_AVATAR)]):
        ticket.update(created_by_name=name, created_by_avatar=avatar)
    out.write_text(json.dumps(fixture))
    return out


def chart_page(api: Api) -> str:
    """Cells with folds (leading imports, a function) and a Plotly figure."""
    blocks = [
        {"type": "code", "id": "cell-def", "count": 1, "run": {"ms": 4, "ok": True, "at": ROLLED},
         "source": "import json\nimport math\n\ndef rate(checks):\n    passed = sum(checks)\n    return passed / len(checks)\n\nrate([True, False])",
         "outputs": [{"output_type": "execute_result", "execution_count": 1, "metadata": {}, "data": {"text/plain": "0.5"}}]},
        {"type": "code", "id": "cell-plotly", "count": 2, "run": {"ms": 90, "ok": True, "at": ROLLED},
         "source": "px.bar(x=['linux', 'macos', 'windows'], y=[42, 40, 41])",
         "outputs": [{"output_type": "display_data", "metadata": {}, "data": {
             "application/vnd.plotly.v1+json": {"data": [{"type": "bar", "x": ["linux", "macos", "windows"], "y": [42, 40, 41],
                                                         "marker": {"color": "#c98a63"}}],
                                                "layout": {"height": 260, "margin": {"t": 20, "b": 30, "l": 40, "r": 10}}},
             "text/plain": "Figure()"}}]},
        {"type": "code", "id": "cell-html", "count": 3, "source": "HTML('<b>Ready</b> for review')",
         "outputs": [{"output_type": "display_data", "metadata": {}, "data": {"text/html": "<p><b>Ready</b> for review</p>"}}]},
    ]
    page = cast(Mapping[str, str], api("/api/pages", {"title": "Notebook charts", "content": blocks}))
    return page["id"]
