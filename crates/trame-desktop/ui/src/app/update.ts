// Adapted from Trame app/web/src/app/App.tsx update state (licenses/trame-MIT.txt).
import { useEffect, useSyncExternalStore } from "react";
import { applyUpdate, getUpdate, openInBrowser, restartApp, type UpdateInfo } from "../api";

export type UpdateState = "idle" | "busy" | "done";
type Snapshot = { info: UpdateInfo | null; state: UpdateState; error?: string; dismissed: boolean };

let snap: Snapshot = { info: null, state: "idle", dismissed: false };
const listeners = new Set<() => void>();
const set = (patch: Partial<Snapshot>) => {
  snap = { ...snap, ...patch };
  for (const listener of listeners) listener();
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

export function checkUpdate(force = false) {
  return getUpdate(force).then((info) => set({ info, ...(info.applied ? { state: "done" as const } : {}) })).catch(() => {});
}

/** Applies the update, restarts once it is applied, or opens the release when the build can't update itself. */
export function runUpdate() {
  const { info, state } = snap;
  if (!info || info.building) return;
  if (!info.canSelfUpdate) {
    void openInBrowser(info.releaseUrl);
    return;
  }
  if (state === "done") {
    void restartApp().catch(() => {});
    return;
  }
  if (state !== "idle") return;
  set({ state: "busy", error: undefined });
  applyUpdate().then(
    (r) => set({ state: r.ok ? "done" : "idle", error: r.error }),
    () => set({ state: "idle" }),
  );
}

export const dismissUpdate = () => set({ dismissed: true });

/** The shared update info: checked at start and every 30 minutes, polled every 2s during a rebuild. */
export function useUpdate() {
  const value = useSyncExternalStore(subscribe, () => snap);
  const polling = value.state === "busy" || !!value.info?.building;
  useEffect(() => {
    void checkUpdate();
    const timer = setInterval(() => void checkUpdate(), 30 * 60 * 1000);
    return () => clearInterval(timer);
  }, []);
  useEffect(() => {
    if (!polling) return;
    const timer = setInterval(() => void checkUpdate(), 2000);
    return () => clearInterval(timer);
  }, [polling]);
  return value;
}

export const useUpdateSnapshot = () => useSyncExternalStore(subscribe, () => snap);
