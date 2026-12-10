// Adapted from Trame app/web/src/plugins/notebook/Panel.tsx at v0.37.0 (licenses/trame-MIT.txt).
// One notebook from a Jupyter server, embedded same-origin through the backend proxy in a chrome-less
// Lab workspace; a thin bar picks the notebook, starts/attaches/stops the server, exports and follows
// Trame's theme. Without the embedded webview, the notebook falls back to the native cell view.
import { useCallback, useEffect, useRef, useState } from "react";
import type { HostRef } from "../../reconciler";
import { usePreference } from "../../screens/controls";
import { Select } from "../../modals/modal-ui";
import { EmptyState } from "../web-api-controls";
import { useResolvedTheme } from "../web-api-state";
import {
  attachServer,
  exportHtml,
  getStatus,
  listNotebooks,
  type NotebookStatus,
  notebookPath,
  openExternal,
  openNotebook,
  parseLabUrl,
  setTheme,
  startServer,
  stopServer,
} from "./api";
import { NotebookDocument } from "./Document";
import type { NotebookKernel } from "./kernel";

const btn = "rounded-md border border-chipline px-2 py-0.5 text-[11px] text-ink-soft hover:text-ink disabled:opacity-50";
const primary = "rounded-md bg-copper px-2.5 py-0.5 text-[11px] font-medium text-copper-ink hover:brightness-110 disabled:opacity-50";
const field = "rounded-md border border-line bg-panel px-2 py-0.5 font-mono text-[11px] text-ink outline-none focus:border-chipline";
const PLACEHOLDER = "http://127.0.0.1:8888/lab/tree/analysis.ipynb?token=…";

