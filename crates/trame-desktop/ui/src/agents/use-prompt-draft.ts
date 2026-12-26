// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

import { type RefObject, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { HostRef } from "../reconciler";
import type { EditorSelection } from "../reconciler/jsx-runtime";
import { resizeImage } from "../reconciler/services";
import { putRunImage } from "./agent-run";
import { type DraftView, PromptDraft } from "./prompt-draft";
import { dropName, insertName } from "./prompt-images";

// by run id, while the app is open
const drafts = new Map<string, PromptDraft>();

function draftOf(id: string): PromptDraft {
  let draft = drafts.get(id);
  if (!draft) {
    draft = new PromptDraft({
      resize: resizeImage,
      upload: (image, signal) => putRunImage(id, image, signal),
      // encoding large images may hold this thread
      painted: () => new Promise((painted) => requestAnimationFrame(painted)),
    });
    drafts.set(id, draft);
  }
  return draft;
}

/** The message being written to run `id`, and how this view sends it. */
export function usePromptDraft(id: string, { run, send, restart }: DraftView) {
  const draft = useMemo(() => draftOf(id), [id]);
  const view = useRef<DraftView>({ run, send, restart }).current;
  useEffect(() => {
    draft.join(view);
    return () => draft.leave(view);
  }, [draft, view]);
  const { status, writer, connected, epoch, canResume } = run;
  useEffect(() => {
    Object.assign(view, { run: { status, writer, connected, epoch, canResume }, send, restart });
    draft.follow(view);
  }, [draft, view, status, writer, connected, epoch, canResume, send, restart]);
  return { draft, submit: useCallback(() => void draft.submit(view), [draft, view]) };
}

export const useDraft = (draft: PromptDraft) => useSyncExternalStore(draft.subscribe, () => draft.state);
export const useNotice = (draft: PromptDraft) => useSyncExternalStore(draft.subscribe, () => draft.state.notice);

/** Writes the names of images at the cursor of `box`, which holds the draft's text, and keeps the cursor in place when one goes. */
export function useImageNames(draft: PromptDraft, box: RefObject<HostRef | null>) {
  // none until the box says: its cursor is then at the end
  const selected = useRef<{ start: number; end: number } | null>(null);
  // in the same turn as the new text, which the host applies first: a later one is not painted at once
  const moveTo = (at: number) => {
    selected.current = { start: at, end: at };
    box.current?.setSelectionRange(at, at);
  };
  return {
    select: ({ selectionStart: start, selectionEnd: end }: EditorSelection) => void (selected.current = { start, end }),
    insert: (n: number) => {
      const { text } = draft.state;
      const next = insertName(text, selected.current ?? { start: text.length, end: text.length }, n);
      draft.setText(next.text);
      box.current?.focus();
      moveTo(next.caret);
    },
    remove: (key: number) => {
      const { text, images } = draft.state;
      const n = images.findIndex((image) => image.key === key) + 1;
      draft.remove(key);
      if (draft.state.text !== text) moveTo(dropName(text.slice(0, selected.current?.start ?? text.length), n).length);
    },
  };
}

/** `on` once it has lasted: a paste of text is not drawn as an image being read. */
export function useLasting(on: boolean, ms = 150) {
  const [lasted, setLasted] = useState(false);
  useEffect(() => {
    if (!on) return;
    const timer = setTimeout(() => setLasted(true), ms);
    return () => {
      clearTimeout(timer);
      setLasted(false);
    };
  }, [on, ms]);
  return on && lasted;
}
