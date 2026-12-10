// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/md/md.tsx (licenses/trame-MIT.txt).
import { useMemo, useState } from "react";
import type { TableChange } from "../editor/editor-table";
import { Fence } from "./Fences";
import { MdTable } from "./MdTable";
import { groupSections, parseMarkdown, type DecisionSelection, type MarkdownBlock, type MarkdownSection } from "./md-blocks";
import { Inline, type LinkHandler } from "./md-inline";

type Actions = {
  onTodo?: (line: number) => void;
  onDecision?: (line: number, answer: DecisionSelection) => void;
  onLink?: LinkHandler;
  onCommentRow?: (anchor: string) => void;
  onChangeTable?: (line: number, change: TableChange) => void;
  listVariant?: "done" | "open";
  done?: boolean;
  /** The text size in px, for the web reader's em-relative headings, pills and code. */
  size?: number;
};
type Props = Actions & { text: string; className?: string };

const em = (size: number, ratio: number) => `${Math.round(size * ratio * 100) / 100}px`;

// The web reader lists items flat, whatever their indentation.
function List({ block, onTodo, onLink, listVariant, size = 13 }: Actions & { block: Extract<MarkdownBlock, { kind: "list" }> }) {
  const open = listVariant === "open" && block.items.some(item => item.done === undefined && !item.ordinal);
  const ordered = !!block.items[0]?.ordinal;
  const done = listVariant === "done" && !ordered;
  const items = (
    <div className={`flex min-w-0 flex-col ${open ? "gap-1.5" : done ? "gap-1" : "gap-0.5"} ${done ? "text-ink-muted" : "text-ink-soft"}`}>
      {block.items.map((item, index) => {
        const { line, ordinal, done: checked } = item;
        const variant = ordinal || checked !== undefined ? undefined : listVariant;
        const ring = <span className="mt-[5px] h-3 w-3 shrink-0 rounded-full border-[1.5px] border-copper" />;
        const marker = checked !== undefined ? (
          onTodo ? (
            <button type="button" aria-label={checked ? "Mark as open" : "Mark as done"} aria-pressed={checked}
              className="mr-2 flex h-[21px] w-3.5 shrink-0 items-start justify-center hover:opacity-60" onClick={() => onTodo(line)}>
              {checked ? <span className="pt-px text-[11px] text-active">✓</span> : ring}
            </button>
          ) : <span className="mr-2 flex h-[21px] w-3.5 shrink-0 items-start justify-center">
            {checked ? <span className="pt-px text-[11px] text-active">✓</span> : ring}
          </span>
        ) : variant === "done" ? <span className="mr-2 w-3.5 shrink-0 pt-px text-center text-[11px] text-active">✓</span>
          : variant === "open" ? <span className="mr-2 flex w-3 shrink-0">{ring}</span>
          : ordered ? <span className="w-5 shrink-0 pr-1 text-right">{index + 1}.</span>
          : <span className="w-4 shrink-0 pl-[3px]">•</span>;
        return (
          <div key={line} className="flex min-w-0 flex-row items-start leading-relaxed">
            {marker}
            <Inline text={item.text} size={size} done={checked ?? (variant === "done")}
              className={`min-w-0 flex-1 ${checked ? "text-ink-muted" : ""}`} onLink={onLink} />
          </div>
        );
      })}
    </div>
  );
  return open ? <div className="rounded-lg border border-copper/30 bg-copper/[0.06] px-3 py-2">{items}</div> : items;
}

function Block({ block, actions }: { block: MarkdownBlock; actions: Actions }) {
  const { onDecision, onLink, onCommentRow, onChangeTable, done, size = 13 } = actions;
  switch (block.kind) {
    case "heading": {
      const ratio = block.level === 1 ? 1.15 : block.level === 2 ? 1.08 : 1;
      return <Inline className={`text-[${em(size, ratio)}] font-semibold text-ink`} size={size * ratio} text={block.text} onLink={onLink} />;
    }
    case "rule":
      return <div className="h-px bg-line-soft" />;
    case "quote":
      return <div className="border-l-2 border-chipline pl-2.5 text-ink-muted"><Blocks blocks={groupSections(block.blocks)} actions={{ ...actions, listVariant: undefined }} /></div>;
    case "list":
      return <List block={block} {...actions} />;
    case "table":
      return <MdTable table={block.table} size={size} onLink={onLink} onCommentRow={onCommentRow}
        onChange={onChangeTable && (change => onChangeTable(block.line, change))} />;
    case "fence":
      return <Fence kind={block.language} source={block.source} size={size} onLink={onLink} onChoose={onDecision ? option => onDecision(block.line, option) : undefined} />;
    case "paragraph":
      return (
        <div className="flex min-w-0 flex-col leading-relaxed">
          {block.text.map((text, line) => <Inline key={line} text={text} size={size} onLink={onLink} done={done} />)}
        </div>
      );
  }
}

