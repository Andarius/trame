import type { ITheme } from "@xterm/xterm";
import { pressed } from "../app/keymap";
import { type Resolved, resolvedTheme } from "../ui/theme";

const css = (name: string) => getComputedStyle(document.documentElement).getPropertyValue(name).trim();
export const FONT_STACK = '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, monospace';
// the JetBrains terminal's 16 ANSI colors (BLOCK_TERMINAL_* of its Dark and Light schemes)
const ANSI: Record<Resolved, ITheme> = {
  dark: {
    black: "#000000",
    red: "#f27481",
    green: "#6bcc62",
    yellow: "#e0ce70",
    blue: "#5594fa",
    magenta: "#c092fa",
    cyan: "#47ccbd",
    white: "#ced0d6",
    brightBlack: "#4e5157",
    brightRed: "#ff6b7a",
    brightGreen: "#67ff59",
    brightYellow: "#ffec1a",
    brightBlue: "#3399ff",
    brightMagenta: "#d970ff",
    brightCyan: "#40ffe9",
    brightWhite: "#ffffff",
  },
  light: {
    black: "#000000",
    red: "#c93645",
    green: "#357d1f",
    yellow: "#b2a400",
    blue: "#225cd6",
    magenta: "#6e32e5",
    cyan: "#007a80",
    white: "#bec0c5",
    brightBlack: "#6c707e",
    brightRed: "#ff5462",
    brightGreen: "#3dcc3d",
    brightYellow: "#d4bb00",
    brightBlue: "#009dff",
    brightMagenta: "#d659ff",
    brightCyan: "#31c4b3",
    brightWhite: "#d2d4d9",
  },
};
// Trame's own colors, used unless Ghostty or Konsole provides some
export const theme = (): ITheme => ({
  ...ANSI[resolvedTheme()],
  background: css("--color-block"),
  foreground: css("--color-ink"),
  cursor: css("--color-copper"),
  cursorAccent: css("--color-block"),
  selectionBackground: `${css("--color-copper")}55`,
});
// xterm's own scrollbar slider, readable on either theme (a Ghostty theme sets none)
export const scrollbar = (): ITheme => ({
  scrollbarSliderBackground: `${css("--color-ink-faint")}66`,
  scrollbarSliderHoverBackground: `${css("--color-ink-faint")}99`,
  scrollbarSliderActiveBackground: `${css("--color-ink-faint")}cc`,
});
// web-links' own URL pattern, plus file:// like a desktop terminal and Trame's own trame:// links
export const URL_RE = /(https?|HTTPS?|file|trame):[/]{2}[^\s"'!*(){}|\\^<>`]*[^\s"':,.!?{}|\\^~[\]`()<>]/;

// Ctrl/⌘ + = - 0 in a focused shell: every shell's font, a pixel a step, kept per machine
const ZOOM_KEY = "trame:termFontStep";
const ZOOM_EVENT = "trame:term-zoom";
const fontStep = () => {
  try {
    return Number(localStorage.getItem(ZOOM_KEY)) || 0;
  } catch {
    return 0;
  }
};
export const termFontSize = (base: number) => Math.min(32, Math.max(8, base + fontStep()));
// for attachCustomKeyEventHandler: true when `e` was a zoom key, so xterm leaves it alone
export function termZoomKey(e: KeyboardEvent): boolean {
  const step = pressed("term.fontUp", e) ? 1 : pressed("term.fontDown", e) ? -1 : pressed("term.fontReset", e) ? 0 : null;
  if (step === null) return false;
  e.preventDefault();
  if (e.type !== "keydown") return true;
  const next = step === 0 ? 0 : Math.min(19, Math.max(-5, fontStep() + step));
  try {
    localStorage.setItem(ZOOM_KEY, String(next));
  } catch {
    // this run only
  }
  dispatchEvent(new Event(ZOOM_EVENT));
  return true;
}
export function onTermZoom(f: () => void) {
  addEventListener(ZOOM_EVENT, f);
  return () => removeEventListener(ZOOM_EVENT, f);
}
