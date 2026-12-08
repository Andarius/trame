// agents idle past this fold into one row at the bottom of their sidebar group; set in Settings › Agents, per browser
import { useSyncExternalStore } from "react";
import { readStore, writeStore } from "../ui/storage";

const KEY = "trame:termFoldOlder";
const CHANGED = "trame:fold-older";

export const FOLD_OLDER = { "12h": "12 hours", "1d": "1 day", "3d": "3 days", "7d": "1 week", never: "Never" } as const;
export type FoldOlder = keyof typeof FOLD_OLDER;
const HOURS: Record<FoldOlder, number> = { "12h": 12, "1d": 24, "3d": 72, "7d": 168, never: Infinity };
export const foldAfterMs = (v: FoldOlder) => HOURS[v] * 3600_000;

const read = (): FoldOlder => {
  const v = readStore(KEY);
  return v && v in FOLD_OLDER ? (v as FoldOlder) : "1d";
};

// this window's Settings, or another Trame window (a storage event)
const subscribe = (on: () => void) => {
  addEventListener(CHANGED, on);
  addEventListener("storage", on);
  return () => {
    removeEventListener(CHANGED, on);
    removeEventListener("storage", on);
  };
};

export function useFoldOlder() {
  const value = useSyncExternalStore(subscribe, read);
  const set = (v: FoldOlder) => {
    writeStore(KEY, v);
    dispatchEvent(new Event(CHANGED));
  };
  return [value, set] as const;
}
