import { useState } from "react";
import { pill } from "../modals/modal-ui";
import { IconButton } from "../ui/ui";
import {
  ACTIONS,
  actionsFor,
  comboOf,
  isDefault,
  type KeyAction,
  keysOf,
  resetKeys,
  setKeys,
  showCombo,
  useKeymap,
} from "./keymap";

const GROUPS = ["App", "Tabs", "Terminals"] as const;

// a combo from a key press in a recorder, kept from the app's own shortcuts; Tab alone moves focus
const recorded = (e: React.KeyboardEvent): string | null | "cancel" => {
  if (e.key === "Tab" && !e.ctrlKey && !e.altKey && !e.metaKey) return null;
  e.preventDefault();
  e.stopPropagation();
  if (e.key === "Escape") return "cancel";
  return comboOf(e.nativeEvent);
};

// Settings › Keymap: every shortcut by action, as PyCharm lists them; find by name or by pressing keys
// `initialQuery`: a Settings search hit, filtering to its action
export function KeymapSettings({ initialQuery = "" }: { initialQuery?: string }) {
  const o = useKeymap();
  const [query, setQuery] = useState(initialQuery);
  const [byKeys, setByKeys] = useState<string | null>(null); // the combo searched for, in key mode
  const [keyMode, setKeyMode] = useState(false);
  const [adding, setAdding] = useState<string | null>(null);
  const q = query.trim().toLowerCase();
  const hits = keyMode
    ? byKeys ? new Set(actionsFor(byKeys, o).map((a) => a.id)) : null
    : null;
  const shown = ACTIONS.filter((a) => (hits ? hits.has(a.id) : !q || a.label.toLowerCase().includes(q)));
  const changed = ACTIONS.some((a) => !isDefault(a.id, o));

  const add = (a: KeyAction, combo: string) => {
    const keys = keysOf(a.id, o);
    if (!keys.includes(combo)) setKeys(a.id, [...keys, combo]);
    setAdding(null);
  };

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center gap-2">
        <input
          aria-label={keyMode ? "Press a shortcut to find its actions" : "Search actions"}
          placeholder={keyMode ? "press a shortcut…" : "Search actions"}
          readOnly={keyMode}
          data-keymap-recorder={keyMode || undefined}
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
        <button
          type="button"
          aria-pressed={keyMode}
          title="find actions by pressing their shortcut"
          onClick={() => {
            setKeyMode(!keyMode);
            setByKeys(null);
          }}
          className={`rounded-md border px-2 py-1 text-[12px] ${
            keyMode ? "border-copper/60 text-copper" : "border-chipline text-ink-muted hover:text-ink-soft"
          }`}
        >
          ⌨ By keys
        </button>
        <span className="flex-1" />
        {changed && (
          <button
            type="button"
            className="rounded-md px-1 py-0.5 text-[12px] text-ink-muted hover:text-ink-soft"
            onClick={() => resetKeys()}
          >
            Reset all
          </button>
        )}
      </div>

      {GROUPS.map((g) => {
        const rows = shown.filter((a) => a.group === g);
        if (!rows.length) return null;
        return (
          <section key={g} className="flex flex-col">
            <div className="pb-1 text-[11px] font-medium tracking-[0.6px] text-ink-muted/70">{g.toUpperCase()}</div>
            {rows.map((a) => {
              const keys = keysOf(a.id, o);
              // other actions on any of this one's keys
              const clash = [...new Set(keys.flatMap((k) => actionsFor(k, o)).filter((x) => x.id !== a.id))];
              return (
                <div key={a.id} className="group/km flex flex-col border-b border-line-soft py-1.5 last:border-0">
                  <div className="flex items-center gap-2">
                    <span className="w-64 shrink-0 text-[13px] text-ink-soft">
                      {a.label}
                      {!isDefault(a.id, o) && <span className="pl-1.5 text-copper" title="changed">•</span>}
                    </span>
                    <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
                      {keys.map((k) => (
                        <span key={k} className="flex items-center rounded border border-chipline bg-panel pl-1.5 font-mono text-[11.5px] text-ink">
                          {showCombo(k)}
                          <IconButton
                            tone="danger"
                            className="px-1 opacity-0 group-hover/km:opacity-100"
                            aria-label={`Remove ${showCombo(k)} from ${a.label}`}
                            onClick={() => setKeys(a.id, keys.filter((x) => x !== k))}
                          >
                            ✕
                          </IconButton>
                        </span>
                      ))}
                      {adding === a.id
                        ? (
                          <input
                            autoFocus
                            readOnly
                            data-keymap-recorder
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
                    <span className="pl-64 pt-0.5 text-[11.5px] text-wait">
                      ⚠ also {clash.map((x) => x.label).join(", ")}
                    </span>
                  )}
                </div>
              );
            })}
          </section>
        );
      })}
      {shown.length === 0 && <p className="text-[12.5px] text-ink-muted">No action matches.</p>}
    </div>
  );
}
