// Adapted from Trame app/web/src/term/fold-older.ts at v0.38.0 (licenses/trame-MIT.txt).
// agents idle past this fold into one row at the bottom of their sidebar group; set in Settings › Agents, per browser
import { useLocalStorage } from "./preferences";

export const FOLD_OLDER = { "12h": "12 hours", "1d": "1 day", "3d": "3 days", "7d": "1 week", never: "Never" } as const;
export type FoldOlder = keyof typeof FOLD_OLDER;
const HOURS: Record<FoldOlder, number> = { "12h": 12, "1d": 24, "3d": 72, "7d": 168, never: Infinity };
export const foldAfterMs = (v: FoldOlder) => HOURS[v] * 3600_000;

const CODEC = { parse: (raw: string): FoldOlder => (raw in FOLD_OLDER ? (raw as FoldOlder) : "1d"), stringify: String };

export const useFoldOlder = () => useLocalStorage<FoldOlder>("trame:termFoldOlder", "1d", CODEC);
