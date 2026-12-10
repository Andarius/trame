// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/page/Page.tsx and SpecsEditor.tsx.
import { useEffect, useMemo, useRef, useState } from "react";
import { attachUdbToPage, createPage, createUdb, getIdentity, type Block, type PageDetail } from "../api";
import { BlockEditor } from "../editor/BlockEditor";
import { LinkChip } from "../md/md-activity";
import { PageDatabase } from "./PageDatabase";
import { BlockComments } from "./PageComments";
import type { CommentView } from "./comments-state";
import { blockId, ensureIds } from "./page-ids";
import type { useBlockDoc } from "./useBlockDoc";

export function useAuthor() {
  const [author, setAuthor] = useState("me");
  useEffect(() => {
    let active = true;
    getIdentity().then((i) => { if (active) setAuthor(i.name || "me"); }).catch(() => {});
    return () => { active = false; };
  }, []);
  return author;
}

type Props = {
  page: PageDetail; doc: ReturnType<typeof useBlockDoc>; cv: CommentView;
  author: string; onOpenPage: (id: string) => void; onOpenSession?: (id: string) => void; onLink?: (href: string) => void;
};

export function DocumentEditor({ page, doc, cv, author, onOpenPage, onOpenSession, onLink }: Props) {
  const [error, setError] = useState("");
  const annotated = useMemo(() => {
    const ids = new Set([...cv.comments, ...page.links].map(item => item.block_id ?? ""));
    if (cv.composer) ids.add(cv.composer.blockId);
    return ids;
  }, [cv.comments, page.links, cv.composer]);
  const active = useRef(false);
  const inserting = useRef(false);
  useEffect(() => {
    active.current = true;
    return () => { active.current = false; };
  }, []);

  async function insert(kind: "subpage" | "database", index: number) {
    const trigger = doc.latest().page?.content[index];
    if (inserting.current || !trigger) return;
    inserting.current = true;
    setError("");
    try {
      let inserted: Block[] = [];
      let child: string | undefined;
      if (kind === "subpage") child = (await createPage({ parent_id: page.id })).id;
      else {
        const db = await createUdb("Untitled");
        const response = await attachUdbToPage(db.id, page.id);
        if (!response.ok) throw new Error(`Could not attach database (HTTP ${response.status}).`);
        inserted = [{ type: "database", db_id: db.id }];
      }
      if (!active.current) return;
      const current = doc.latest().page?.content;
      if (!current) return;
      const at = current.indexOf(trigger);
      if (at >= 0) {
        const next = [...current.slice(0, at), ...inserted, ...current.slice(at + 1)];
        doc.changeBlocks(next.length ? next : ensureIds([{ type: "text", text: "" }]));
      }
      await doc.flush();
      if (active.current && child && !doc.latest().error) onOpenPage(child);
    } catch (e) {
      if (active.current) setError(String(e));
    } finally {
      inserting.current = false;
    }
  }

  return <>
    {!!error && <span className="text-xs text-blocked">{error}</span>}
    <BlockEditor typingDoc={doc.typing} annotated={annotated} blocks={page.content} onChange={doc.changeBlocks} changeBlock={doc.changeBlock} author={author} onLink={onLink}
      onSlashInsert={insert} onOpenSubpage={onOpenPage} subpageTitle={(id) => page.children.find((child) => child.id === id)?.title}
      onComment={async (block, anchor) => {
        const id = blockId(block);
        if (!id) return;
        await doc.flush();
        if (active.current && !doc.latest().error) cv.openComposer(id, anchor);
      }}
      renderComments={(block) => {
        const id = blockId(block);
        if (!id || !annotated.has(id)) return null;
        return <>
          {page.links.filter(link => link.block_id === id && link.session_id).map(link =>
            <LinkChip key={link.id} sessionId={link.session_id!} title={link.session_title || "Session"} onLink={onLink}
              onOpenSession={onOpenSession && (() => onOpenSession(link.session_id!))} />)}
          <BlockComments blockId={id} cv={cv} onLink={onLink} showAdd={false} />
        </>;
      }}
      renderDatabase={(dbId) => <PageDatabase pageId={page.id} dbId={dbId} fallback={page.databases.find((db) => db.id === dbId)}
        comments={cv.comments} onLink={onLink} className="my-2" />} />
  </>;
}
