import { useSyncExternalStore } from "react";

export type Theme = "system" | "light" | "dark";
export const SCALES = [0.9, 1, 1.1, 1.25, 1.5] as const;
type Scale = (typeof SCALES)[number];
type Preferences = { theme: Theme; scale: Scale };
const KEY = "trame:native-appearance";
const defaults: Preferences = { theme: "system", scale: 1 };

const read = (): Preferences => {
  try {
    const stored = globalThis.localStorage?.getItem(KEY);
    const value = stored ? JSON.parse(stored) as Partial<Preferences> : defaults;
    return {
      theme: value.theme === "dark" || value.theme === "light" ? value.theme : "system",
      scale: value.scale !== undefined && SCALES.includes(value.scale) ? value.scale : 1,
    };
  } catch {
    return defaults;
  }
};
let preferences = read();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
};

export function useTheme(): Theme {
  return useSyncExternalStore(subscribe, () => preferences.theme);
}
export function useScale(): number {
  return useSyncExternalStore(subscribe, () => preferences.scale);
}
export function setAppearance(changes: Partial<Preferences>) {
  preferences = { ...preferences, ...changes };
  try {
    globalThis.localStorage?.setItem(KEY, JSON.stringify(preferences));
  } catch {
    // Keep the current window preference.
  }
  listeners.forEach((listener) => listener());
}
