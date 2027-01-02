// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/agents/agent-run.ts (licenses/trame-MIT.txt).
import { useCallback, useEffect, useRef, useState } from "react";
import { CLOSE_AUTH, CLOSE_GONE, termToken } from "../term/term-api";
import { enumCodec, useLocalStorage } from "../term/preferences";
import { PendingCommands } from "./pending-commands";
import type { MovePreview } from "./move";
import type { MachineInfo } from "./remote-start";
import { applyEvent, type P, type Provider, type Reply, type RunState, type RunSummary } from "./agent-run-state";

export * from "./agent-run-state";

// Where a provider's sessions open: the terminal unless the user opted into the agent view.
export type AgentDest = "terminal" | "agent";
const DEST_CODEC = enumCodec<AgentDest>(["terminal", "agent"]);
// the host persists only `trame:term*` keys
export const useAgentDest = (p: Provider) => useLocalStorage<AgentDest>(`trame:termAgentDest:${p}`, "terminal", DEST_CODEC);

async function call<T>(path: string, init: RequestInit = {}): Promise<T> {
  const token = await termToken();
  const r = await fetch(path, { ...init, headers: { "content-type": "application/json", ...init.headers as Record<string, string>, "x-trame-term": token } });
  const body = await r.json().catch(() => ({}));
  // the body rides along: a refused resume names the run that already holds the conversation
  if (!r.ok) throw Object.assign(new Error((body as { error?: string }).error ?? `agent: ${r.status}`), { body });
  return body as T;
}
export const listRuns = () => call<RunSummary[]>("/api/agent/runs");
export const startRun = (body: { cwd: string; resume?: string; mode?: string; provider?: Provider; account?: string }) =>
  call<RunSummary>("/api/agent/runs", { method: "POST", body: JSON.stringify(body) });
export const machineInfo = (node: string) => call<MachineInfo>(`/api/remote/${encodeURIComponent(node)}`);
// the same `cmdId` on a retry never starts a second agent
export const startRemoteRun = (node: string, body: { cmdId: string; cwd: string; provider: string; account?: string }) =>
  call<RunSummary>(`/api/remote/${encodeURIComponent(node)}/runs`, { method: "POST", body: JSON.stringify(body) });
const movePath = (node: string, id: string) => `/api/remote/${encodeURIComponent(node)}/move/${id}`;
// what moving a run of this computer to `node` would carry, and why it can't
export const previewMove = (node: string, id: string) => call<MovePreview>(movePath(node, id));
// the same for conversation `session` in the shell `term`, before it leaves it
export const previewShellMove = (node: string, term: string, session: string) =>
  call<MovePreview>(`/api/remote/${encodeURIComponent(node)}/move-shell/${encodeURIComponent(term)}?session=${encodeURIComponent(session)}`);
export const startMove = (node: string, id: string, body: { label: string; text: string }) =>
  call<{ ok: boolean }>(movePath(node, id), { method: "POST", body: JSON.stringify(body) });
export const callOffMove = (node: string, id: string) => call<{ ok: boolean }>(movePath(node, id), { method: "DELETE" });
const bringPath = (node: string, id: string) => `/api/remote/${encodeURIComponent(node)}/runs/${encodeURIComponent(id)}/bring`;
// the other way: the run `id` of `node` comes to this computer
export const previewBring = (node: string, id: string) => call<MovePreview>(bringPath(node, id));
// the same `cmdId` on a retry never moves it twice
export const startBring = (node: string, id: string, body: { cmdId: string; text: string }) =>
  call<{ ok: boolean }>(bringPath(node, id), { method: "POST", body: JSON.stringify(body) });
export const callOffBring = (node: string, id: string) => call<{ ok: boolean }>(bringPath(node, id), { method: "DELETE" });
const runPath = (id: string) => {
  const remote = remoteRun(id);
  return remote ? `/api/remote/${encodeURIComponent(remote.node)}/runs/${encodeURIComponent(remote.run)}` : `/api/agent/runs/${id}`;
};
// leaves an image with a run, wherever it is, for the prompt that then names its id
export const putRunImage = (id: string, image: Blob, signal: AbortSignal) =>
  call<{ id: string }>(`${runPath(id)}/images`, { method: "POST", body: image, headers: { "content-type": image.type }, signal }).then((r) => r.id);
