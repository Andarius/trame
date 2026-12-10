// Adapted from Trame app/web/src/app/KeymapSettings.tsx at v0.38.0 (licenses/trame-MIT.txt).
import { useState } from "react";
import { Keyboard, X } from "lucide-react";
import { pill } from "../modals/modal-ui";
import { Button, IconButton } from "../ui/ui";
import { ACTIONS, actionsFor, comboOf, isDefault, keysOf, resetKeys, setKeys, showCombo, useKeymap, type KeyAction } from "../app/keymap";

const GROUPS = ["App", "Tabs", "Terminals"] as const;

type Pressed = Parameters<typeof comboOf>[0] & { preventDefault(): void; stopPropagation(): void };

// a combo from a key press in a recorder; Tab alone moves focus
const recorded = (e: Pressed): string | null | "cancel" => {
  if (e.key === "Tab" && !e.ctrlKey && !e.altKey && !e.metaKey) return null;
  e.preventDefault();
  e.stopPropagation();
  if (e.key === "Escape") return "cancel";
  return comboOf(e);
};

// Settings › Keymap: every shortcut by action; find by name or by pressing keys
// `initialQuery`: a Settings search hit, filtering to its action
export function KeymapSettings({ initialQuery = "" }: { initialQuery?: string }) {
  const o = useKeymap();
  const [query, setQuery] = useState(initialQuery);
  const [byKeys, setByKeys] = useState<string | null>(null);
  const [keyMode, setKeyMode] = useState(false);
  const [adding, setAdding] = useState<string | null>(null);
  const q = query.trim().toLowerCase();
  const hits = keyMode && byKeys ? new Set(actionsFor(byKeys, o).map((a) => a.id)) : null;
  const shown = ACTIONS.filter((a) => (hits ? hits.has(a.id) : !q || a.label.toLowerCase().includes(q)));
  const changed = ACTIONS.some((a) => !isDefault(a.id, o));

  const add = (a: KeyAction, combo: string) => {
    const keys = keysOf(a.id, o);
    if (!keys.includes(combo)) setKeys(a.id, [...keys, combo]);
    setAdding(null);
  };

  return (
    <div id="settings-keymap" className="flex flex-col gap-3">
      <div className="flex flex-row items-center gap-2">
        <input
          id="keymap-search"
          aria-label={keyMode ? "Press a shortcut to find its actions" : "Search actions"}
          placeholder={keyMode ? "press a shortcut…" : "Search actions"}
          readOnly={keyMode}
          value={keyMode ? (byKeys ? showCombo(byKeys) : "") : query}
          onChange={(e) => setQuery(e.target.value)}
          onKeyDown={(e) => {
            if (!keyMode) return;
            const c = recorded(e);
            if (c === "cancel") setByKeys(null);
            else if (c) setByKeys(c);
          }}
          className={`${pill} w-72 text-[12.5px] ${keyMode ? "font-mono" : ""}`}
        />
        <Button
          id="keymap-by-keys"
          variant="outline"
          aria-pressed={keyMode}
          title="find actions by pressing their shortcut"
          className={keyMode ? "border-copper/60 text-copper" : ""}
          onClick={() => {
            setKeyMode(!keyMode);
            setByKeys(null);
          }}
        >
          <Keyboard size={14} strokeWidth={1.75} /> By keys
        </Button>
        <span className="flex-1" />
        {changed && <Button id="keymap-reset-all" variant="ghost" onClick={() => resetKeys()}>Reset all</Button>}
      </div>

      {GROUPS.map((g) => {
        const rows = shown.filter((a) => a.group === g);
        if (!rows.length) return null;
        return (
          <div key={g} className="flex flex-col">
            <div className="pb-1 text-[11px] font-medium tracking-[0.6px] text-ink-muted/70">{g.toUpperCase()}</div>
            {rows.map((a) => {
              const keys = keysOf(a.id, o);
              const clash = [...new Set(keys.flatMap((k) => actionsFor(k, o)).filter((x) => x.id !== a.id))];
              return (
                <div key={a.id} id={`keymap-${a.id}`} className="group/km flex flex-col border-b border-line-soft py-1.5">
                  <div className="flex flex-row items-center gap-2">
                    <div className="flex w-64 shrink-0 flex-row items-center text-[13px] text-ink-soft">
                      <span>{a.label}</span>
                      {!isDefault(a.id, o) && <span className="pl-1.5 text-copper" title="changed">•</span>}
                    </div>
                    <div className="flex min-w-0 flex-1 flex-row flex-wrap items-center gap-1">
                      {keys.map((k) => (
                        <span key={k} className="flex flex-row items-center rounded border border-chipline bg-panel pl-1.5 font-mono text-[11.5px] text-ink">
                          {showCombo(k)}
                          <IconButton
                            id={`keymap-remove-${a.id}-${k}`}
                            tone="danger"
                            className="px-1 opacity-0 group-hover/km:opacity-100"
                            aria-label={`Remove ${showCombo(k)} from ${a.label}`}
                            onClick={() => setKeys(a.id, keys.filter((x) => x !== k))}
                          >
                            <X size={11} strokeWidth={2} />
                          </IconButton>
                        </span>
                      ))}
                      {adding === a.id
                        ? (
                          <input
                            id={`keymap-add-${a.id}`}
                            autoFocus
                            readOnly
                            aria-label={`New shortcut for ${a.label}`}
                            placeholder="press keys…"
                            onBlur={() => setAdding(null)}
                            onKeyDown={(e) => {
                              const c = recorded(e);
                              if (c === "cancel") setAdding(null);
                              else if (c) add(a, c);
                            }}
                            className={`${pill} w-32 font-mono text-[11.5px]`}
                          />
                        )
                        : (
                          <button
                            id={`keymap-add-button-${a.id}`}
                            type="button"
                            className="rounded px-1 text-[12px] text-ink-muted opacity-0 hover:text-copper group-hover/km:opacity-100 focus:opacity-100"
                            onClick={() => setAdding(a.id)}
                          >
                            + Add
                          </button>
                        )}
                    </div>
                    {!isDefault(a.id, o) && (
                      <button
                        type="button"
                        title={`back to ${a.keys.map((k) => showCombo(k)).join(", ") || "no shortcut"}`}
                        className="shrink-0 rounded px-1 text-[12px] text-ink-muted hover:text-ink-soft"
                        onClick={() => resetKeys(a.id)}
                      >
                        Reset
                      </button>
                    )}
                  </div>
                  {clash.length > 0 && (
                    <span className="pl-64 pt-0.5 text-[11.5px] text-wait">⚠ also {clash.map((x) => x.label).join(", ")}</span>
                  )}
                </div>
              );
            })}
          </div>
        );
      })}
      {shown.length === 0 && <span className="text-[12.5px] text-ink-muted">No action matches.</span>}
    </div>
  );
}
