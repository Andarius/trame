export const commands = [
  ["board", "Sessions board"],
  ["list", "Sessions list"],
  ["graph", "Sessions graph"],
  ["timeline", "Timeline"],
  ["explore", "Explore reports and files"],
  ["insights", "Insights"],
  ["due", "Due todos"],
  ["settings", "Settings"],
  ["diagnostics", "Diagnostics"],
  ["whats-new", "What's new"],
  ["New session", "New session"],
  ["New database", "New database"],
] as const;

export type PaletteScope = "all" | "term" | "session" | "page" | "project" | "database" | "command";

export const PALETTE_SCOPES: readonly { key: PaletteScope; label: string }[] = [
  { key: "all", label: "All" },
  { key: "term", label: "Terminals" },
  { key: "session", label: "Sessions" },
  { key: "page", label: "Pages" },
  { key: "project", label: "Projects" },
  { key: "database", label: "DBs" },
  { key: "command", label: "> Cmds" },
];

export type TermHit = {
  id: string;
  title: string;
  sub: string;
  agent: string | null;
  state?: "working" | "waiting" | null;
  project?: string;
};

export function matchingCommands(input: string, includeAll = false) {
  const trimmed = input.trim();
  const isCmd = trimmed.startsWith(">");
  const words = trimmed.replace(/^>/, "").toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length && !isCmd && !includeAll) return [];
  return commands.filter(([route, title]) =>
    words.every((word) => (title + " " + route).toLowerCase().includes(word)),
  );
}

export function rankText(title: string, sub: string, query: string): number {
  const q = query.trim().toLowerCase();
  if (!q) return 0;
  const tl = title.toLowerCase();
  const pos = tl.indexOf(q);
  if (pos === 0) return 0;
  if (pos > 0) return /[^a-z0-9]/i.test(title[pos - 1] ?? "") ? 1 : 2;
  if (sub.toLowerCase().includes(q)) return 3;
  return 4;
}

// open shells whose name, agent session, project or folder contains every word of the query, prefix matches first
export function matchTerms<T extends TermHit>(all: readonly T[], query: string): T[] {
  const trimmed = query.trim();
  const words = trimmed.toLowerCase().split(/\s+/).filter(Boolean);
  const filtered = all.filter((t) => {
    const hay = `${t.title} ${t.sub} ${t.project ?? ""}`.toLowerCase();
    return words.every((w) => hay.includes(w));
  });
  if (!trimmed) return filtered;
  return filtered.sort((a, b) => rankText(a.title, a.sub, trimmed) - rankText(b.title, b.sub, trimmed));
}

export function splitHighlight(text: string, query: string): { text: string; hit: boolean }[] {
  const cleaned = query.trim().replace(/^>/, "").trim();
  if (!cleaned || !text) return [{ text, hit: false }];
  const words = [...new Set(cleaned.split(/\s+/).filter(Boolean))].sort((a, b) => b.length - a.length);
  if (!words.length) return [{ text, hit: false }];
  const escaped = words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  const re = new RegExp(`(${escaped})`, "ig");
  const parts = text.split(re).filter(Boolean);
  const out: { text: string; hit: boolean }[] = [];
  for (const part of parts) {
    const hit = words.some((w) => part.toLowerCase() === w.toLowerCase());
    const prev = out.at(-1);
    if (prev && prev.hit === hit) prev.text += part;
    else out.push({ text: part, hit });
  }
  return out;
}

export function nextScope(current: PaletteScope, dir: 1 | -1): PaletteScope {
  const i = PALETTE_SCOPES.findIndex((s) => s.key === current);
  const next = (i + dir + PALETTE_SCOPES.length) % PALETTE_SCOPES.length;
  return PALETTE_SCOPES[next].key;
}

export function hitScope(kind: "term" | "session" | "client" | "page" | "database" | "command"): PaletteScope {
  return kind === "client" ? "project" : kind;
}

export function isContentMatch(hit: { match_in?: string }): boolean {
  return hit.match_in === "body" || hit.match_in === "sub";
}
