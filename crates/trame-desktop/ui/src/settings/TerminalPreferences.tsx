// Adapted from Trame app/web/src/term/KeyBindingsSettings.tsx (licenses/trame-MIT.txt).
import { usePreference } from "../screens/controls";
import { IconButton, pill, seg } from "../modals/modal-ui";
import { Card, Row, Stepper, Toggle, track, type useSave, type useSaved } from "./settings-ui";
import type { Settings as Config } from "../api";
import { BOOL_CODEC, FONT_STEP_CODEC, FONT_STEPS, HINTING_CODEC, HINTINGS, useClickLinks, useLocalStorage, type Hinting } from "../term/preferences";
import { termFontSize } from "../term/font-size";
import { termTheme } from "../term/term-api";
import { useSelectionBubble } from "../term/selection-bubble";
import { useEffect, useState } from "react";

const SIZES = [
  ["small", "Small", "320×240"], ["medium", "Medium", "640×480"],
  ["large", "Large", "960×720"], ["xl", "XL", "1440×1080"],
] as const;
type PreviewSize = (typeof SIZES)[number][0];
type Binding = { keys: string; send: string };
const MODIFIERS = new Set(["Control", "Shift", "Alt", "Meta", "AltGraph", "CapsLock"]);
export const DEFAULT_BINDINGS: Binding[] = [
  { keys: "Ctrl+Shift+U", send: "^U" },
  { keys: "Ctrl+Enter", send: "^X^S" },
];
const HINTING_LABELS: Record<Hinting, [string, string]> = {
  desktop: ["Desktop", "Follows your desktop's font hinting setting."],
  slight: ["Slight", "Snaps letters to the pixel grid vertically only."],
  full: ["Full", "Snaps letters to the pixel grid both ways; crisper, less true to the font."],
  none: ["None", "No snapping: letter shapes stay as designed, softer on screen."],
};
const decodeSize = (value: string) => SIZES.find(([name]) => name === value)?.[0] ?? "large";
const decodeBindings = (value: string) => {
  const parsed = JSON.parse(value);
  return Array.isArray(parsed)
    ? parsed.filter((binding): binding is Binding => typeof binding?.keys === "string" && typeof binding?.send === "string")
    : DEFAULT_BINDINGS;
};
const encodeBindings = (bindings: Binding[]) => JSON.stringify(bindings.filter(({ keys }) => keys));
export const BINDINGS_CODEC = { parse: decodeBindings, stringify: encodeBindings };

function combo(event: Pick<KeyboardEvent, "key" | "ctrlKey" | "altKey" | "shiftKey" | "metaKey">) {
  if (MODIFIERS.has(event.key)) return null;
  const key = event.key === " " ? "Space" : event.key.length === 1 ? event.key.toUpperCase() : event.key;
  return [event.ctrlKey && "Ctrl", event.altKey && "Alt", event.shiftKey && "Shift", event.metaKey && "Meta", key].filter(Boolean).join("+");
}

// mirrors settings::terminal_limit
const TERM_LIMIT = { min: 8, max: 256 };
// minutes an idle agent stays awake; 0: never suspended (settings::auto_suspend_minutes)
const AUTO_SUSPEND: [number, string][] = [[0, "Off"], [30, "30 min"], [60, "1 h"], [240, "4 h"], [1440, "1 day"]];
type Saver = ReturnType<typeof useSave>;
type Local = ReturnType<typeof useSaved>;

