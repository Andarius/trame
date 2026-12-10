import { useSyncExternalStore } from "react";
import { getSettings, patchSettings } from "../api";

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
export type Ask = { trame: "ask"; id: number; op: "get" | "set" | "list" | "fetch"; args: Record<string, unknown> };
export const isAsk = (d: unknown): d is Ask => {
  const a = d as Ask | null;
  return !!a && a.trame === "ask" && typeof a.id === "number" && ["get", "set", "list", "fetch"].includes(a.op) &&
    typeof a.args === "object" && a.args !== null;
};

// whether the user lets artifacts call a host they have not allowed yet; null when left unanswered
export type AllowHost = (host: string) => Promise<boolean | null>;
// each host is asked about once per session, however many calls wait on it
const asked = new Map<string, Promise<boolean>>();

async function allowOnce(host: string, allow: AllowHost): Promise<boolean> {
  let answer = asked.get(host);
  if (!answer) {
    answer = allow(host).then(async (ok) => {
      if (ok === null) asked.delete(host); // asked again next time
      if (ok) {
        const hosts = (await getSettings()).artifactHosts ?? [];
        await patchSettings({ artifactHosts: [...new Set([...hosts, host])] });
      }
      return !!ok;
    });
    asked.set(host, answer);
  }
  return answer;
}

// a call through Trame (no CORS limit), to the hosts in Settings › Artifacts; a new public host asks first
async function fetchVia(artifact: string, args: Record<string, unknown>, allow: AllowHost): Promise<unknown> {
  for (let tries = 0;; tries++) {
    const r = await fetch(`/api/artifacts/${artifact}/fetch`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(args),
    });
    const out = await r.json().catch(() => ({})) as { error?: string; host?: string; ask?: boolean };
    if (r.ok) return out;
    if (r.status === 403 && out.ask && out.host && tries === 0 && await allowOnce(out.host, allow)) continue;
    throw new Error(out.error ?? `fetch: ${r.status}`);
  }
}

// answers one storage or fetch call from the artifact
export async function answer(artifact: string, ask: Ask, allow: AllowHost): Promise<unknown> {
  const state = `/api/artifacts/${artifact}/state`;
  const { key, value, prefix } = ask.args;
  if (ask.op === "fetch") return fetchVia(artifact, ask.args, allow);
  if (ask.op === "list") return call(`${state}?prefix=${encodeURIComponent(String(prefix ?? ""))}`);
  if (typeof key !== "string" || !key) throw new Error("a storage key is a non-empty string");
  if (ask.op === "get") return (await call<Record<string, unknown>>(`${state}?key=${encodeURIComponent(key)}`))[key] ?? null;
  await call(state, { key, value: value ?? null });
  return null;
}
