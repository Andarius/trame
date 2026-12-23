// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/ui/ui.tsx, md/chips.tsx and term/ShellMarker.tsx (licenses/trame-MIT.txt).
import { useEffect, useState } from "react";
import { Bookmark, FileText, Ticket } from "lucide-react";
import { listTags, setStatus, subscribeApiChange, TAGS_CHANGED, type Tag } from "../api";
import type { HostRef } from "../reconciler";
import { usePrInfo } from "../md/chips";
import { EntityIcon } from "../screens/controls";

type RefProp = { hostRef?: (node: HostRef | null) => void };

// ◎ project; a mirrored ticket or linked story page shows its role glyph
export const pageGlyph = (kind: string, role?: string | null) =>
  kind === "project" ? "◎" : role === "ticket" ? "ticket" : kind === "story" || role === "linked-story" ? "◇" : "□";

/** A page's own icon, else the glyph of its kind (ticket, story, page; ◎ stays text). */
export function PageIcon({ icon, glyph, size = 9, color }: { icon?: string | null; glyph: string; size?: number; color?: string }) {
  if (icon) return <EntityIcon icon={icon} size={size + 1} />;
  if (glyph === "ticket") return <Ticket size={size + 2} className="shrink-0 text-copper" />;
  if (glyph === "◇") return <Bookmark size={size + 2} className="shrink-0 text-active" />;
  if (glyph === "□") return <FileText size={size + 2} className="shrink-0" />;
  return <span className="shrink-0" style={{ fontSize: size, color }}>{glyph}</span>;
}

const tagSlug = (s: string) =>
  s.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

let vocabulary: Promise<Tag[]> | null = null;

// the tags by key, in the vocabulary's order; null until loaded
export function useTagVocab() {
  const [vocab, setVocab] = useState<Map<string, Tag> | null>(null);
  useEffect(() => {
    let active = true;
    const load = () => {
      vocabulary ??= listTags();
      void vocabulary.then((tags) => active && setVocab(new Map(tags.map((tag) => [tag.key, tag])))).catch(() => { vocabulary = null; });
    };
    load();
    const unsubscribe = subscribeApiChange(TAGS_CHANGED, () => { vocabulary = null; load(); });
    return () => { active = false; unsubscribe(); };
  }, []);
  return vocab;
}

export function TagChips({ keys, onClick, hostRef, registerChip }: {
  keys?: string[];
  onClick?: (key: string) => void;
  hostRef?: never;
  registerChip?: (key: string) => (node: HostRef | null) => void;
}) {
  const vocab = useTagVocab();
  if (!keys?.length) return null;
  return (
    <div className="flex min-w-0 flex-row flex-wrap items-center gap-1">
      {keys.map((key) => {
        const tag = vocab?.get(key);
        const label = tag?.label ?? key;
        const colon = label.indexOf(":");
        const ns = colon > 0 ? label.slice(0, colon) : null;
        const name = colon > 0 ? label.slice(colon + 1) : label;
        const color = tag?.color ?? (ns ? vocab?.get(tagSlug(ns))?.color : undefined) ?? "#6b7280";
        const body = (
          <>
            {ns && <span className="opacity-60">{ns}</span>}
            <span>{name}</span>
          </>
        );
        const cls = "flex shrink-0 flex-row gap-1 rounded-full px-1.5 py-px text-[9.5px] font-medium leading-[14px]";
        const style = { backgroundColor: color + "29", color };
        return onClick ? (
          <button key={key} ref={registerChip?.(`tag:${key}`)} aria-label={`Filter by tag ${label}`} className={cls} style={style} onClick={() => onClick(key)}>{body}</button>
        ) : <span key={key} className={cls} style={style}>{body}</span>;
      })}
    </div>
  );
}

export function ObjectiveChip({ title, glyph = "◇", icon, active, onClick, hostRef }: {
  title: string;
  glyph?: string;
  icon?: string | null;
  active?: boolean;
  onClick?: () => void;
} & RefProp) {
  // max-w-full: CSS's fit-content stops at the column; a long title wraps inside the chip, centred as a button's text
  const cls = `flex w-fit max-w-full flex-row items-center gap-1 rounded-md border px-1.5 py-0.5 text-[10.5px] leading-none ${
    active ? "border-copper/60 text-copper" : "border-chipline/60 text-ink-soft"
  }`;
  const inner = (
    <>
      <PageIcon icon={icon} glyph={glyph} />
      {title}
    </>
  );
  return onClick ? (
    <button ref={hostRef} title={`Show only “${title}” sessions`} aria-label={`Filter sessions by ${title}`} aria-pressed={active} className={`${cls} text-center hover:border-copper/50 focus-visible:ring-1 focus-visible:ring-copper`} onClick={onClick}>{inner}</button>
  ) : <span className={cls}>{inner}</span>;
}

export function StaleChip({ sessionId, prUrl, short = false, hostRef }: { sessionId: string; prUrl: string | null; short?: boolean } & RefProp) {
  const state = usePrInfo(prUrl ?? "")?.state;
  if (state !== "merged" && state !== "closed") return null;
  return (
    <span
      title={`PR ${state} but the card is still open — verify and mark done`}
      className="flex shrink-0 flex-row items-center gap-1 rounded-full bg-[#e3c567]/15 px-1.5 py-0.5 text-[10px] font-medium text-[#e3c567]"
    >
      {short ? "stale" : `stale · PR ${state}`}
      <button ref={hostRef} title="mark done" className="rounded-full px-1 hover:bg-[#e3c567]/25" onClick={() => void setStatus(sessionId, "done")}>
        {short ? "✓" : "✓ done"}
      </button>
    </span>
  );
}

export function ShellMarker() {
  return (
    <span
      className="flex shrink-0 items-center rounded border border-chip-active-border bg-chip-active-bg px-1 font-mono text-[9.5px] leading-[14px] text-live"
      title="a terminal is running for this card"
      aria-label="terminal running"
    >
      ›_
    </span>
  );
}
