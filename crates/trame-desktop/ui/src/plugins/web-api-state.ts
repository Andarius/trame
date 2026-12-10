import { useSyncExternalStore } from "react";
import type { StatusDef } from "../api";
import { subscribeResolvedTheme, resolvedTheme } from "../reconciler/services";

let enabled = new Set<string>();
const enabledListeners = new Set<() => void>();
const settingsListeners = new Set<(id: string) => void>();

export function setEnabledPlugins(ids: readonly string[]) {
  const next = new Set(ids);
  if (enabled.size === next.size && [...next].every((id) => enabled.has(id))) return;
  enabled = next;
  for (const listener of enabledListeners) listener();
}

export function markPluginEnabled(id: string, on: boolean) {
  setEnabledPlugins(on ? [...enabled, id] : [...enabled].filter((entry) => entry !== id));
}

export const isPluginEnabled = (id: string) => enabled.has(id);

function subscribeEnabled(listener: () => void) {
  enabledListeners.add(listener);
  return () => { enabledListeners.delete(listener); };
}

export function usePluginEnabled(id: string) {
  return useSyncExternalStore(subscribeEnabled, () => isPluginEnabled(id));
}

export function subscribePluginSettings(listener: (id: string) => void) {
  settingsListeners.add(listener);
  return () => { settingsListeners.delete(listener); };
}

export function openPluginSettings(id: string) {
  for (const listener of settingsListeners) listener(id);
  return true;
}

export type { Resolved } from "../reconciler/services";
export function useResolvedTheme() {
  return useSyncExternalStore(subscribeResolvedTheme, resolvedTheme);
}

let statuses: readonly StatusDef[] = [];
export function setPluginStatuses(next: readonly StatusDef[]) {
  statuses = next;
}

const defaultStatusColors = new Map([
  ["todo", "#6ca9e8"], ["active", "#7bd88f"], ["paused", "#e3c567"], ["blocked", "#e06c75"], ["done", "#6b7280"],
]);
export function statusColor(status: string) {
  return statuses.find((entry) => entry.key === status)?.color ?? defaultStatusColors.get(status) ?? "#6b7280";
}
