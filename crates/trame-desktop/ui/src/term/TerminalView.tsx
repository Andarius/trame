// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/term/TerminalView.tsx (licenses/trame-MIT.txt).

import { useEffect, useMemo, useRef, useState } from "react";
import { pressed } from "../app/keymap";
import { createPortal, type HostRef, useView } from "../reconciler";
import { command } from "../reconciler/services";
import { BINDINGS_CODEC, DEFAULT_BINDINGS } from "../settings/TerminalPreferences";
import { openPath } from "../api";
import { ActionMenu, type ActionItem, MOD } from "../ui/ActionMenu";
import { CopyIcon, FolderIcon, PasteIcon, PopOutIcon, SplitDownIcon, SplitRightIcon } from "../ui/icons";
import { Popover } from "./controls";
import { closeTerminal, liveCwd, popOut, setTermTitle, splitTerminal, termImage, type TermTheme, termTheme, windowGone } from "./term-api";
import { useSelectionBubble } from "./selection-bubble";
import { SleepIsland } from "./SleepIsland";
import { Floating, LinkPreview, type LinkHover, previewable } from "./LinkPreview";
import { BOOL_CODEC, FONT_STEP_CODEC, HINTING_CODEC, useClickLinks, useLocalStorage, WINDOW_ZOOMS_CODEC } from "./preferences";
import { termFontSize, zoomBy } from "./font-size";

// How big the image hover preview gets (Settings › Terminal image preview), kept inside the window
const PREVIEW_SIZES: Record<string, { w: number; h: number }> = {
  small: { w: 320, h: 240 },
  medium: { w: 640, h: 480 },
  large: { w: 960, h: 720 },
  xl: { w: 1440, h: 1080 },
};
function previewBox(view: { width: number; height: number }) {
  let saved: string | null = null;
  try {
    saved = globalThis.localStorage?.getItem("trame:termPreviewSize") ?? null;
  } catch { /* no storage: the default */ }
  const { w, h } = PREVIEW_SIZES[saved ?? ""] ?? PREVIEW_SIZES.large;
  return { w: Math.min(w, Math.round(view.width * 0.9)), h: Math.min(h, Math.round(view.height * 0.85)) };
}

// an image path under the mouse (a thumbnail by it) or clicked (full size)
type Preview = { path: string; x: number; y: number; full: boolean };

function ImagePreview({ p, onClose }: { p: Preview; onClose: () => void }) {
  const [src, setSrc] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [windowSize, setWindowSize] = useState<{ width: number; height: number } | null>(null);
  useEffect(() => {
    let live = true;
    setSrc(null);
    setError(null);
    termImage(p.path).then((u) => live && setSrc(u), (e: Error) => live && setError(e.message));
    return () => void (live = false);
  }, [p.path]);
  useEffect(() => {
    if (!p.full) return;
    const h = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", h);
    return () => window.removeEventListener("keydown", h);
  }, [p.full, onClose]);
  const body = (box: { w: number; h: number } | null) =>
    error
      ? <span className="px-3 py-2 text-[11.5px] text-ink-muted">{error}</span>
      : src
      ? <img src={src} alt={p.path} className="object-contain" style={box ? { maxWidth: box.w, maxHeight: box.h } : undefined} />
      : <span className="px-3 py-2 text-[11.5px] text-ink-muted">loading…</span>;
  if (p.full) {
    return createPortal(
      <div role="dialog" aria-label={p.path} className="absolute inset-0 z-50 flex flex-col items-center justify-center gap-2 bg-black/75"
        onClick={onClose}
        onLayout={(b) => setWindowSize((v) => (v?.width === b.width && v.height === b.height ? v : { width: b.width, height: b.height }))}>
        {windowSize && body({ w: Math.round(windowSize.width * 0.92), h: Math.round(windowSize.height * 0.88) })}
        <span className="font-mono text-[11px] text-white/70">{p.path}</span>
      </div>,
    );
  }
  // beside the pointer, flipped to stay on screen
  return (
    <Floating>
      {(view) => {
        const box = previewBox(view);
        const left = p.x + box.w + 20 > view.width ? p.x - box.w - 16 : p.x + 16;
        const top = p.y + box.h + 20 > view.height ? p.y - box.h - 16 : p.y + 16;
        return (
          <div className="pointer-events-none absolute z-50 overflow-hidden rounded-md border border-chipline bg-panel-modal shadow-lg shadow-black/40"
            style={{ left: Math.max(4, left), top: Math.max(4, top) }}>
            {body(box)}
          </div>
        );
      }}
    </Floating>
  );
}

