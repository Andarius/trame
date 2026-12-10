// UI performance recorder: navigations and input latency, measured with DOM and Performance APIs
// only (no framework hooks), so a rewrite of the UI keeps the same numbers. Posts JSONL records to
// /api/perf. Schema: docs-site native-runtime.md, "Performance recording".
import { readStore, writeStore } from "../ui/storage";
import { apiPath, routeKey } from "./keys";

export const PERF_KEY = "trame:perf";
const QUIET_MS = 300; // no DOM change and no request in flight this long = settled
const MAX_MS = 15_000;
const FLUSH_MS = 10_000;
const KEEP = 500; // records kept in memory for tests (window.__tramePerf)
// live widgets that repaint on their own (a streaming terminal) never count as the view changing
const IGNORE = ".xterm, [data-perf-ignore]";

type Base = { v: 1; at: string; ui: string; engine: string; build: string };
export type ApiCall = { path: string; start: number; ms: number; server: number | null; bytes: number | null };
export type NavRecord = Base & {
  kind: "nav";
  from: string | null;
  to: string;
  trigger: "load" | "pointer" | "key" | "history";
  response: number | null; // input → first frame after the first DOM change
  settled: number; // input → DOM quiet with no request in flight
  timedOut: boolean;
  jank: number; // sum of frame time over 50ms while settling
  longestFrame: number;
  dom: number; // elements on the page once settled
  api: ApiCall[];
};
export type InputRecord = Base & { kind: "input"; route: string; type: "key" | "pointer"; ms: number[] };
export type PerfRecord = NavRecord | InputRecord;

function engine(ua: string) {
  const m = ua.match(/(Firefox|Chrome)\/(\d+)/) ?? ua.match(/AppleWebKit\/([\d.]+)/);
  if (!m) return "unknown";
  return m.length === 3 ? `${m[1].toLowerCase()}/${m[2]}` : `webkit/${m[1]}`;
}

export const perfEnabled = () => readStore(PERF_KEY) === "1";

type Nav = {
  from: string | null;
  to: string;
  trigger: NavRecord["trigger"];
  start: number;
  response: number | null;
  last: number; // last DOM change or response
  jank: number;
  longestFrame: number;
  hidden: boolean; // a hidden window stops painting: the timing is meaningless
};

let stop: (() => void) | null = null;
let labels = { ui: "unknown", build: "unknown" };

/** Labels every record with the UI framework and its build, so runs of two UIs compare. */
export const labelPerf = (l: { ui: string; build: string }) => void (labels = l);

