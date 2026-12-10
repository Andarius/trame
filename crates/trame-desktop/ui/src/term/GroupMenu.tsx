// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/ui/GroupMenu.tsx (licenses/trame-MIT.txt).

import { type ReactNode, useRef, useState } from "react";
import type { HostRef } from "../reconciler";
import { SlidersIcon } from "../ui/icons";
import { IconButton, MenuRow, Popover, SECTION_LABEL } from "./controls";

// another choice of a view menu, below GROUP BY (e.g. row spacing)
export type MenuChoice = { key: string; label: string; value: string; options: Record<string, string>; onChange: (v: string) => void };

// A sidebar list's sliders button: pick how its rows are grouped. `hints` show, under each option, a sample of what
// it looks like; `more` adds other choices below the groupings; `preview` draws the list beside the options, for the
// option hovered (else the picked one).
export function GroupMenu<T extends string>(
  { id, value, options, hints, more = [], preview, onChange, className = "" }: {
    id?: string;
    value: T;
    options: Record<T, string>;
    hints?: Partial<Record<T, string>>;
    more?: MenuChoice[];
    preview?: (group: T, more: Record<string, string>) => ReactNode;
    onChange: (v: T) => void;
    className?: string;
  },
) {
  const anchor = useRef<HostRef>(null);
  const [point, setPoint] = useState<{ x: number; y: number } | null>(null);
  const [hover, setHover] = useState<{ key: string; value: string } | null>(null);
  // each preview variant's height: the pane keeps the size of the largest as you hover
  const [heights, setHeights] = useState<Record<string, number>>({});
  const close = () => setPoint(null);
  const group = hover?.key === "" ? hover.value as T : value;
  const picked = Object.fromEntries(more.map((m) => [m.key, hover?.key === m.key ? hover.value : m.value]));
  // every combination of grouping and other choices, for a preview pane sized to the largest
  const variants: [T, Record<string, string>][] = preview
    ? more.reduce<[T, Record<string, string>][]>(
      (acc, m) => acc.flatMap(([g, c]) => Object.keys(m.options).map((v) => [g, { ...c, [m.key]: v }] as [T, Record<string, string>])),
      (Object.keys(options) as T[]).map((g) => [g, {}]),
    )
    : [];
  const tallest = Math.max(0, ...Object.values(heights));
  const opts = (
    <div className="flex flex-col" onMouseLeave={() => setHover(null)}>
      <MenuSection label="GROUP BY" first>
        {(Object.keys(options) as T[]).map((g) => (
          <MenuOption
            key={g}
            id={id && `${id}-option-${g}`}
            active={g === value}
            label={options[g]}
            hint={preview ? undefined : hints?.[g]}
            onHover={() => setHover({ key: "", value: g })}
            onClick={() => {
              onChange(g);
              // a menu with other choices or a preview stays open to keep tuning
              if (!preview && !more.length) close();
            }}
          />
        ))}
      </MenuSection>
      {more.map((m) => (
        <MenuSection key={m.key} label={m.label}>
          {Object.entries(m.options).map(([v, l]) => (
            <MenuOption
              key={v}
              id={id && `${id}-option-${v}`}
              active={v === m.value}
              label={l}
              onHover={() => setHover({ key: m.key, value: v })}
              onClick={() => m.onChange(v)}
            />
          ))}
        </MenuSection>
      ))}
    </div>
  );
  return (
    <span ref={anchor} className={`relative flex flex-row ${className}`}>
      <IconButton
        id={id}
        tone="close"
        className="px-1"
        title={point ? undefined : `group by: ${options[value].toLowerCase()}`}
        aria-label="Grouping"
        aria-expanded={!!point}
        onClick={() => {
          if (point) return close();
          const rect = anchor.current?.getBoundingClientRect();
          if (rect) setPoint({ x: rect.left, y: rect.bottom + 4 });
        }}
      >
        <SlidersIcon />
      </IconButton>
      {point && (
        <Popover point={point} onClose={close} className={`max-h-none min-w-[210px] p-1.5 ${preview ? "" : "min-w-44"}`}>
          {preview
            ? (
              <div className="flex flex-row">
                <div className="shrink-0 border-r border-line pr-1.5">{opts}</div>
                <div aria-label="preview" className="relative ml-1.5 w-[200px] shrink-0 overflow-hidden rounded-md bg-canvas"
                  style={{ minHeight: tallest || undefined }}>
                  {/* every variant laid out at once, so the pane keeps the size of the largest as you hover */}
                  {variants.map(([g, m]) => {
                    const key = `${g}|${Object.values(m).join("|")}`;
                    const shown = g === group && sameChoices(m, picked);
                    return (
                      <div key={key} aria-hidden={!shown}
                        className={`absolute left-0 right-0 top-0 p-2.5 ${shown ? "" : "pointer-events-none opacity-0"}`}
                        onLayout={(box) => setHeights((h) => (h[key] === box.height ? h : { ...h, [key]: box.height }))}>
                        {preview(g, m)}
                      </div>
                    );
                  })}
                </div>
              </div>
            )
            : opts}
        </Popover>
      )}
    </span>
  );
}

function sameChoices(a: Record<string, string>, b: Record<string, string>) {
  return Object.keys(a).every((k) => a[k] === b[k]);
}

// a titled group of options; any after the first gets a divider
function MenuSection({ label, first, children }: { label: string; first?: boolean; children: ReactNode }) {
  return (
    <div role="group" aria-label={label} className={`flex flex-col ${first ? "" : "mt-1 border-t border-line pt-1"}`}>
      <div className={`px-2 pb-0.5 pt-1 ${SECTION_LABEL}`}>{label}</div>
      {children}
    </div>
  );
}

// one choice of a menu section: a radio dot, its label, and an optional mono sample of what it looks like under it
function MenuOption({ id, active, label, hint, onHover, onClick }: {
  id?: string; active: boolean; label: string; hint?: string; onHover?: () => void; onClick: () => void;
}) {
  return (
    <MenuRow id={id} active={active} role="menuitemradio" aria-checked={active} onClick={onClick} onMouseEnter={onHover} className="items-start">
      <span
        aria-hidden="true"
        className={`mt-[3px] flex h-3 w-3 shrink-0 items-center justify-center rounded-full border ${active ? "border-copper" : "border-ink-faint/60"}`}
      >
        {active && <span className="h-1.5 w-1.5 rounded-full bg-copper" />}
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="whitespace-nowrap">{label}</span>
        {hint && <span className="pt-0.5 font-mono text-[10.5px] text-ink-faint">{hint}</span>}
      </span>
    </MenuRow>
  );
}