export const restartRun = (id: string) => call<{ ok: boolean }>(`/api/agent/runs/${id}/restart`, { method: "POST" });
// an idle run continues in a Trame shell, and an idle shell's Claude in the agent view
export const runToTerminal = (id: string) => call<{ term: string }>(`/api/agent/runs/${id}/handoff`, { method: "POST" });
// `session` and `cwd` are what the user saw there: anything else stays; `wait` answers once the run takes prompts
export const terminalToRun = (from: { term: string; session: string; cwd?: string | null; wait?: boolean }) =>
  call<RunSummary>("/api/agent/handoff", { method: "POST", body: JSON.stringify(from) });
// the run already holding a conversation, from a refused start
export const heldBy = (e: unknown) => ((e as { body?: { run?: string } }).body?.run) ?? null;
// how a hook posts into a run's inbox: its URL and the run's own secret
export const runHook = (id: string) => call<{ url: string; token: string; header: string }>(`/api/agent/runs/${id}/hook`);
export const listenOnRelay = (id: string, on: boolean) =>
  call<{ on: boolean }>(`/api/agent/runs/${id}/relay`, { method: "POST", body: JSON.stringify({ on }) });
export const deleteRun = (id: string) => call<{ ok: boolean }>(`/api/agent/runs/${id}`, { method: "DELETE" });

type Frame =
  // `control`: a remote run may be driven from here; `writerOn`: the other machine driving it, if any
  | { type: "attached"; lease: number; control?: boolean; writer?: number; writerOn?: string | null }
  | { type: "snapshot"; epoch: string; seq: number; writer: number; writerOn?: string | null; state: RunState }
  | { type: "event"; epoch: string; seq: number; kind: string; payload: P }
  | { type: "lease"; writer: number; writerOn?: string | null }
  | { type: "reply"; commandId: string; accepted: boolean; reason?: string };

export type RunView = {
  state: RunState | null;
  epoch: string | null;
  connected: boolean;
  writer: boolean;
  // whether this window may drive the run: a remote one only when its machine allows it
  control: boolean;
  // who drives it: nobody, or the other machine a writer is on (null: a window on the run's own machine)
  free: boolean;
  writerOn: string | null;
  gone: boolean;
  // why the backend let go of it, e.g. "remote control is off on that machine"
  goneReason?: string;
  send: (kind: string, payload?: P) => Promise<Reply>;
  takeOver: () => void;
};

// Hermes has no crypto.randomUUID; a command id only has to be unique per socket
let commands = 0;
export const commandId = () => `${Date.now().toString(36)}-${(++commands).toString(36)}-${Math.random().toString(36).slice(2)}`;

// a remote command this old is given up on rather than sent again
const ANSWER_LIMIT = 15_000;
const UNATTACHED = { state: null, epoch: null, connected: false, writer: false, control: false, free: false, writerOn: null, gone: false };

/** A run on another machine is `<machine>/<run id>`: reached through the hub, and driven only if that machine allows it. */
export function remoteRun(id: string): { node: string; run: string } | null {
  const at = id.indexOf("/");
  return at > 0 ? { node: id.slice(0, at), run: id.slice(at + 1) } : null;
}