// Settings › Terminals: shells, what they show, and the keys they get
export function TerminalCards({ data, saver, local, onSection }: { data: Config | null; saver: Saver; local: Local; onSection: (s: string) => void }) {
  const [size, setSize] = usePreference<PreviewSize>("trame:termPreviewSize", "large", decodeSize);
  const [bubble, setBubble] = useSelectionBubble();
  const [bindings, setBindings] = useLocalStorage("trame:termKeyBindings", DEFAULT_BINDINGS, BINDINGS_CODEC);
  const [hinting, setHinting] = useLocalStorage<Hinting>("trame:termGlyphHinting", "desktop", HINTING_CODEC);
  const [contrast, setContrast] = useLocalStorage("trame:termGlyphContrast", false, BOOL_CODEC);
  const [clickLinks, setClickLinks] = useClickLinks();
  const [step, setStep] = useLocalStorage("trame:termFontStep", 0, FONT_STEP_CODEC);
  const [limit, setLimit] = useState<number | null>(null);
  const [autoSuspend, setAutoSuspend] = useState<number | null>(null);
  const [relayWake, setRelayWake] = useState<boolean | null>(null);
  const [baseSize, setBaseSize] = useState(13);
  useEffect(() => {
    if (!data) return;
    setLimit(data.terminalLimit);
    setAutoSuspend(data.autoSuspendMinutes ?? 0);
    setRelayWake(data.relayWake ?? true);
  }, [data]);
  useEffect(() => { void termTheme().then((theme) => setBaseSize(theme?.fontSize ?? 13)); }, []);
  const fontSize = termFontSize(baseSize + step);
  const nudge = (by: number) => setStep((previous) => Math.min(FONT_STEPS.max, Math.max(FONT_STEPS.min, previous + by)));
  const saved = (id: string) => local.mark(id, { state: "saved" });
  function edit(index: number, patch: Partial<Binding>) {
    setBindings((previous) => previous.map((binding, i) => i === index ? { ...binding, ...patch } : binding));
  }
  return (
    <>
      <Card title="SHELLS">
        <Row id="termLimit" label="Awake shells at most" help="Suspended tabs don't count. One more awake shell is refused; each keeps up to 1 MB of scrollback. 8–256." scope="machine" status={saver.status("termLimit")}>
          {limit !== null && (
            <Stepper id="settings-terminal-limit" value={limit} min={TERM_LIMIT.min} max={TERM_LIMIT.max} label="open shells at most"
              onCommit={(n) => { setLimit(n); void saver.save("termLimit", { terminalLimit: n }); }} />
          )}
        </Row>
        <Row id="autoSuspend" label="Suspend idle agents" help="After this long with no output or typing, to free memory. Skips agents that are working, wait on you, or left a shell or monitor running; the conversation resumes on a key press." scope="machine" status={saver.status("autoSuspend")}>
          {autoSuspend !== null && (
            <div className={track}>
              {AUTO_SUSPEND.map(([value, name]) => (
                <button key={value} id={`settings-terminal-auto-suspend-${value}`} type="button"
                  aria-pressed={autoSuspend === value} className={seg(autoSuspend === value)}
                  onClick={() => { setAutoSuspend(value); void saver.save("autoSuspend", { autoSuspendMinutes: value }); }}>{name}</button>
              ))}
            </div>
          )}
        </Row>
        <Row id="relayWake" label="Wake agents for messages" help="An idle agent gets a line in its prompt when another agent messages it through agent-relay, 12 times an hour at most. Off, it reads the message at its next prompt." scope="machine" status={saver.status("relayWake")}>
          {relayWake !== null && (
            <Toggle id="settings-terminal-relay-wake" on={relayWake} onChange={(v) => { setRelayWake(v); void saver.save("relayWake", { relayWake: v }); }} />
          )}
        </Row>
        <Row id="preview" label="Image preview" help="Hover an image path in a shell; click for full size." scope="browser" status={local.status("preview")}>
          <div className={track}>
            {SIZES.map(([value, name, dimensions]) => (
              <button key={value} id={`settings-terminal-preview-${value}`} type="button" title={`up to ${dimensions}`}
                aria-pressed={size === value} className={seg(size === value)} onClick={() => { setSize(value); saved("preview"); }}>{name}</button>
            ))}
          </div>
        </Row>
        <Row id="clickLinks" label="Open links with one click" help="Also while a program takes the mouse, like Claude Code fullscreen, which otherwise wants Ctrl+click." scope="browser" status={local.status("clickLinks")}>
          <Toggle id="settings-terminal-click-links" on={clickLinks} onChange={(v) => { setClickLinks(v); saved("clickLinks"); }} />
        </Row>
        <Row id="bubble" label="Copy / Reply bubble" help="Shows over text you select in a shell." scope="browser" status={local.status("bubble")}>
          <Toggle id="settings-terminal-bubble" on={bubble} onChange={(v) => { setBubble(v); saved("bubble"); }} />
        </Row>
      </Card>
      <Card title="TEXT">
        <Row id="hinting" label="Hinting" help={HINTING_LABELS[hinting][1]} scope="browser" status={local.status("hinting")}>
          <div className={track}>
            {HINTINGS.map((value) => (
              <button key={value} id={`settings-terminal-hinting-${value}`} type="button" title={HINTING_LABELS[value][1]}
                aria-pressed={hinting === value} className={seg(hinting === value)} onClick={() => { setHinting(value); saved("hinting"); }}>{HINTING_LABELS[value][0]}</button>
            ))}
          </div>
        </Row>
        <Row id="contrast" label="Contrast boost" help="On makes text bolder and darker, like the rest of the app; Off matches the web terminal." scope="browser" status={local.status("contrast")}>
          <Toggle on={contrast} onChange={(v) => { setContrast(v); saved("contrast"); }} />
        </Row>
        <Row id="fontSize" label="Font size" help="For every window. Ctrl + = - 0 in a terminal sizes the text of its window only." scope="browser" status={local.status("fontSize")}>
          <button id="settings-terminal-font-reset" type="button" className="rounded px-1 py-0.5 text-xs text-ink-muted hover:bg-hover disabled:opacity-40"
            disabled={step === 0} onClick={() => { setStep(0); saved("fontSize"); }}>Reset</button>
          <IconButton id="settings-terminal-font-smaller" title="Smaller" disabled={step <= FONT_STEPS.min} onClick={() => { nudge(-1); saved("fontSize"); }}>−</IconButton>
          <span id="settings-terminal-font-size" className="w-12 text-center text-xs text-ink">{fontSize} px</span>
          <IconButton id="settings-terminal-font-larger" title="Larger" disabled={step >= FONT_STEPS.max} onClick={() => { nudge(1); saved("fontSize"); }}>+</IconButton>
        </Row>
      </Card>
      <Card>
        <Row id="shellKeys" label="Keys sent to the shell" help="Typed as other input, like Konsole: ^U is Ctrl+U, \e is Escape." scope="browser" wide>
          <div className="flex flex-col gap-1.5">
            {bindings.map((binding, index) => (
              <div key={index} className="flex flex-row items-center gap-1.5">
                <input id={`settings-terminal-key-${index}`} readOnly aria-label="Key combination" className={`${pill} w-44 font-mono`}
                  value={binding.keys} placeholder="Press a key…" onKeyDown={(event) => {
                    if (event.key === "Tab" && !event.ctrlKey && !event.altKey && !event.metaKey) return;
                    event.preventDefault();
                    event.stopPropagation();
                    const keys = combo(event);
                    if (keys) edit(index, { keys });
                  }} />
                <span className="text-xs text-ink-muted">→</span>
                <input id={`settings-terminal-send-${index}`} aria-label="Shell input" className={`${pill} w-44 font-mono`}
                  value={binding.send} placeholder={String.raw`^U, \e[H, text\r`} onChange={(event) => edit(index, { send: event.target.value })} />
                <IconButton tone="danger" title="Remove key binding" onClick={() => setBindings((previous) => previous.filter((_, i) => i !== index))}>×</IconButton>
              </div>
            ))}
            <div className="flex flex-row items-center gap-2">
              <button id="settings-terminal-key-add" type="button" className="rounded px-1 py-0.5 text-xs text-ink-muted hover:bg-hover"
                onClick={() => setBindings((previous) => [...previous, { keys: "", send: "" }])}>+ Add a key</button>
              <button type="button" className="rounded px-1 py-0.5 text-xs text-ink-muted hover:bg-hover" onClick={() => setBindings(DEFAULT_BINDINGS)}>Reset</button>
            </div>
          </div>
        </Row>
      </Card>
      <Card>
        <div className="flex flex-row items-center justify-between px-4 py-2.5 text-[13px] text-ink-soft">
          Terminal shortcuts: tabs, splits, font size
          <button id="settings-open-keymap" type="button" className="text-[12.5px] text-copper hover:underline" onClick={() => onSection("keymap")}>
            Open in Keymap →
          </button>
        </div>
      </Card>
    </>
  );
}
