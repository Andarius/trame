// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/app/App.tsx and build-info.ts at v0.37.0 (licenses/trame-MIT.txt).
import { command } from "../reconciler/services";

// stamped by ui/build.mjs
declare const __BUILD_TIME__: string;
export const buildClock = () =>
  new Date(__BUILD_TIME__).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });

// what a reload restores, as upstream's URL does: the route, the open card, the Agents view's selection
export type ReloadState = { route: string; open: string | null; termSel: string };
const KEY = "trame:reloadState";

/** The host recreates the JS engine; the backend and the shells stay up. */
export function reloadWindow(state: ReloadState) {
  localStorage.setItem(KEY, JSON.stringify(state));
  command(0, "reload");
}

/** The state the last reload left, once. */
export function takeReloadState(): ReloadState | null {
  const raw = localStorage.getItem(KEY);
  if (raw === null) return null;
  localStorage.removeItem(KEY);
  try {
    const state = JSON.parse(raw) as Partial<ReloadState>;
    return typeof state.route === "string"
      ? { route: state.route, open: typeof state.open === "string" ? state.open : null, termSel: typeof state.termSel === "string" ? state.termSel : "all" }
      : null;
  } catch {
    return null;
  }
}