// Follow one run over its WebSocket: resume from the last event seen, take the writer lease, batch renders.
export function useAgentRun(id: string): RunView {
  const [view, setView] = useState<Omit<RunView, "send" | "takeOver">>(UNATTACHED);
  const fresh = () => ({
    state: null as RunState | null,
    epoch: null as string | null,
    seq: 0,
    lease: 0,
    writer: false,
    control: false,
    free: false,
    writerOn: null as string | null,
  });
  const cur = useRef(fresh());
  const ws = useRef<WebSocket | null>(null);
  const pending = useRef(new PendingCommands());
  // set by Take over: the next attach claims the lease even from another window
  const claim = useRef(false);
  const [generation, setGeneration] = useState(0);

  useEffect(() => {
    cur.current = fresh();
    setView(UNATTACHED);
  }, [id]);

  useEffect(() => {
    let alive = true;
    let frame = 0;
    let retry: ReturnType<typeof setTimeout> | undefined;
    // streamed deltas arrive faster than frames: render at most once per frame
    const flush = () => {
      frame = 0;
      const c = cur.current;
      setView((v) => ({ ...v, state: c.state, epoch: c.epoch, writer: c.writer, control: c.control, free: c.free, writerOn: c.writerOn }));
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(flush);
    };
    const connect = async (fresh: boolean) => {
      const token = await termToken(fresh).catch(() => null);
      if (!alive || !token) return;
      // the host resolves a path against the backend's origin
      const remote = remoteRun(id);
      const sock = new WebSocket(`${runPath(id)}/ws`);
      ws.current = sock;
      sock.onopen = () => {
        const c = cur.current;
        // opening a remote run never takes it from whoever drives it
        const role = !remote || claim.current ? "writer" : "writer-if-free";
        claim.current = false;
        sock.send(JSON.stringify({ type: "attach", token, role, epoch: c.epoch, afterSeq: c.epoch ? c.seq : undefined }));
        setView((v) => ({ ...v, connected: true }));
      };
      sock.onmessage = (m) => {
        const f = JSON.parse(String(m.data)) as Frame;
        const c = cur.current;
        if (f.type === "attached") {
          c.lease = f.lease;
          c.writer = f.lease > 0;
          c.control = !remote || !!f.control;
          c.free = f.writer === 0;
          c.writerOn = f.writerOn ?? null;
          // unanswered when the connection dropped: the run answers a command it already took, without running it again
          if (c.writer) for (const message of pending.current.unanswered()) sock.send(message);
          else pending.current.refuseAll("another window is driving this run now");
        } else if (f.type === "lease") {
          c.writer = c.lease > 0 && f.writer === c.lease;
          c.free = f.writer === 0;
          c.writerOn = f.writerOn ?? null;
        } else if (f.type === "snapshot") {
          c.writer = c.lease > 0 && f.writer === c.lease;
          c.free = f.writer === 0;
          c.writerOn = f.writerOn ?? null;
          c.state = f.state;
          c.epoch = f.epoch;
          c.seq = f.seq;
        } else if (f.type === "event") {
          // a new epoch always starts with a snapshot; an older event was already applied
          if (!c.state || f.epoch !== c.epoch || f.seq <= c.seq) return;
          c.state = applyEvent(c.state, f.kind, f.payload);
          c.seq = f.seq;
        } else if (f.type === "reply") {
          pending.current.settle(f.commandId, { accepted: f.accepted, reason: f.reason });
          return;
        }
        schedule();
      };
      sock.onclose = (e) => {
        if (ws.current === sock) ws.current = null;
        if (!alive) return;
        if (!remote || e.code === CLOSE_GONE) pending.current.refuseAll("disconnected");
        if (e.code === CLOSE_GONE) return setView((v) => ({ ...v, connected: false, gone: true, goneReason: e.reason || undefined }));
        setView((v) => ({ ...v, connected: false }));
        retry = setTimeout(() => void connect(e.code === CLOSE_AUTH), 1000);
      };
    };
    void connect(false);
    return () => {
      alive = false;
      clearTimeout(retry);
      if (frame) cancelAnimationFrame(frame);
      const sock = ws.current;
      const commands = pending.current;
      ws.current = null;
      pending.current = new PendingCommands();
      if (!sock) return commands.refuseAll("disconnected");
      // a message sent just before leaving is answered before the connection closes
      sock.onmessage = (m) => {
        const f = JSON.parse(String(m.data)) as Frame;
        if (f.type === "reply") commands.settle(f.commandId, { accepted: f.accepted, reason: f.reason });
      };
      sock.onclose = () => commands.refuseAll("disconnected");
      commands.whenIdle(() => sock.close());
    };
  }, [id, generation]);

  const send = useCallback((kind: string, payload: P = {}) => {
    const sock = ws.current;
    const epoch = cur.current.epoch;
    if (!sock || sock.readyState !== WebSocket.OPEN || !epoch) {
      return Promise.resolve({ accepted: false, reason: "not connected" });
    }
    const cmd = commandId();
    const message = JSON.stringify({ type: "command", commandId: cmd, epoch, kind, payload });
    sock.send(message);
    return pending.current.add(cmd, message, remoteRun(id) ? ANSWER_LIMIT : undefined);
  }, [id]);
  // attaching again as a writer takes the lease back from another window
  const takeOver = useCallback(() => {
    claim.current = true;
    setGeneration((g) => g + 1);
  }, []);
  return { ...view, send, takeOver };
}

// The runs Trame owns, refreshed while something shows them.
export function useAgentRuns(enabled: boolean) {
  const [runs, setRuns] = useState<RunSummary[]>([]);
  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    const load = () => listRuns().then((r) => alive && setRuns(r), () => {});
    void load();
    const timer = setInterval(load, 3000);
    return () => {
      alive = false;
      clearInterval(timer);
    };
  }, [enabled]);
  return runs;
}
