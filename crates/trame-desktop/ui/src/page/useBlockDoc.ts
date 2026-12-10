// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/page/useBlockDoc.ts and page-autosave.ts.
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { getPage, updatePage, type Block } from "../api";
import { textInputFocused } from "../reconciler";
import { PageDocument } from "./page-autosave";

const documents = new Map<string, { doc: PageDocument; users: number }>();

function openDocument(id: string) {
  let entry = documents.get(id);
  if (!entry) {
    entry = { doc: new PageDocument(() => getPage(id), (patch) => updatePage(id, patch), textInputFocused), users: 0 };
    documents.set(id, entry);
  }
  return entry;
}

export function useBlockDoc(pageId: string) {
  const entry = useMemo(() => openDocument(pageId), [pageId]);
  const { doc } = entry;
  const typing = useMemo(() => {
    const origin = Symbol();
    return {
      // The focused row subscribes directly during a typing burst.
      subscribePage: (notify: () => void) => doc.subscribe(source => { if (source !== origin) notify(); }),
      change: (content: Block[]) => doc.changeBlocks(content, origin),
      subscribe: doc.subscribe,
      content: () => doc.read().page?.content,
    };
  }, [doc]);
  const snapshot = useSyncExternalStore(typing.subscribePage, doc.read);
  useEffect(() => {
    entry.users++;
    void doc.retry();
    const timer = setInterval(() => { void doc.refresh(true); }, 5000);
    return () => {
      clearInterval(timer);
      if (--entry.users === 0) {
        void doc.flush().then(() => {
          if (!entry.users && !doc.read().error && documents.get(pageId) === entry) documents.delete(pageId);
        });
      }
    };
  }, [doc, entry, pageId]);
  return { ...snapshot, typing, reload: doc.retry, changeBlocks: doc.changeBlocks, changeTitle: doc.changeTitle,
    changeTags: doc.changeTags, changeBlock: doc.changeBlock, flush: doc.flush, latest: doc.read };
}

export type ChangeBlock = PageDocument["changeBlock"];
