// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/editor/BlockEditor.tsx and editor/editor-sections.tsx (licenses/trame-MIT.txt).
import { Fragment, useContext, useMemo, useState, type ReactNode } from "react";
import { useIsRinged } from "./ring-block";
import type { Block, PageDetail } from "../api";
import { PluginBlockView } from "../plugins/PluginBlockView";
import { Markdown } from "../md/md";
import { Inline } from "../md/md-inline";
import { chooseMarkdownDecision, toggleMarkdownTodo } from "../md/md-blocks";
import { LinkChip } from "../md/md-activity";
import { RichBlock } from "../md/RichBlock";
import { BlockComments } from "./PageComments";
import type { CommentView } from "./comments-state";
import { PageDatabase } from "./PageDatabase";
import { FolderBlock } from "./FolderBlock";
import { blockId } from "./page-ids";
import { indentLevel, isText, listVariants, sectionMeta, todoNumbers, toggleTodo } from "./page-blocks";
import { stripMarks } from "./todo-marks";
import { PANE_SPAN, SpanContext, spanStyle } from "../editor/span";
import type { ChangeBlock } from "./useBlockDoc";

type Props = {
  page: PageDetail;
  cv: CommentView;
  author: string;
  saving: boolean;
  changeBlock: ChangeBlock;
  onLink: (href: string) => void;
  onOpenSession: (id: string) => void;
};

function RingedBlock({ id, index, children }: { id?: string; index: number; children: ReactNode }) {
  const ringed = useIsRinged(id);
  return <div id={`block-${id ?? index}`} className={`flex min-w-0 shrink-0 flex-col ${ringed ? "rounded-md ring-2 ring-copper/70" : ""}`}>{children}</div>;
}