// a shell's font, colours and glyph settings, and Ctrl/⌘ + = - 0 to size its window's text (`enabled`: read Ghostty's or Konsole's theme)
export function useTermLook(enabled = true) {
  const [theme, setTheme] = useState<TermTheme | null>(null);
  useEffect(() => { if (enabled) void termTheme().then(setTheme); }, [enabled]);
  const palette = useMemo((): Record<string, string> | undefined =>
    theme ? { ...theme.theme, ...(theme.fontFamily ? { fontFamily: theme.fontFamily } : {}) } : undefined, [theme]);
  const win = useView() ?? "main";
  const [fontStep] = useLocalStorage("trame:termFontStep", 0, FONT_STEP_CODEC);
  const [zooms, setZooms] = useLocalStorage<Record<string, number>>("trame:termWindowZooms", {}, WINDOW_ZOOMS_CODEC);
  const [glyphHinting] = useLocalStorage("trame:termGlyphHinting", "desktop", HINTING_CODEC);
  const [glyphContrast] = useLocalStorage("trame:termGlyphContrast", false, BOOL_CODEC);
  const size = (theme?.fontSize ?? 13) + fontStep;
  const fontSize = termFontSize(size + (zooms[win] ?? 0));
  // a font key pressed: sizes the font and says so
  const zoom = (e: KeyboardEvent | React.KeyboardEvent) => {
    const font = pressed("term.fontUp", e) ? 1 : pressed("term.fontDown", e) ? -1 : pressed("term.fontReset", e) ? 0 : null;
    if (font === null) return false;
    setZooms((all) => Object.fromEntries(Object.entries({ ...all, [win]: zoomBy(size, all[win] ?? 0, font) })
      .filter(([name, zoom]) => zoom && !windowGone(name))));
    return true;
  };
  return { look: { fontSize, theme: palette, glyphHinting, glyphContrast }, zoom };
}

export type TermConnection = "connected" | "reconnecting" | "superseded" | "gone" | "stopping";

