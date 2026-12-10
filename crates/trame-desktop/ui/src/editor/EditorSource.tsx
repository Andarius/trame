// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

import { useMemo, useState, type ReactNode } from "react";
import type { Block } from "../api";
import { htmlSourceError } from "../components/html-block";
import { RichBlock } from "../md/RichBlock";
import type { ChangeBlock } from "../page/useBlockDoc";
import { PluginBlockView } from "../plugins/PluginBlockView";
import { FolderBlock } from "../page/FolderBlock";
import { codeSpans } from "./editor-spans";
import { textButton } from "./EditorControls";

export function EditorSource({ block, id, index, changeBlock, editing, onChange, onDone, onOpenSubpage, subpageTitle, renderDatabase }: {
  block: Block;
  index: number;
  changeBlock: ChangeBlock;
  id: string;
  editing: boolean;
  onChange: (block: Block) => void;
  onDone: () => void;
  onOpenSubpage?: (id: string) => void;
  subpageTitle?: (id: string) => string | undefined;
  renderDatabase?: (id: string) => ReactNode;
}) {
  if (block.type === "subpage") return <button type="button" className={`${textButton} self-start`} disabled={!onOpenSubpage}
    onClick={() => onOpenSubpage?.(block.page_id)}>{subpageTitle?.(block.page_id) || "Open subpage"}</button>;
  if (block.type === "database") return renderDatabase?.(block.db_id) ?? <span className="text-xs text-ink-muted">Database</span>;
  if (block.type !== "folder" && block.type !== "embed" && block.type !== "html") {
    return <PluginBlockView block={block} index={index} changeBlock={changeBlock} />;
  }
  if (block.type === "html") {
    return editing ? <HtmlSourceEditor block={block} id={id} onChange={onChange} onDone={onDone} />
      : <RichBlock kind="html" source={block.html} height={block.height} data={block.data}
        onData={data => onChange({ ...block, data })} />;
  }
  if (!editing) {
    if (block.type === "folder") return <FolderBlock path={block.path} view={block.view} />;
    return <RichBlock kind="embed" source={block.url} height={block.height} />;
  }
  const label = block.type === "folder" ? "Folder path" : "Embed URL";
  return <div className="flex min-w-0 flex-col gap-2 rounded-lg border border-line bg-panel p-2">
    <div className="flex flex-row items-center gap-2">
      <span className="flex-1 text-xs font-medium text-ink-muted">{label}</span>
      {block.type === "folder" && (["list", "gallery"] as const).map(view => (
        <button key={view} type="button" className={textButton} aria-pressed={(block.view ?? "list") === view}
          onClick={() => onChange({ ...block, view })}>{view === "list" ? "List" : "Gallery"}</button>
      ))}
      <button type="button" className={textButton} onClick={onDone}>Done</button>
    </div>
    <richtext id={`editor-${id}`} autoFocus aria-label={label}
      value={block.type === "folder" ? block.path : block.url}
      placeholder={block.type === "embed" ? "https://…" : "/path/to/folder"} spellCheck={false}
      className="min-h-7 w-full rounded-md border border-line bg-well px-2 py-1 font-mono text-xs text-ink-soft"
      onChange={({ value }) => {
        if (block.type === "folder") onChange({ ...block, path: value });
        else onChange({ ...block, url: value });
      }}
      onKeyDown={(event) => {
        if (event.isComposing) return;
        if (event.key === "Escape" || event.key === "Enter") {
          event.preventDefault();
          onDone();
        }
      }} />
  </div>;
}

function HtmlSourceEditor({ block, id, onChange, onDone }: {
  block: Extract<Block, { type: "html" }>;
  id: string;
  onChange: (block: Block) => void;
  onDone: () => void;
}) {
  const [draft, setDraft] = useState(block.html);
  const [error, setError] = useState<string>();
  const spans = useMemo(() => codeSpans(draft, "html"), [draft]);

  function save() {
    const message = htmlSourceError(draft);
    setError(message);
    if (message) return;
    if (block.html !== draft) onChange({ ...block, html: draft });
    onDone();
  }

  return <div className="flex min-w-0 flex-col gap-2 rounded-lg border border-line bg-panel p-2">
    <div className="flex flex-row items-center gap-2">
      <span className="flex-1 text-xs font-medium text-ink-muted">HTML source</span>
      <button type="button" className={textButton} onClick={onDone}>Cancel</button>
      <button id={`save-html-${id}`} type="button" className={textButton} onClick={save}>Save</button>
    </div>
    <richtext id={`editor-${id}`} autoFocus aria-label="HTML source" value={draft} spans={spans} spellCheck={false}
      placeholder="Paste a self-contained HTML document…"
      className="h-64 w-full rounded-md border border-line bg-well px-2 py-1 font-mono text-xs text-ink-soft"
      onChange={({ value }) => { setDraft(value); setError(undefined); }}
      onKeyDown={event => {
        if (event.isComposing) return;
        if (event.key === "Escape") {
          event.preventDefault();
          onDone();
        } else if (event.key === "Enter" && (event.ctrlKey || event.metaKey)) {
          event.preventDefault();
          save();
        }
      }} />
    {error && <span id={`error-html-${id}`} role="alert" className="text-xs text-blocked">{error}</span>}
  </div>;
}
