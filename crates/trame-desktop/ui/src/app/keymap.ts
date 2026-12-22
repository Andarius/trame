// Adapted from Trame app/web/src/app/keymap.ts at v0.37.0 (licenses/trame-MIT.txt).
// Every app shortcut, by action, remappable in Settings › Keymap. Per machine (localStorage), not synced.
import { useSyncExternalStore } from "react";

export type KeyAction = { id: string; label: string; group: "App" | "Tabs" | "Terminals"; keys: readonly string[] };

// `Mod` is Ctrl or ⌘; a key is what the key types (`A`, `\`, `(`) or its name (`ArrowLeft`, `F5`, `PageUp`)
export const ACTIONS: readonly KeyAction[] = [
  { id: "app.find", label: "Find anything", group: "App", keys: ["Mod+P"] },
  { id: "app.findTerminal", label: "Find a terminal", group: "App", keys: ["Mod+Shift+P"] },
  { id: "page.find", label: "Find in the page", group: "App", keys: ["Mod+F"] },
  { id: "term.findAgent", label: "Find an agent in the sidebar", group: "Terminals", keys: ["Mod+Shift+K"] },
  { id: "app.sidebar", label: "Hide or show the sidebar", group: "App", keys: ["Mod+\\"] },
  { id: "app.details", label: "Hide or show the side panel", group: "App", keys: ["Mod+]", "Mod+Shift+\\"] },
  { id: "app.agents", label: "Show the terminals", group: "App", keys: ["Ctrl+`"] },
  { id: "app.settings", label: "Open settings", group: "App", keys: ["Mod+,"] },
  { id: "app.reload", label: "Reload the window", group: "App", keys: ["Mod+R", "F5"] },
  { id: "app.back", label: "Back", group: "App", keys: ["Alt+ArrowLeft", "Ctrl+Alt+ArrowLeft"] },
  { id: "app.forward", label: "Forward", group: "App", keys: ["Alt+ArrowRight", "Ctrl+Alt+ArrowRight"] },
  { id: "tabs.previous", label: "Previous tab", group: "Tabs", keys: ["Ctrl+Tab"] },
  ...Array.from({ length: 9 }, (_, i) => ({
    id: `tabs.go${i + 1}`,
    label: `Go to tab ${i + 1}`,
    group: "Tabs" as const,
    keys: [`Ctrl+${i + 1}`],
  })),
  { id: "term.newHere", label: "New tab in the focused pane", group: "Terminals", keys: ["Mod+T"] },
  { id: "term.newSame", label: "New session: same agent, same folder", group: "Terminals", keys: ["Mod+N"] },
  { id: "term.new", label: "New tab", group: "Terminals", keys: ["Ctrl+Shift+T"] },
  { id: "term.close", label: "Close the focused shell", group: "Terminals", keys: ["Ctrl+Shift+W"] },
  { id: "term.splitRight", label: "Split right", group: "Terminals", keys: ["Meta+D", "Ctrl+("] },
  { id: "term.splitDown", label: "Split down", group: "Terminals", keys: ["Meta+Shift+D", "Ctrl+)"] },
  { id: "term.zoom", label: "Maximize the focused pane", group: "Terminals", keys: ["Ctrl+Shift+E"] },
  {
    id: "term.prevTab",
    label: "Previous terminal tab",
    group: "Terminals",
    keys: ["Shift+ArrowLeft", "Ctrl+Shift+ArrowLeft", "Ctrl+PageUp"],
  },
  {
    id: "term.nextTab",
    label: "Next terminal tab",
    group: "Terminals",
    keys: ["Shift+ArrowRight", "Ctrl+Shift+ArrowRight", "Ctrl+PageDown"],
  },
  { id: "term.fontUp", label: "Bigger terminal font in this window", group: "Terminals", keys: ["Mod+=", "Mod++"] },
  { id: "term.fontDown", label: "Smaller terminal font in this window", group: "Terminals", keys: ["Mod+-"] },
  { id: "term.fontReset", label: "Reset this window's terminal font", group: "Terminals", keys: ["Mod+0"] },
];

const MODS = ["Ctrl", "Alt", "Shift", "Meta"] as const;
type Ev = Pick<KeyboardEvent, "key" | "code" | "ctrlKey" | "altKey" | "shiftKey" | "metaKey">;

const PUNCT: Record<string, string> = {
  Backslash: "\\",
  Backquote: "`",
  Equal: "=",
  Minus: "-",
  BracketLeft: "[",
  BracketRight: "]",
  Semicolon: ";",
  Quote: "'",
  Comma: ",",
  Period: ".",
  Slash: "/",
  NumpadAdd: "+",
  NumpadSubtract: "-",
};
const keyName = (key: string) => (key === " " ? "Space" : key.length === 1 ? key.toUpperCase() : key);
// the physical key, for digits and punctuation that layouts move behind Shift (not letters: AZERTY's A is KeyQ)
const codeName = (code: string) => /^(?:Digit|Numpad)(\d)$/.exec(code)?.[1] ?? PUNCT[code] ?? null;
const join = (mods: Iterable<string>, key: string) => {
  const on = new Set(mods);
  return [...MODS.filter((m) => on.has(m)), key].join("+");
};
// US-layout symbols behind Shift+digit: the host reports the unshifted key under Ctrl
const SHIFTED_DIGIT = [")", "!", "@", "#", "$", "%", "^", "&", "*", "("];
const isSymbol = (k: string) => k.length === 1 && !/[A-Z0-9]/.test(k);