export function NotebookPanel({ onOpenSettings }: { onOpenSettings: () => void }) {
  const [status, setStatus] = useState<NotebookStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [cwd, setCwd] = useState<string | null>(null);
  const [pasted, setPasted] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const [notebooks, setNotebooks] = useState<string[]>([]);
  const [path, setPath] = usePreference("trame:notebook:path", "", String);
  const [frameUrl, setFrameUrl] = useState<string | null>(null);
  // the page reloads when the Lab theme setting changed under it
  const [frameEpoch, setFrameEpoch] = useState(0);
  const [themed, setThemed] = useState<"light" | "dark" | null>(null);
  // the notebook the page shows, after navigation inside Lab
  const framePath = useRef<string | null>(null);
  const frame = useRef<HostRef>(null);
  const [embedFailed, setEmbedFailed] = useState<string | null>(null);
  const [kernels] = useState(() => new Set<NotebookKernel>());
  const theme = useResolvedTheme();

  const refresh = useCallback(() => getStatus().then((s) => {
    setStatus(s);
    setError(s.error);
  }).catch((e: Error) => setError(e.message)), []);

  useEffect(() => void refresh(), [refresh]);
  // poll while a server is coming up
  useEffect(() => {
    if (!status?.starting) return;
    const t = setInterval(() => void refresh(), 1000);
    return () => clearInterval(t);
  }, [status?.starting, refresh]);

  // Lab reads its theme from the server's settings: write Trame's before the page loads, reload on change
  const upstream = status?.server?.upstream ?? null;
  useEffect(() => {
    if (!upstream) {
      setThemed(null);
      return;
    }
    let live = true;
    setTheme(theme).then((r) => {
      if (!live) return;
      if (themed !== null && r.changed) setFrameEpoch((n) => n + 1);
      setThemed(theme);
    }).catch(() => live && setThemed(theme));
    return () => {
      live = false;
    };
    // `themed` is the previous value, not a trigger
  }, [upstream, theme]);

  // the server's notebooks, for the picker
  useEffect(() => {
    if (!upstream) {
      setNotebooks([]);
      return;
    }
    const controller = new AbortController();
    listNotebooks("", 2, controller.signal).then((list) => !controller.signal.aborted && setNotebooks(list))
      .catch(() => !controller.signal.aborted && setNotebooks([]));
    return () => controller.abort();
  }, [upstream]);

  // the picked notebook becomes the one document of Trame's Lab workspace
  useEffect(() => {
    framePath.current = null;
    if (!upstream || !path) {
      setFrameUrl(null);
      return;
    }
    let live = true;
    openNotebook(path).then((r) => live && setFrameUrl(new URL(r.url, globalThis.__trameBaseURL).href))
      .catch((e: Error) => live && setError(e.message));
    return () => {
      live = false;
    };
  }, [upstream, path]);

  // Lab takes the keyboard when it opens, as the web's iframe does
  const shown = !!(status?.server && frameUrl && themed && !embedFailed);
  useEffect(() => {
    if (shown) frame.current?.focus();
  }, [shown, frameUrl, frameEpoch]);

  async function closeKernels() {
    await Promise.allSettled([...kernels].map((kernel) => kernel.close()));
    kernels.clear();
  }

  const run = async (action: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await action();
      await refresh();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const attachPasted = () => {
    const parsed = parseLabUrl(pasted);
    if (!parsed) {
      setError("Paste a Jupyter URL, e.g. the one in your browser's address bar.");
      return;
    }
    void run(async () => {
      await attachServer(parsed.url, parsed.token ?? undefined);
      if (parsed.path) setPath(parsed.path);
      setPasted("");
    });
  };

  const doExport = (to: "report" | "file") => {
    const target = framePath.current ?? (path || null);
    if (!target) {
      setError("Pick a notebook first.");
      return;
    }
    void run(async () => {
      const r = await exportHtml(target, to);
      if (to === "report" && r.url) {
        setNotice(`Report created from ${target}.`);
        await openExternal(new URL(r.url, globalThis.__trameBaseURL).toString());
      } else if (r.file) setNotice(`Saved ${r.file}`);
    });
  };

  if (!status) return <EmptyState page>{error ?? "Loading…"}</EmptyState>;

  const server = status.server;
  const fullLab = server
    ? new URL(path ? `${server.url}/tree/${path.split("/").map(encodeURIComponent).join("/")}` : server.url, globalThis.__trameBaseURL)
      .toString()
    : null;
  const options = path && !notebooks.includes(path) ? [path, ...notebooks] : notebooks;
  return (
    <div id="notebook-panel" className="flex h-full min-h-0 flex-1 flex-col">
      <div className="flex flex-row flex-wrap items-center gap-2 border-b border-line px-3 py-1.5">
        {server
          ? (
            <>
              <Select
                id="notebook-paths"
                className={`${field} max-w-96`}
                value={path}
                options={[{ value: "", label: "Pick a notebook…" }, ...options.map((p) => ({ value: p, label: p }))]}
                onChange={(next) => {
                  setEmbedFailed(null);
                  setPath(next);
                }}
              />
              <span className="text-[11px] text-ink-muted/70">
                {server.mode === "spawned" ? "started by Trame" : `attached · ${server.upstream}`}
              </span>
              <span className="flex-1" />
              <button type="button" className={btn} disabled={busy || !path} onClick={() => doExport("report")}>
                Export → Trame report
              </button>
              <button type="button" className={btn} disabled={busy || !path} onClick={() => doExport("file")}>
                Export → .html
              </button>
              <button id="notebook-reload" type="button" className={btn} onClick={() => {
                setEmbedFailed(null);
                void closeKernels();
                setFrameEpoch((n) => n + 1);
              }}>Reload</button>
              <button type="button" className={btn} onClick={() => fullLab && void openExternal(fullLab).catch((e: Error) => setError(e.message))}>
                Open in browser
              </button>
              <button id="notebook-stop" type="button" className={btn} disabled={busy} onClick={() => void run(async () => {
                await closeKernels();
                await stopServer();
              })}>
                {server.mode === "spawned" ? "Stop" : "Detach"}
              </button>
            </>
          )
          : (
            <>
              <input
                id="notebook-folder"
                className={`${field} w-72`}
                value={cwd ?? status.rootDir}
                onChange={(e) => setCwd(e.target.value)}
                aria-label="Notebook folder"
                spellCheck={false}
              />
              <button
                id="notebook-start"
                type="button"
                className={primary}
                disabled={busy || status.starting}
                onClick={() => void run(() => startServer(cwd ?? status.rootDir))}
              >
                {status.starting ? "Starting…" : "Start JupyterLab"}
              </button>
              <span className="flex-1" />
              <button type="button" className={btn} onClick={onOpenSettings}>Settings</button>
            </>
          )}
      </div>
      {(error || notice || embedFailed) && (
        <div className={`px-3 py-1 text-[11.5px] ${error ? "text-blocked" : "text-ink-muted"}`}>{error ?? notice ?? embedFailed}</div>
      )}
      {server
        ? (frameUrl && themed
          ? (embedFailed
            ? <NotebookDocument key={`${frameUrl}#${frameEpoch}`} path={path} disabled={busy} kernels={kernels} />
            : (
              <webview
                key={`${frameUrl}#${frameEpoch}`}
                id="notebook-frame"
                ref={frame}
                appUrl={frameUrl}
                browserUrl={fullLab ?? undefined}
                className="min-h-0 w-full flex-1 bg-panel"
                onLocation={({ url }) => {
                  framePath.current = notebookPath(new URL(url).pathname);
                }}
                onUnavailable={({ reason }) => setEmbedFailed(`JupyterLab can't be embedded here (${reason}); showing the saved cells.`)}
              />
            ))
          : (
            <EmptyState page>
              {path ? "Opening…" : notebooks.length ? "Pick a notebook above." : "No notebook found under the server's folder."}
            </EmptyState>
          ))
        : (
          <div className="flex flex-col gap-3 overflow-auto p-4">
            {status.running.length > 0 && (
              <div className="flex flex-col gap-1.5">
                <span className="text-[10.5px] font-medium tracking-[0.8px] text-ink-muted/70">RUNNING SERVERS</span>
                {status.running.map((s, index) => (
                  <div key={s.url} className="flex flex-row items-center gap-2 rounded-lg border border-line px-3 py-1.5">
                    <span className="font-mono text-[11.5px] text-ink">{s.url}</span>
                    <span className="truncate text-[11px] text-ink-muted/70">{s.rootDir ?? ""}</span>
                    <span className="flex-1" />
                    <button
                      id={`notebook-attach-${index}`}
                      type="button"
                      className={primary}
                      disabled={busy}
                      onClick={() => void run(() => attachServer(s.url))}
                    >
                      Attach
                    </button>
                  </div>
                ))}
              </div>
            )}
            <div className="flex flex-row items-center gap-2">
              <input
                id="notebook-server-url"
                className={`${field} w-[28rem]`}
                placeholder={PLACEHOLDER}
                value={pasted}
                onChange={(e) => setPasted(e.target.value)}
                onKeyDown={(e) => e.key === "Enter" && attachPasted()}
                aria-label="JupyterLab URL with token"
                spellCheck={false}
              />
              <button id="notebook-attach-url" type="button" className={btn} disabled={busy || !pasted.trim()} onClick={attachPasted}>
                Attach by URL
              </button>
            </div>
            {status.log.length > 0 && (status.starting || error) && (
              <div className="max-h-64 overflow-auto rounded-lg border border-line bg-panel p-2">
                <span className="whitespace-pre-wrap font-mono text-[10.5px] text-ink-muted">{status.log.join("\n")}</span>
              </div>
            )}
          </div>
        )}
    </div>
  );
}
