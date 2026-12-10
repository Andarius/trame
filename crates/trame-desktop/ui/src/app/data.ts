import { useCallback, useEffect, useRef, useState } from "react";
import { markPluginEnabled, setEnabledPlugins, setPluginStatuses } from "../plugins/web-api-state";
import { useRefreshAt } from "./clock";
import {
  DUE_CHANGED,
  PAGES_CHANGED,
  getDemo,
  getDue,
  getPlugins,
  getStatus,
  listUdbs,
  pollBoard,
  pollPages,
  subscribeApiChange,
  type AppStatus,
  type BoardData,
  type DueTodo,
  type PageMeta,
  type PluginManifest,
  type UdbMeta,
} from "../api";

function keepSame<T>(value: T) {
  return (previous: T) => (JSON.stringify(previous) === JSON.stringify(value) ? previous : value);
}

export function useWorkspace() {
  const [board, setBoard] = useState<BoardData | null>(null);
  const [status, setStatus] = useState<AppStatus | null>(null);
  const [pages, setPages] = useState<PageMeta[]>([]);
  const [dbs, setDbs] = useState<UdbMeta[]>([]);
  const [plugins, setPlugins] = useState<PluginManifest[]>([]);
  const [due, setDue] = useState<DueTodo[]>([]);
  const [error, setError] = useState("");
  const request = useRef<() => void>(() => {});

  useEffect(() => {
    let active = true,
      busy = false,
      queued = false;
    let boardTag: string | null = null,
      pagesTag: string | null = null;
    let timer: ReturnType<typeof setTimeout>;
    let seedTimer: ReturnType<typeof setTimeout>;
    let waitingForSeed = false;
    async function watchSeed() {
      try {
        const demo = await getDemo();
        if (!active) return;
        if (demo.phase === "failed") {
          setError(demo.error ?? "Demo seed failed");
          return;
        }
        if (!demo.active || demo.seeded) {
          void load();
          return;
        }
      } catch {
        /* Retry while the demo is starting up. */
      }
      if (active) seedTimer = setTimeout(watchSeed, 200);
    }
    async function load() {
      clearTimeout(timer);
      if (busy) {
        queued = true;
        return;
      }
      busy = true;
      const results = await Promise.allSettled([
        pollBoard(boardTag).then((next) => {
          if (active && next) {
            boardTag = next.etag;
            setPluginStatuses(next.data.statuses);
            setBoard(next.data);
          }
        }),
        pollPages(pagesTag).then((next) => {
          if (active && next) {
            pagesTag = next.etag;
            setPages(next.data);
          }
        }),
        getStatus().then((next) => {
          if (!active) return;
          setStatus(keepSame<AppStatus | null>(next));
          if (next.demo && !waitingForSeed) {
            waitingForSeed = true;
            void watchSeed();
          }
        }),
        listUdbs().then((next) => {
          if (active && Array.isArray(next)) setDbs(keepSame(next));
        }),
        getPlugins().then((next) => {
          if (active && Array.isArray(next)) {
            setPlugins(keepSame(next));
            setEnabledPlugins(next.filter((p) => p.enabled).map((p) => p.id));
          }
        }),
        getDue().then((next) => {
          const limit = new Date();
          limit.setDate(limit.getDate() + 7);
          limit.setHours(23, 59, 59, 999);
          if (active) setDue(keepSame(next.filter((d) => new Date(d.due + "T00:00:00") <= limit)));
        }),
      ]);
      if (!active) return;
      const failed = results.find((r) => r.status === "rejected");
      setError(failed?.status === "rejected" ? String(failed.reason) : "");
      busy = false;
      timer = setTimeout(load, queued ? 0 : 5000);
      queued = false;
    }
    request.current = load;
    const unsubscribe = subscribeApiChange(DUE_CHANGED, load);
    const unsubscribePages = subscribeApiChange(PAGES_CHANGED, load);
    void load();
    return () => {
      active = false;
      unsubscribe();
      unsubscribePages();
      clearTimeout(timer);
      clearTimeout(seedTimer);
      request.current = () => {};
    };
  }, []);
  const refresh = useCallback(() => request.current(), []);
  const pluginChanged = (id: string, enabled: boolean) => {
    markPluginEnabled(id, enabled);
    setPlugins((old) => old.map((p) => p.id === id ? { ...p, enabled } : p));
    refresh();
  };
  const firstDue = due.reduce((earliest, item) => Math.min(earliest, Date.parse(item.due + "T23:59:59") + 1), Infinity);
  const dueLate = firstDue <= Date.now();
  useRefreshAt(dueLate ? Infinity : firstDue);
  return { board, pages, dbs, due, dueLate, plugins, pluginChanged, status, error, refresh };
}
