// Adapted from Trame app/web/src/plugins/notebook/api.ts (licenses/trame-MIT.txt).
import { openInBrowser } from "../../api";

export type RunningServer = { url: string; rootDir: string | null; pid: number };
export type NotebookStatus = {
  server: { url: string; upstream: string; rootDir: string | null; mode: "spawned" | "attached" } | null;
  starting: boolean;
  error: string | null;
  log: string[];
  running: RunningServer[];
  rootDir: string;
};
export type NotebookSettings = { command: string; rootDir: string; defaultCommand: string };
export type NotebookOutput = {
  output_type?: string;
  text?: string | string[];
  name?: string;
  traceback?: string[];
  ename?: string;
  evalue?: string;
  data?: Record<string, string | string[]>;
};
export type Notebook = {
  cells: {
    cell_type: string;
    source: string | string[];
    outputs?: NotebookOutput[];
  }[];
  metadata?: { kernelspec?: { name?: string; language?: string }; language_info?: { name?: string } };
};

const BASE = "/api/plugins/notebook";
export const PROXY = `${BASE}/j`;

export async function request(path: string, init?: RequestInit): Promise<Response> {
  const response = await fetch(path, init);
  if (!response.ok) {
    const data = await response.json().catch(() => null) as { error?: string; message?: string } | null;
    throw new Error(data?.error ?? data?.message ?? `Jupyter request failed (HTTP ${response.status})`);
  }
  return response;
}

export function jsonBody(body: unknown): RequestInit {
  return { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
}

async function call<T>(sub: string, body?: unknown): Promise<T> {
  return (await request(`${BASE}${sub}`, body === undefined ? undefined : jsonBody(body))).json() as Promise<T>;
}

export const getStatus = () => call<NotebookStatus>("/status");
export const getSettings = () => call<NotebookSettings>("/settings");
export const saveSettings = (command: string, rootDir: string) => call<NotebookSettings>("/settings", { command, rootDir });
export const startServer = (cwd: string) => call<{ starting: boolean }>("/start", { cwd });
export const attachServer = (url: string, token?: string) => call<NotebookStatus>("/attach", { url, token });
export const stopServer = () => call<NotebookStatus>("/stop", {});
export const exportHtml = (path: string, to: "report" | "file") => call<{ url?: string; file?: string }>("/export", { path, to });
export const setTheme = (theme: "light" | "dark") => call<{ theme: string; changed: boolean }>("/theme", { theme });
export const openNotebook = (path: string) => call<{ url: string }>("/open", { path });

/** The notebook path in a Jupyter URL (`…/tree/<path>` or `…/notebooks/<path>`), or null on the launcher. */
export function notebookPath(pathname: string): string | null {
  const m = /\/(?:tree|notebooks)\/(.+)$/.exec(pathname);
  if (!m) return null;
  try {
    return decodeURIComponent(m[1]).replace(/\+/g, " ");
  } catch {
    return m[1];
  }
}

export async function openExternal(path: string) {
  const response = await openInBrowser(path);
  if (!response.ok) throw new Error(`Could not open in browser (HTTP ${response.status})`);
}

export const encodePath = (path: string) => path.split("/").map(encodeURIComponent).join("/");
export const notebookText = (text: string | string[] | undefined) => Array.isArray(text) ? text.join("") : text ?? "";

type DirectoryEntry = { name: string; path: string; type: string };
const SKIP_DIRS = new Set(["node_modules", "venv", "__pycache__"]);

export async function listNotebooks(dir: string, depth: number, signal: AbortSignal): Promise<string[]> {
  const response = await request(`${PROXY}/api/contents/${encodePath(dir)}?content=1`, { signal });
  const data = await response.json() as { content: DirectoryEntry[] };
  if (!Array.isArray(data.content)) throw new Error("Jupyter did not return a notebook folder.");
  const entries = data.content.filter((entry) => !entry.name.startsWith(".") && !SKIP_DIRS.has(entry.name));
  const found = entries.filter((entry) => entry.type === "notebook").map((entry) => entry.path);
  if (depth === 0) return found;
  const nested = await Promise.all(entries.filter((entry) => entry.type === "directory").map((entry) =>
    listNotebooks(entry.path, depth - 1, signal).catch(() => []),
  ));
  return [...found, ...nested.flat()].sort((a, b) => a.localeCompare(b));
}

export async function getNotebook(path: string, signal: AbortSignal): Promise<Notebook> {
  const response = await request(`${PROXY}/api/contents/${encodePath(path)}?content=1`, { signal });
  const data = await response.json() as { content?: Notebook };
  if (!Array.isArray(data.content?.cells)) throw new Error("Jupyter did not return a notebook.");
  return data.content;
}

export function parseLabUrl(raw: string) {
  try {
    const url = new URL(raw.trim());
    if ((url.protocol !== "http:" && url.protocol !== "https:") || url.username || url.password) return null;
    const i = url.pathname.search(/\/(lab|doc|tree|notebooks)(\/|$)/);
    const base = i >= 0 ? url.pathname.slice(0, i + 1) : url.pathname.replace(/\/?$/, "/");
    const path = /\/(?:tree|notebooks)\/(.+)$/.exec(url.pathname)?.[1];
    return { url: `${url.origin}${base}`, token: url.searchParams.get("token") ?? undefined, path: path ? decodeURIComponent(path) : null };
  } catch {
    return null;
  }
}