/** Starts recording (idempotent); `atLoad` also times the app start, from page load. */
export function startPerfRecorder({ atLoad = false } = {}) {
  if (stop) return;
  writeStore(PERF_KEY, "1");
  const base = (): Base => ({ v: 1, at: new Date().toISOString(), ...labels, engine: engine(navigator.userAgent) });
  const kept: PerfRecord[] = [];
  let outbox: PerfRecord[] = [];
  const emit = (r: PerfRecord) => {
    outbox.push(r);
    kept.push(r);
    if (kept.length > KEEP) kept.shift();
  };

  // requests: in-flight count from fetch, timings (body included) from Resource Timing
  const origFetch = window.fetch;
  const inflight = new Set<number>();
  const calls: ApiCall[] = [];
  window.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const tracked = url.includes("/api/") && !url.includes("/api/perf");
    const t = performance.now();
    if (tracked) inflight.add(t);
    const p = origFetch.call(window, input, init);
    if (tracked) {
      void p.finally(() => {
        inflight.delete(t);
        touch();
      }).catch(() => {});
    }
    return p;
  }) as typeof fetch;
  const resources = new PerformanceObserver((list) => {
    for (const e of list.getEntries() as PerformanceResourceTiming[]) {
      if (!e.name.includes("/api/") || e.name.includes("/api/perf")) continue;
      const server = e.serverTiming?.find((s) => s.name === "app")?.duration ?? null;
      calls.push({
        path: apiPath(e.name),
        start: Math.round(e.startTime),
        ms: Math.round(e.responseEnd - e.startTime),
        server: server === null ? null : Math.round(server),
        bytes: e.encodedBodySize || null,
      });
    }
    // keep a minute of calls
    const cut = performance.now() - 60_000;
    while (calls.length && calls[0].start < cut) calls.shift();
  });
  resources.observe({ type: "resource" });

  // input latency: input → after the next frame, sampled per route and flushed as arrays
  let lastInput: { type: "key" | "pointer"; t: number } | null = null;
  let firstChange: number | null = null; // first painted change after the last input
  let samples = new Map<string, number[]>();
  const onInput = (type: "key" | "pointer") => (e: Event) => {
    lastInput = { type, t: e.timeStamp };
    firstChange = null;
    const t = e.timeStamp;
    const route = routeKey(location.href);
    requestAnimationFrame(() =>
      setTimeout(() => {
        const k = `${route}\n${type}`;
        samples.set(k, [...samples.get(k) ?? [], Math.round(performance.now() - t)]);
      })
    );
  };
  const onKey = onInput("key");
  const onPointer = onInput("pointer");
  window.addEventListener("keydown", onKey, { capture: true, passive: true });
  window.addEventListener("pointerdown", onPointer, { capture: true, passive: true });

  // navigations: a location change opens a measurement, closed once the page settles
  let nav: Nav | null = null;
  let current = routeKey(location.href);
  const touch = () => {
    if (nav) nav.last = performance.now();
  };
  // a change counts once its frame is painted: after the next animation frame, not at the mutation
  let painting = false;
  let changedAt = 0;
  const afterPaint = () => {
    painting = false;
    const p = performance.now();
    if (nav) {
      if (nav.response === null && changedAt >= nav.start) nav.response = Math.round(p - nav.start);
      nav.last = Math.max(nav.last, p);
    }
    if (lastInput && firstChange === null && changedAt >= lastInput.t) firstChange = p;
  };
  const mutations = new MutationObserver((records) => {
    if (!records.some((r) => !(r.target instanceof Element ? r.target : r.target.parentElement)?.closest(IGNORE))) {
      return;
    }
    touch();
    if (painting) return;
    painting = true;
    changedAt = performance.now();
    requestAnimationFrame(() => setTimeout(afterPaint));
  });
  // a view switch can be only a show/hide: class and style changes count too
  mutations.observe(document.documentElement, {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: ["class", "style", "hidden"],
  });

  let frame = 0;
  let prevFrame = 0;
  const onFrame = (t: number) => {
    if (!nav) return;
    if (prevFrame) {
      const gap = t - prevFrame;
      nav.jank += Math.max(0, gap - 50);
      nav.longestFrame = Math.max(nav.longestFrame, gap);
    }
    prevFrame = t;
    frame = requestAnimationFrame(onFrame);
  };
  const finish = (timedOut: boolean) => {
    if (!nav) return;
    const n = nav;
    nav = null;
    cancelAnimationFrame(frame);
    if (n.hidden) return;
    const end = n.last;
    emit({
      ...base(),
      kind: "nav",
      from: n.from,
      to: n.to,
      trigger: n.trigger,
      response: n.response,
      settled: Math.round(end - n.start),
      timedOut,
      jank: Math.round(n.jank),
      longestFrame: Math.round(n.longestFrame),
      dom: document.getElementsByTagName("*").length,
      api: calls.filter((c) => c.start >= n.start - 50 && c.start <= end).map((c) => ({ ...c, start: c.start - Math.round(n.start) })),
    });
  };
  const begin = (from: string | null, to: string, trigger: Nav["trigger"], start: number) => {
    if (nav) finish(false);
    const response = firstChange !== null && firstChange >= start ? Math.round(firstChange - start) : null;
    nav = { from, to, trigger, start, response, last: performance.now(), jank: 0, longestFrame: 0, hidden: document.hidden };
    prevFrame = 0;
    frame = requestAnimationFrame(onFrame);
  };
  const onUrl = (pop = false) => {
    const next = routeKey(location.href);
    if (next === current) return;
    // the app rewriting the URL mid-navigation (a redirect, a history entry beneath a card) is part of it
    if (nav && !pop && (!lastInput || lastInput.t <= nav.start)) {
      nav.to = next;
      current = next;
      return;
    }
    const recent = lastInput && performance.now() - lastInput.t < 1000 ? lastInput : null;
    begin(current, next, recent?.type ?? "history", recent?.t ?? performance.now());
    current = next;
  };
  const settle = setInterval(() => {
    if (!nav) return;
    const now = performance.now();
    const busy = [...inflight].some((t) => t >= nav!.start - 50);
    if (now - nav.start > MAX_MS) finish(true);
    else if (!busy && now - nav.last >= QUIET_MS) finish(false);
  }, 50);
  const { pushState, replaceState } = history;
  history.pushState = function (this: History, ...args: Parameters<History["pushState"]>) {
    pushState.apply(this, args);
    onUrl();
  };
  history.replaceState = function (this: History, ...args: Parameters<History["replaceState"]>) {
    replaceState.apply(this, args);
    onUrl();
  };
  const onPop = () => onUrl(true);
  window.addEventListener("popstate", onPop);
  if (atLoad) begin(null, current, "load", 0);

  const flush = () => {
    for (const [k, ms] of samples) {
      const [route, type] = k.split("\n");
      emit({ ...base(), kind: "input", route, type: type as "key" | "pointer", ms });
    }
    samples = new Map();
    if (!outbox.length) return;
    const body = JSON.stringify(outbox);
    outbox = [];
    performance.clearResourceTimings();
    void origFetch("/api/perf", { method: "POST", headers: { "content-type": "application/json" }, body, keepalive: true })
      .catch(() => {});
  };
  const timer = setInterval(flush, FLUSH_MS);
  const onHide = () => {
    if (!document.hidden) return;
    if (nav) nav.hidden = true;
    flush();
  };
  document.addEventListener("visibilitychange", onHide);

  (window as unknown as { __tramePerf: unknown }).__tramePerf = { records: kept, busy: () => nav !== null, flush };
  stop = () => {
    flush();
    clearInterval(timer);
    clearInterval(settle);
    cancelAnimationFrame(frame);
    mutations.disconnect();
    resources.disconnect();
    window.fetch = origFetch;
    history.pushState = pushState;
    history.replaceState = replaceState;
    window.removeEventListener("popstate", onPop);
    window.removeEventListener("keydown", onKey, { capture: true });
    window.removeEventListener("pointerdown", onPointer, { capture: true });
    document.removeEventListener("visibilitychange", onHide);
  };
}

export function stopPerfRecorder() {
  writeStore(PERF_KEY, null);
  stop?.();
  stop = null;
}
