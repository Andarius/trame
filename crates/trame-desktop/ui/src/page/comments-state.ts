// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/page/comments-state.ts (licenses/trame-MIT.txt).
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createComment, listComments, updateComment, type Block, type PageComment } from "../api";
import type { HostRef } from "../reconciler";

export const ROW_COMMENT_PREFIX = "row:";

type Thread = { id: string; text: string; comments: PageComment[] };
type Composer = { blockId: string; anchor?: string; inPanel: boolean };

export function commentAnchor(text: string): string {
  return text.slice(0, 300).replace(/[\uD800-\uDBFF]$/, "");
}

export function groupComments(blocks: Block[], comments: PageComment[], showResolved: boolean) {
  const threadsById = new Map<string, Thread>();
  for (const block of blocks) {
    if ("text" in block && block.id && !threadsById.has(block.id)) {
      threadsById.set(block.id, { id: block.id, text: block.text, comments: [] });
    }
  }
  const orphans: PageComment[] = [];
  let openCount = 0;
  let resolvedCount = 0;
  for (const comment of comments) {
    if (comment.block_id.startsWith(ROW_COMMENT_PREFIX)) continue;
    if (comment.resolved) resolvedCount++;
    else openCount++;
    if (comment.resolved && !showResolved) continue;
    const thread = threadsById.get(comment.block_id);
    if (thread) thread.comments.push(comment);
    else orphans.push(comment);
  }
  const threads = [...threadsById.values()].filter((thread) => thread.comments.length > 0);
  return { threads, threadsById, orphans, openCount, resolvedCount };
}

export function usePageComments(pageId: string, blocks: Block[], initial: PageComment[]) {
  const [snapshot, setSnapshot] = useState<{ pageId: string; comments: PageComment[] }>();
  const [showResolved, setShowResolved] = useState(false);
  const [panelOpen, setPanelOpen] = useState(false);
  const [openThreads, setOpenThreads] = useState(() => new Set<string>());
  const [composer, setComposer] = useState<Composer>();
  const blockAnchors = useRef(new Map<string, HostRef>());
  const panelAnchors = useRef(new Map<string, HostRef>());
  const scope = useMemo(() => ({ active: false, request: 0 }), [pageId]);

  const reload = useCallback(async () => {
    const request = ++scope.request;
    try {
      const comments = await listComments(pageId);
      if (scope.active && request === scope.request && Array.isArray(comments)) setSnapshot((current) => {
        if (current?.pageId === pageId && JSON.stringify(current.comments) === JSON.stringify(comments)) return current;
        return { pageId, comments };
      });
    } catch {
      // Keep the latest snapshot when polling fails.
    }
  }, [pageId, scope]);

  useEffect(() => {
    scope.active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function poll() {
      await reload();
      if (scope.active) timer = setTimeout(poll, 5000);
    }
    timer = setTimeout(poll, 5000);
    return () => {
      scope.active = false;
      scope.request++;
      clearTimeout(timer);
    };
  }, [reload, scope]);

  const comments = snapshot?.pageId === pageId ? snapshot.comments : initial;
  const grouped = useMemo(() => groupComments(blocks, comments, showResolved), [blocks, comments, showResolved]);
  const allOpen = grouped.threads.length > 0 && grouped.threads.every(({ id }) => openThreads.has(id));
  function toggleResolved() {
    if (!showResolved && !panelOpen) {
      const resolved = comments.filter((comment) => comment.resolved && grouped.threadsById.has(comment.block_id));
      setOpenThreads((previous) => new Set([...previous, ...resolved.map(({ block_id }) => block_id)]));
    }
    setShowResolved(!showResolved);
  }

  function toggleThread(id: string) {
    if (panelOpen) {
      panelAnchors.current.get(id)?.scrollIntoView();
      return;
    }
    setOpenThreads((previous) => {
      const next = new Set(previous);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  }

  function openComposer(blockId: string, anchor?: string, inPanel = false) {
    if (!grouped.threadsById.has(blockId)) return;
    setComposer({ blockId, anchor, inPanel });
    setOpenThreads((previous) => new Set(previous).add(blockId));
  }

  async function submitComment(target: Composer, body: string) {
    const anchor = target.anchor ?? grouped.threadsById.get(target.blockId)?.text ?? "";
    await createComment({ page_id: pageId, block_id: target.blockId, anchor: commentAnchor(anchor), body });
    if (scope.active) {
      setComposer(current => current === target ? undefined : current);
      void reload();
    }
  }

  async function setResolved(id: string, resolved: boolean) {
    await updateComment(id, { resolved });
    if (!scope.active) return;
    setSnapshot(current => ({
      pageId,
      comments: (current?.pageId === pageId ? current.comments : comments).map(comment =>
        comment.id === id ? { ...comment, resolved } : comment),
    }));
    void reload();
  }

  return {
    ...grouped, comments, showResolved, toggleResolved, panelOpen, setPanelOpen,
    openThreads, allOpen, toggleThread,
    composer, openComposer, submitComment, setResolved,
    closeComposer: () => setComposer(undefined),
    toggleAll: () => setOpenThreads(allOpen ? new Set() : new Set(grouped.threads.map(({ id }) => id))),
    blockAnchors: blockAnchors.current, panelAnchors: panelAnchors.current,
  };
}

export type CommentView = ReturnType<typeof usePageComments>;
