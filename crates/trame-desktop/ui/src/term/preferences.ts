import { useEffect, useRef, useState, type SetStateAction } from "react";
import { command } from "../reconciler/services";

declare global {
  var __trameTermStorageJSON: string | undefined;
}

function initialPreferences(): [string, string][] {
  try {
    const values: unknown = JSON.parse(globalThis.__trameTermStorageJSON ?? "{}");
    if (typeof values === "object" && values !== null) {
      return Object.entries(values).filter((entry): entry is [string, string] =>
        entry[0].startsWith("trame:term") && typeof entry[1] === "string");
    }
  } catch { /* Corrupt preferences start with defaults. */ }
  return [];
}

const preferences = new Map(initialPreferences());
export const readStore = (key: string) => preferences.get(key);
const listeners = new Set<(key: string) => void>();
export function writeStore(key: string, value: string) {
  if (preferences.get(key) === value) return;
  preferences.set(key, value);
  listeners.forEach((listener) => listener(key));
  command(0, "terminalPreference", { key, value });
}

type Codec<T> = { parse: (text: string) => T; stringify: (value: T) => string };

export function useLocalStorage<T>(key: string, initial: T, codec: Codec<T>) {
  const [value, setValue] = useState(() => {
    const raw = readStore(key);
    if (raw === undefined) return initial;
    try { return codec.parse(raw); } catch { return initial; }
  });
  const latest = useRef(value);
  const codecRef = useRef(codec);
  codecRef.current = codec;
  // another view of the same key (Settings and the dock) writes it
  useEffect(() => {
    const listener = (changed: string) => {
      const raw = readStore(key);
      if (changed !== key || raw === undefined || raw === codecRef.current.stringify(latest.current)) return;
      try {
        const next = codecRef.current.parse(raw);
        latest.current = next;
        setValue(next);
      } catch { /* a bad value keeps the current one */ }
    };
    listeners.add(listener);
    return () => void listeners.delete(listener);
  }, [key]);
  const save = (update: SetStateAction<T>) => {
    const next = typeof update === "function" ? (update as (value: T) => T)(latest.current) : update;
    latest.current = next;
    writeStore(key, codec.stringify(next));
    setValue(next);
  };
  return [value, save] as const;
}

export const BOOL_CODEC = { parse: (raw: string) => raw === "true", stringify: String };
export const SET_CODEC: Codec<Set<string>> = {
  parse: (raw) => {
    const values: unknown = JSON.parse(raw);
    return new Set(Array.isArray(values) ? values.filter((value): value is string => typeof value === "string") : []);
  },
  stringify: (set) => JSON.stringify([...set]),
};
export const HINTINGS = ["desktop", "slight", "full", "none"] as const;
export type Hinting = (typeof HINTINGS)[number];
export const HINTING_CODEC: Codec<Hinting> = { parse: (raw) => HINTINGS.find((value) => value === raw) ?? "desktop", stringify: String };
export const FONT_STEPS = { min: -5, max: 19 };
export const FONT_STEP_CODEC: Codec<number> = { parse: (raw) => Number(raw) || 0, stringify: String };
// what each window adds to that size, by window name (Ctrl + = - in a shell)
export const WINDOW_ZOOMS_CODEC: Codec<Record<string, number>> = {
  parse: (raw) => {
    const zooms: unknown = JSON.parse(raw);
    return Object.fromEntries(Object.entries(zooms && typeof zooms === "object" ? zooms : {})
      .filter((entry): entry is [string, number] => Number.isFinite(entry[1])));
  },
  stringify: JSON.stringify,
};
export const enumCodec = <T extends string>(values: readonly T[]): Codec<T> => ({
  parse: (raw) => values.find((value) => value === raw) ?? values[0],
  stringify: String,
});

// a plain click opens a shell's link, also while a program (Claude Code fullscreen) takes the mouse
export const useClickLinks = () => useLocalStorage("trame:termClickLinks", true, BOOL_CODEC);
