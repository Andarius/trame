// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

import { ChevronDown } from "lucide-react";
import { type ReactNode, useLayoutEffect, useRef, useState } from "react";
import { Popover } from "../modals/modal-ui";
import type { HostRef } from "../reconciler";
import type { Rect } from "../reconciler/services";

export { Button, EmptyState, ErrorNote, Field, MenuRow, TextArea, TextInput } from "../plugins/web-api-controls";
export { SegToggle } from "../screens/controls";
export const Chevron = () => <ChevronDown size={11} />;
export { SECTION_LABEL, timeAgo } from "../plugins/web-api-controls";

// A button that opens `menu` under itself; the page keeps `open` so only one menu shows at a time.
export function Dropdown({ open, onToggle, onClose, width, maxHeight, className, title, id, menu, children }: {
  open: boolean;
  onToggle: () => void;
  onClose: () => void;
  width?: number;
  maxHeight?: number;
  className?: string;
  title?: string;
  id?: string;
  menu: ReactNode;
  children: ReactNode;
}) {
  const ref = useRef<HostRef>(null);
  const [anchor, setAnchor] = useState<Rect | null>(null);
  useLayoutEffect(() => setAnchor(open ? ref.current?.getBoundingClientRect() ?? null : null), [open]);
  return (
    <>
      <button id={id} ref={ref} type="button" title={title} aria-expanded={open} className={className} onClick={onToggle}>
        {children}
      </button>
      {open && anchor && <Popover anchor={anchor} onClose={onClose} width={width} maxHeight={maxHeight}>{menu}</Popover>}
    </>
  );
}

// Adapted from Trame app/web/src/agents/BotPage.tsx (licenses/trame-MIT.txt).
const HUE_TRACK = `linear-gradient(90deg, ${[0, 60, 120, 180, 240, 300, 359].map((h) => `hsl(${h} 70% 55%)`).join(", ")})`;
const THUMB =
  "[&::-webkit-slider-thumb]:h-3.5 [&::-webkit-slider-thumb]:w-3.5 [&::-webkit-slider-thumb]:appearance-none [&::-webkit-slider-thumb]:rounded-full [&::-webkit-slider-thumb]:border-2 [&::-webkit-slider-thumb]:border-canvas [&::-webkit-slider-thumb]:bg-ink [&::-moz-range-thumb]:h-3 [&::-moz-range-thumb]:w-3 [&::-moz-range-thumb]:rounded-full [&::-moz-range-thumb]:border-2 [&::-moz-range-thumb]:border-canvas [&::-moz-range-thumb]:bg-ink";

// the bot's color; the host sends a release outside the track to onMouseUp, as the web's onPointerUp
export function HueSlider({ value, onChange, onCommit }: { value: number; onChange: (hue: number) => void; onCommit?: () => void }) {
  return (
    <input
      type="range"
      min={0}
      max={359}
      value={value}
      aria-label="color"
      className={`h-2 w-full cursor-pointer appearance-none rounded-full ${THUMB}`}
      style={{ background: HUE_TRACK }}
      onChange={(e) => onChange(Number(e.target.value))}
      onMouseUp={onCommit}
      onKeyUp={onCommit}
    />
  );
}