// The web reader's vertical margins in px (top, bottom), collapsed between neighbours.
function margins(section: MarkdownSection, first: boolean, last: boolean): [number, number] {
  let [top, bottom] = (() => {
    switch (section.kind) {
      case "paragraph": return [4, 4];
      case "heading": return section.level <= 2 ? [8, 4] : [6, 2];
      case "rule": return [8, 8];
      case "quote": return [6, 6];
      case "list": return [4, 4];
      case "table": return [8, 8];
      case "fence": return section.language === "cards" || section.language === "decision" ? [8, 8]
        : ["graph", "mermaid", "excalidraw", "html"].includes(section.language) ? [0, 0] : [6, 6];
      default: return [8, 8];
    }
  })();
  if (first && (section.kind === "paragraph" || section.kind === "heading")) top = 0;
  if (last && section.kind === "paragraph") bottom = 0;
  return [top, bottom];
}

function Fold({ section, actions }: { section: Extract<MarkdownSection, { kind: "fold" }>; actions: Actions }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="flex min-w-0 flex-col overflow-hidden rounded-lg border border-line-soft">
      <button
        type="button"
        aria-expanded={open}
        className="flex flex-row items-center gap-2 bg-panel px-3 py-2 text-left text-[13px] font-medium text-ink hover:text-copper"
        onClick={() => setOpen(value => !value)}
      >
        <span className="text-[10px] text-ink-muted">{open ? "▾" : "▸"}</span>
        <Inline className="min-w-0 flex-1" text={section.title || "untitled"} linkLabels />
      </button>
      {open && <div className="p-3"><Blocks blocks={section.blocks} actions={actions} /></div>}
    </div>
  );
}

function Tabs({ section, actions }: { section: Extract<MarkdownSection, { kind: "tabs" }>; actions: Actions }) {
  const [active, setActive] = useState(section.tabs[0].line);
  const selected = section.tabs.find(tab => tab.line === active) ?? section.tabs[0];
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div className="flex flex-row flex-wrap gap-1 border-b border-line pt-2" role="tablist">
        {section.tabs.map(tab => (
          <button
            key={tab.line}
            type="button"
            role="tab"
            aria-selected={selected === tab}
            className={`-mb-px max-w-full border-b-2 px-3 py-1.5 text-[12.5px] ${selected === tab ? "border-copper font-medium text-copper" : "border-transparent text-ink-muted hover:text-ink-soft"}`}
            onClick={() => setActive(tab.line)}
          >
            <Inline text={tab.title || "untitled"} linkLabels />
          </button>
        ))}
      </div>
      <Blocks key={selected.line} blocks={selected.blocks} actions={actions} />
    </div>
  );
}

function Blocks({ blocks, actions, className = "" }: { blocks: MarkdownSection[]; actions: Actions; className?: string }) {
  let previous = 0;
  return (
    <div className={`flex min-w-0 flex-col ${className}`}>
      {blocks.map((section, index) => {
        const [top, bottom] = margins(section, index === 0, index === blocks.length - 1);
        const style = { marginTop: index ? Math.max(previous, top) : top, marginBottom: index === blocks.length - 1 ? bottom : 0 };
        previous = bottom;
        return <div key={section.line} className="flex min-w-0 flex-col" style={style}>
          {section.kind === "fold" ? <Fold section={section} actions={actions} />
            : section.kind === "tabs" ? <Tabs section={section} actions={actions} />
            : <Block block={section} actions={actions} />}
        </div>;
      })}
    </div>
  );
}

export function Markdown({ text, className = "", ...actions }: Props) {
  const blocks = useMemo(() => groupSections(parseMarkdown(text)), [text]);
  return <Blocks blocks={blocks} actions={actions} className={`text-[13px] text-ink-soft ${className}`} />;
}
