import { useSyncExternalStore } from "react";

const listeners = new Set<() => void>();
const cache = new Map<string, { raw: string | null; value: unknown }>();

/** Reads a JSON value kept in localStorage; `fallback` when it is missing, unreadable or fails `valid`. */
export function readStored<T>(key: string, fallback: T, valid: (value: unknown) => value is T = (v): v is T => true): T {
  try {
    const raw = globalThis.localStorage?.getItem(key) ?? null;
    if (raw === null) return fallback;
    const value: unknown = JSON.parse(raw);
    return valid(value) ? value : fallback;
  } catch {
    return fallback;
  }
}

export function writeStored(key: string, value: unknown) {
  try {
    globalThis.localStorage?.setItem(key, JSON.stringify(value));
  } catch {
    // Keep working in memory.
  }
  cache.delete(key);
  listeners.forEach((listener) => listener());
}

/** A localStorage-backed value shared by every component using the same key. */
export function useStored<T>(key: string, fallback: T, valid?: (value: unknown) => value is T) {
  const value = useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    () => {
      const raw = globalThis.localStorage?.getItem(key) ?? null;
      const hit = cache.get(key);
      if (hit && hit.raw === raw) return hit.value as T;
      const next = readStored(key, fallback, valid);
      cache.set(key, { raw, value: next });
      return next;
    },
  );
  return [value, (next: T) => writeStored(key, next)] as const;
}

const strings = (value: unknown): value is string[] => Array.isArray(value) && value.every((x) => typeof x === "string");
const FLAG = (value: unknown): value is boolean => typeof value === "boolean";

/** Starred pages: per-install shortcuts to deep pages. */
export function useStarred() {
  const [list, setList] = useStored<string[]>("trame:starred", [], strings);
  const toggleStar = (id: string) => setList(list.includes(id) ? list.filter((x) => x !== id) : [...list, id]);
  return { starred: new Set(list), toggleStar };
}

export const useWelcomeHidden = () => useStored<boolean>("trame:welcomeHidden", false, FLAG);