export function TerminalView({ id, visible, focused, fontSize, theme, glyphHinting, glyphContrast, onFocus, onKeyDown, onLink }: {
  id: string;
  visible: boolean;
  focused: boolean;
  fontSize: number;
  theme?: Record<string, string>;
  glyphHinting: string;
  glyphContrast: boolean;
  onFocus: () => void;
  onKeyDown: React.KeyboardEventHandler;
  onLink: (url: string) => void;
}) {
  const terminal = useRef<HostRef>(null);
  const [bindings] = useLocalStorage("trame:termKeyBindings", DEFAULT_BINDINGS, BINDINGS_CODEC);
  const [clickLinks] = useClickLinks();
  const [connection, setConnection] = useState<TermConnection>("connected");
  const [skipped, setSkipped] = useState(0);
  // its agent suspended: the screen stays as it left it (`since`: epoch s, null when restored at launch)
  const [sleep, setSleep] = useState<{ since: number | null } | null>(null);
  // a selection's Copy / Reply bubble, where the mouse let go (px in the pane); `paste`: Reply is safe
  const [bubble, setBubble] = useState<{ x: number; y: number; paste: boolean } | null>(null);
  const [bubbleWidth, setBubbleWidth] = useState(0);
  const [bubbleOn] = useSelectionBubble();
  const [selected, setSelected] = useState(false);
  // the right-click menu, where it was clicked
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const win = useView();
  const [preview, setPreview] = useState<Preview | null>(null);
  const [pr, setPr] = useState<LinkHover | null>(null); // a PR or Trame link hovered
  useEffect(() => {
    if (visible) return;
    setPr(null);
    setPreview(null);
  }, [visible]);
  const act = (reply: boolean) => {
    const node = terminal.current?.id;
    if (node !== undefined) command(node, "terminalSelection", { reply });
    setBubble(null);
  };
  // a passive effect: focus needs no layout, so it lands in the frame that shows the shell
  useEffect(() => {
    if (visible && focused) terminal.current?.focus();
  }, [id, visible, focused]);

  const reconnect = () => {
    const node = terminal.current?.id;
    if (node === undefined) return;
    setConnection("reconnecting");
    command(node, "terminalReconnect");
  };

  const paste = () => {
    const node = terminal.current?.id;
    if (node !== undefined) command(node, "terminalPaste");
  };
  // as Konsole's, with fewer entries; a program that takes the mouse keeps its right clicks (Shift opens this)
  const items: ActionItem[] = [
    { id: "copy", label: "Copy", icon: <CopyIcon size={14} />, combo: { key: "c", shift: true, mod: true, label: `${MOD}Shift+C` },
      run: selected ? () => act(false) : undefined, group: 0 },
    { id: "paste", label: "Paste", icon: <PasteIcon size={14} />, combo: { key: "v", shift: true, mod: true, label: `${MOD}Shift+V` },
      run: paste, group: 0 },
    { id: "split-right", label: "Split right", icon: <SplitRightIcon size={14} />, run: () => void splitTerminal("row", win), group: 1 },
    { id: "split-down", label: "Split down", icon: <SplitDownIcon size={14} />, run: () => void splitTerminal("col", win), group: 1 },
    { id: "pop-out", label: "Open in its own window", icon: <PopOutIcon size={12} />, run: () => popOut(id), group: 1 },
    { id: "folder", label: "Open folder", icon: <FolderIcon size={14} />,
      run: () => void liveCwd(id).then((cwd) => { if (cwd) void openPath(cwd); }), group: 2 },
  ];

  return (
    <div className="relative flex min-h-0 flex-1 flex-col" onContextMenu={(e) => {
      e.preventDefault();
      setBubble(null);
      setMenu({ x: e.clientX, y: e.clientY });
    }}>
      <terminal id={`term-shell-${id}`} ref={terminal} terminalId={id} visible={visible}
        className="min-h-0 flex-1" tabIndex={visible ? 0 : -1} fontSize={fontSize} theme={theme}
        glyphHinting={glyphHinting} glyphContrast={glyphContrast} keyBindings={BINDINGS_CODEC.stringify(bindings)}
        clickLinks={clickLinks}
        onFocus={onFocus}
        // the shell keeps the keyboard: Escape closes a full-size image before it reaches the shell
        onKeyDown={(e) => {
          if (preview?.full && e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            return setPreview(null);
          }
          onKeyDown(e);
        }}
        onTitle={({ title }) => setTermTitle(id, title)}
        onReplayGap={({ bytes }) => setSkipped((previous) => previous + bytes)}
        onLink={({ url }) => onLink(url)}
        onLinkHover={({ url, image, x = 0, y = 0 }) => {
          // a link's card while the mouse is on it; a full-size image stays until closed
          setPreview((p) => (p?.full ? p : url && image ? { path: url, x, y, full: false } : null));
          setPr(url && !image && previewable(url) ? { url, x, y } : null);
        }}
        onImage={({ path }) => {
          setPr(null);
          setPreview({ path, x: 0, y: 0, full: true });
        }}
        onExit={() => void closeTerminal(id)}
        onSelection={({ x, y, paste }) => {
          setSelected(x !== undefined);
          if (bubbleOn) setBubble(x === undefined ? null : { x, y: y ?? 0, paste: !!paste });
        }}
        onSleep={({ asleep, since }) => setSleep(asleep ? { since: since ?? null } : null)}
        onConnection={({ state }) => setConnection(state)} />
      {sleep && connection === "connected" && <SleepIsland id={id} since={sleep.since} />}
      {bubble && bubbleOn && (
        <div
          className={`absolute z-20 flex flex-row items-center overflow-hidden rounded-md border border-chipline bg-panel-modal text-[11.5px] text-ink-soft shadow-lg ${bubbleWidth ? "" : "opacity-0"}`}
          // centred on where the mouse let go, as -translate-x-1/2
          style={{ left: Math.max(60, bubble.x) - bubbleWidth / 2, top: Math.max(4, bubble.y - 34) }}
          onLayout={(box) => setBubbleWidth(box.width)}
          onMouseDown={(e) => e.preventDefault()}
        >
          <button id={`term-copy-${id}`} type="button" className="px-2.5 py-1 hover:bg-active-row hover:text-ink" onClick={() => act(false)}>
            Copy
          </button>
          <span className="h-4 w-px bg-line" />
          <button
            id={`term-reply-${id}`}
            type="button"
            className="px-2.5 py-1 hover:bg-active-row hover:text-ink disabled:opacity-40 disabled:hover:bg-transparent"
            disabled={!bubble.paste}
            title={bubble.paste
              ? "paste the selection as a > quote at the prompt, to answer under it"
              : "this program doesn't take pasted text safely"}
            onClick={() => act(true)}
          >
            Reply
          </button>
        </div>
      )}
      {menu && (
        <Popover point={menu} onClose={() => setMenu(null)} className="w-60 p-1">
          <ActionMenu items={items} done={() => setMenu(null)} />
        </Popover>
      )}
      {preview && <ImagePreview p={preview} onClose={() => setPreview(null)} />}
      {pr && <LinkPreview {...pr} />}
      {connection === "reconnecting" && (
        <span className="pointer-events-none absolute right-2 top-1 rounded bg-block px-2 py-1 text-[11px] text-ink-muted">Reconnecting…</span>
      )}
      {skipped > 0 && connection === "connected" && (
        <button aria-label="Dismiss output gap" title="Dismiss" onClick={() => setSkipped(0)}
          className="absolute right-2 top-1 rounded border border-line bg-panel px-2 py-1 text-xs text-ink">
          Replay buffer filled · {skipped.toLocaleString()} bytes skipped ×
        </button>
      )}
      {(connection === "superseded" || connection === "gone" || connection === "stopping") && (
        <div className="absolute inset-0 flex items-center justify-center bg-block/80 text-xs text-ink-soft">
          {connection === "superseded" ? (
            <button id={`term-reconnect-${id}`} type="button" onClick={reconnect} className="rounded-md border border-line px-3 py-1.5 hover:text-ink">
              Opened elsewhere · take it back
            </button>
          ) : connection === "gone" ? (
            <button type="button" onClick={() => void closeTerminal(id)} className="rounded-md border border-line px-3 py-1.5 hover:text-ink">
              Shell ended · close pane
            </button>
          ) : <span>Trame is stopping.</span>}
        </div>
      )}
    </div>
  );
}