export function PageBlocks({page, cv, author, saving, changeBlock, onLink, onOpenSession}: Props) {
  const blocks = page.content;
  const sections = useMemo(() => sectionMeta(blocks), [blocks]);
  const variants = useMemo(() => listVariants(blocks), [blocks]);
  const numbers = useMemo(() => todoNumbers(blocks), [blocks]);
  const [tabs, setTabs] = useState<Record<string, number>>({});
  const span = useContext(SpanContext);
  const [folds, setFolds] = useState<Record<string, boolean>>({});
  function editText(index: number, transform: (value: string) => string) {
    return changeBlock(index, (current, at) => {
      const target = current[at];
      if (!isText(target)) return current;
      const text = transform(target.text);
      return text === target.text ? current : current.map((b, j) => j === at ? {...target, text} : b);
    });
  }
  function render(block: Block, i: number) {
    const id = blockId(block);
    const comments = id && <BlockComments blockId={id} cv={cv} onLink={onLink} showAdd={false} />;
    const section = sections.of.get(i);
    if (section) {
      const group = blockId(blocks[section.group]) ?? String(section.group);
      if (section.kind === "fold") {
        const open = folds[group] ?? false;
        if (i === section.group && block.type === "heading") {
          return <>
            <div className="my-1 flex flex-col overflow-hidden rounded-lg border border-line-soft">
              <button id={`fold-${group}`} className="flex w-full flex-row items-center gap-2 bg-panel px-3 py-2 text-left text-[13px] font-medium text-ink hover:text-copper"
                aria-expanded={open} onClick={() => setFolds({...folds, [group]: !open})}>
                <span className="text-[10px] text-ink-muted">{open ? "▾" : "▸"}</span>
                <span>{stripMarks(block.text).replace(/\s*\{\{fold\}\}\s*/i, " ").trim() || "untitled"}</span>
              </button>
            </div>{comments}
          </>;
        }
        if (!open) return null;
      } else {
        const heads = sections.heads.get(section.group)!;
        const active = Math.min(tabs[group] ?? 0, heads.length - 1);
        if (section.group === i) {
          const selected = blockId(blocks[heads[active].i]);
          return <>
            <div className="flex shrink-0 flex-row flex-wrap gap-1 border-b border-line pt-2">
              {heads.map((h, n) => <button key={blockId(blocks[h.i]) ?? h.i} id={`tab-${group}-${n}`}
                className={`-mb-px border-b-2 px-3 py-1.5 text-[12.5px] ${active === n ? "border-copper font-medium text-copper" : "border-transparent text-ink-muted hover:text-ink-soft"}`}
                onClick={() => setTabs({...tabs, [group]: n})}>{h.title || "Untitled"}</button>)}
            </div>
            {selected && <BlockComments blockId={selected} cv={cv} onLink={onLink} showAdd={false} />}
          </>;
        }
        if (heads.some((h) => h.i === i) || section.tab !== active) return null;
      }
    }
    if (block.type === "subpage") return null; // Listed under Subpages.
    let body;
    // wider than the text, centred on it, past the editor's 24px gutter
    if (block.type === "database") body = <div className="flex min-w-0 shrink-0 flex-col pl-6" style={spanStyle(span, PANE_SPAN)}>
      <PageDatabase pageId={page.id} dbId={block.db_id} fallback={page.databases.find((d) => d.id === block.db_id)} comments={cv.comments} onLink={onLink} className="my-2" />
    </div>;
    else if (block.type === "folder") body = <FolderBlock path={block.path} view={block.view} />;
    else if (block.type === "html") body = <RichBlock kind="html" source={block.html} height={block.height} data={block.data}
      onData={data => {
        void changeBlock(i, (current, at) => {
          const target = current[at];
          return target.type === "html" && JSON.stringify(target.data) !== JSON.stringify(data)
            ? current.map((b, j) => j === at ? { ...target, data } : b) : current;
        });
      }} />;
    else if (block.type === "embed") body = <RichBlock kind="embed" source={block.url} height={block.height} />;
    else if (isText(block)) {
      const todo = block.type === "todo";
      const links = (page.links ?? []).filter((l) => l.session_id && id && l.block_id === id);
      const markdown = block.type === "heading" ? <Inline text={block.text} onLink={onLink} size={16} className="text-[16px] font-semibold leading-relaxed text-ink-soft" /> :
            <Markdown text={block.text} listVariant={variants[i]} done={todo && block.done} className={`leading-relaxed ${todo && block.done ? "text-ink-muted line-through" : "text-ink-soft"}`}
              onLink={onLink}
              onCommentRow={id ? (anchor) => cv.openComposer(id, anchor) : undefined}
              onTodo={saving ? undefined : (line) => editText(i, (text) => toggleMarkdownTodo(text, line))}
              onDecision={saving ? undefined : (line, option) => editText(i, (text) => chooseMarkdownDecision(text, line, option, author))} />;
      body = !todo && !links.length ? (
        <div className="min-w-0 py-1" style={{paddingLeft: indentLevel(block.indent) * 20}}>{markdown}</div>
      ) : <div className="flex min-w-0 shrink-0 flex-row items-start gap-2 py-1" style={{paddingLeft: indentLevel(block.indent) * 20}}>
        {numbers[i] && <span className="min-w-[1.25rem] shrink-0 text-right text-[13px] tabular-nums text-ink-muted">{numbers[i]}.</span>}
        {todo && <button id={`todo-${id ?? i}`} aria-label={block.done ? "Mark as open" : "Mark as done"} aria-pressed={!!block.done}
          disabled={saving} onClick={() => changeBlock(i, toggleTodo)}
          className="mt-[3px] flex h-3.5 w-3.5 shrink-0 items-center justify-center">
          {block.done ? <span className="text-[12px] leading-none text-active">✓</span> : <div className="h-3 w-3 rounded-full border-[1.5px] border-copper" />}
        </button>}
        <div className="flex w-full min-w-0 flex-auto flex-col">
          {markdown}
        </div>
        {links.map((l) => <LinkChip key={l.id} sessionId={l.session_id!} title={l.session_title || "Session"} onOpenSession={() => onOpenSession(l.session_id!)} onLink={onLink} />)}
      </div>;
    } else {
      body = <PluginBlockView block={block} index={i} changeBlock={changeBlock} />;
    }
    return <RingedBlock id={id} index={i}>{body}{comments}</RingedBlock>;
  }
  return <div className="flex min-w-0 shrink-0 flex-col">{blocks.map((b, i) => <Fragment key={blockId(b) ?? i}>{render(b, i)}</Fragment>)}</div>;
}