// a combo as pressed, for recording: null for a lone modifier
export function comboOf(e: Ev): string | null {
  if (["Control", "Shift", "Alt", "Meta", "AltGraph", "CapsLock", "Dead"].includes(e.key)) return null;
  const key = keyName(e.key);
  const mods = MODS.filter((m) => e[`${m.toLowerCase()}Key` as "ctrlKey"]);
  // a typed symbol already says Shift: `Ctrl+(` on QWERTY (Shift+9) and AZERTY alike; the unshifted key itself does not
  const shifted = isSymbol(key) && key !== codeName(e.code);
  return join(shifted ? mods.filter((m) => m !== "Shift") : mods, key);
}

// the combos one event can be: what it typed, and its physical digit or punctuation key
function formsOf(e: Ev): Set<string> {
  const out = new Set<string>();
  const typed = comboOf(e);
  if (typed) out.add(typed);
  const code = codeName(e.code);
  const mods = MODS.filter((m) => e[`${m.toLowerCase()}Key` as "ctrlKey"]);
  if (typed && code) out.add(join(mods, code));
  const symbol = /^\d$/.test(code ?? "") ? SHIFTED_DIGIT[Number(code)] : code === "=" ? "+" : null;
  if (typed && e.shiftKey && symbol) out.add(join(mods.filter((m) => m !== "Shift"), symbol));
  return out;
}

// `Mod+Shift+P` → its concrete combos (`Mod` is Ctrl or Meta); null when unreadable
export function parseCombo(s: string): string[] | null {
  const mods: string[] = [];
  let rest = s.trim();
  for (let m; (m = /^(Mod|Ctrl|Alt|Shift|Meta)\+(.+)$/.exec(rest));) {
    mods.push(m[1]);
    rest = m[2];
  }
  if (!rest) return null;
  const key = keyName(rest);
  if (!mods.includes("Mod")) return [join(mods, key)];
  const base = mods.filter((m) => m !== "Mod");
  return [join([...base, "Ctrl"], key), join([...base, "Meta"], key)];
}

// how a combo reads: ⌘ on a Mac, Ctrl/⌘ for Mod elsewhere
export const showCombo = (s: string, mac = isMac()) =>
  s.replace(/\bMod\+/g, mac ? "⌘" : "Ctrl/⌘+").replace(/\bMeta\+/g, mac ? "⌘" : "Super+")
    .replace(/\bArrowLeft\b/, "←").replace(/\bArrowRight\b/, "→").replace(/\bArrowUp\b/, "↑").replace(/\bArrowDown\b/, "↓");
const isMac = () => typeof navigator !== "undefined" && navigator.platform?.startsWith("Mac");

// Store
const KEY = "trame:keymap";
const readStore = (key: string) => globalThis.localStorage?.getItem(key) ?? undefined;
const writeStore = (key: string, value: string | null) => {
  try {
    if (value === null) globalThis.localStorage?.removeItem(key);
    else globalThis.localStorage?.setItem(key, value);
  } catch {
    // keep the remap for this window
  }
};
type Overrides = Record<string, string[]>;
function load(): Overrides {
  try {
    const v: unknown = JSON.parse(readStore(KEY) ?? "{}");
    if (!v || typeof v !== "object" || Array.isArray(v)) return {};
    return Object.fromEntries(
      Object.entries(v).filter((e): e is [string, string[]] =>
        Array.isArray(e[1]) && e[1].every((k) => typeof k === "string")
      ),
    );
  } catch {
    return {};
  }
}
let overrides = load();
const listeners = new Set<() => void>();
function setOverrides(next: Overrides) {
  overrides = next;
  writeStore(KEY, Object.keys(next).length ? JSON.stringify(next) : null);
  listeners.forEach((l) => l());
}
export const useKeymap = () =>
  useSyncExternalStore((l) => {
    listeners.add(l);
    return () => listeners.delete(l);
  }, () => overrides);

const byId = new Map(ACTIONS.map((a) => [a.id, a]));
export const keysOf = (id: string, o: Overrides = overrides): readonly string[] => o[id] ?? byId.get(id)?.keys ?? [];
export const isDefault = (id: string, o: Overrides = overrides) => !(id in o);

export function setKeys(id: string, keys: string[]) {
  const def = byId.get(id)?.keys ?? [];
  const same = keys.length === def.length && keys.every((k, i) => k === def[i]);
  const { [id]: _, ...rest } = overrides;
  setOverrides(same ? rest : { ...rest, [id]: keys });
}
export const resetKeys = (id?: string) => setOverrides(id ? (({ [id]: _, ...rest }) => rest)(overrides) : {});

// true when `e` is one of action `id`'s shortcuts
export function pressed(id: string, e: Ev, o: Overrides = overrides): boolean {
  const forms = formsOf(e);
  return keysOf(id, o).some((k) => parseCombo(k)?.some((c) => forms.has(c)));
}

// the actions a combo already triggers, for conflict warnings and search
export function actionsFor(combo: string, o: Overrides = overrides): KeyAction[] {
  const want = new Set(parseCombo(combo) ?? []);
  return ACTIONS.filter((a) => keysOf(a.id, o).some((k) => parseCombo(k)?.some((c) => want.has(c))));
}
