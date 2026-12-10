// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/page/SpecsEditor.tsx.
import { DocumentEditor, useAuthor } from "./DocumentEditor";
import { OrphanComments } from "./PageComments";
import { RichBlockContext } from "../md/RichBlock";
import { usePageComments } from "./comments-state";
import { useBlockDoc } from "./useBlockDoc";
import type { PageDetail } from "../api";
import { useState } from "react";
import { SpanContext } from "../editor/span";

function Specs({ page, doc, onOpenPage }: {
  page: PageDetail; doc: ReturnType<typeof useBlockDoc>; onOpenPage: (id: string) => void;
}) {
  const author = useAuthor();
  const cv = usePageComments(page.id, page.content, page.comments);
  return <RichBlockContext.Provider value={`/?page=${encodeURIComponent(page.id)}`}>
    {cv.resolvedCount > 0 && <button aria-pressed={cv.showResolved}
      className="self-start rounded px-1 py-1 text-xs text-ink-muted hover:bg-hover" onClick={cv.toggleResolved}>
      {cv.showResolved ? "Hide" : "Show"} {cv.resolvedCount} resolved
    </button>}
    <DocumentEditor page={page} doc={doc} cv={cv} author={author} onOpenPage={onOpenPage} />
    <OrphanComments cv={cv} />
  </RichBlockContext.Provider>;
}

export function SpecsEditor({ id, onOpenPage }: { id: string; onOpenPage: (id: string) => void }) {
  const doc = useBlockDoc(id);
  // the web's @container: wide rows size against the specs, not the window
  const [width, setWidth] = useState(0);
  return <div id="specs-editor" className="flex min-w-0 shrink-0 flex-col gap-1" onLayout={(rect) => setWidth(rect.width)}>
    <SpanContext.Provider value={width ? { container: width, column: width } : null}>
    {!!doc.error && <button className="text-xs text-blocked" onClick={doc.reload}>{doc.error} · Retry</button>}
    {doc.page ? <Specs page={doc.page} doc={doc} onOpenPage={onOpenPage} /> :
      <span className="text-xs text-ink-muted">Loading specs…</span>}
    </SpanContext.Provider>
  </div>;
}
