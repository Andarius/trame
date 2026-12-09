import { useSyncExternalStore } from "react";

export type ArtifactMeta = {
  id: string;
  title: string;
  client_id: string | null;
  project: string | null;
  session_id: string | null;
  created_at: string;
  updated_at: string;
  version: number | null;
};
export type ArtifactVersion = { version: number; note: string; created_at: string; bytes: number };
export type Artifact = ArtifactMeta & { versions: ArtifactVersion[] };

async function call<T>(path: string, body?: unknown): Promise<T> {
  const r = await fetch(path, body === undefined ? {} : {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const out = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error((out as { error?: string }).error ?? `artifacts: ${r.status}`);
  return out as T;
}

export const getArtifact = (id: string) => call<Artifact>(`/api/artifacts/${id}`);
export const restoreVersion = (id: string, version: number) =>
  call<{ version: number }>(`/api/artifacts/${id}/restore/${version}`, {});
export const deleteArtifact = (id: string) => call<{ ok: boolean }>(`/api/artifacts/${id}/delete`, {});
export const artifactLink = (id: string) => `trame://artifact/${id}`;

// The artifact list, one copy for every view: polled every 5 s while anything shows it.
let shared: ArtifactMeta[] | null = null;
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | null = null;
const fetchList = () =>
  call<ArtifactMeta[]>("/api/artifacts").then((list) => {
    shared = list;
    for (const l of listeners) l();
  }, () => {});
// refetch now, after a change, so the column and the viewer agree at once
export const reloadArtifacts = () => void fetchList();
function subscribe(l: () => void) {
  listeners.add(l);
  if (!timer) {
    void fetchList();
    timer = setInterval(() => !document.hidden && void fetchList(), 5000);
  }
  return () => {
    listeners.delete(l);
    if (!listeners.size && timer) {
      clearInterval(timer);
      timer = null;
    }
  };
}

export function useArtifacts() {
  const list = useSyncExternalStore(subscribe, () => shared);
  return { artifacts: list ?? [], loaded: list !== null };
}

// what the bridge in /artifact/<id> sends to the window hosting it (crates/trame-local/src/artifacts.rs)
export type Ask = { trame: "ask"; id: number; op: "get" | "set" | "list"; args: Record<string, unknown> };
export const isAsk = (d: unknown): d is Ask => {
  const a = d as Ask | null;
  return !!a && a.trame === "ask" && typeof a.id === "number" && ["get", "set", "list"].includes(a.op) &&
    typeof a.args === "object" && a.args !== null;
};

// answers one storage call against the artifact's saved state
export async function answer(artifact: string, ask: Ask): Promise<unknown> {
  const state = `/api/artifacts/${artifact}/state`;
  const { key, value, prefix } = ask.args;
  if (ask.op === "list") return call(`${state}?prefix=${encodeURIComponent(String(prefix ?? ""))}`);
  if (typeof key !== "string" || !key) throw new Error("a storage key is a non-empty string");
  if (ask.op === "get") return (await call<Record<string, unknown>>(`${state}?key=${encodeURIComponent(key)}`))[key] ?? null;
  await call(state, { key, value: value ?? null });
  return null;
}
