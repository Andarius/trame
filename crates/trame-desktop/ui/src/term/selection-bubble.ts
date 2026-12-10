// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/term/selection-bubble.ts (licenses/trame-MIT.txt).

import { BOOL_CODEC, readStore, useLocalStorage, writeStore } from "./preferences";

const KEY = "trame:termSelectionBubble";

// It was a workspace preference ("1" / "0") before it joined gpui-terminal.json: carried over once.
let migrated = false;
export function migrateSelectionBubble(storage: Pick<Storage, "getItem" | "removeItem"> | undefined = globalThis.localStorage) {
  if (migrated) return;
  migrated = true;
  const old = storage?.getItem(KEY);
  if (old !== "1" && old !== "0") return;
  if (readStore(KEY) === undefined) writeStore(KEY, String(old === "1"));
  storage!.removeItem(KEY);
}

// off by default: a selection behaves as in any terminal; on, it offers Copy / Reply
export const useSelectionBubble = () => {
  migrateSelectionBubble();
  return useLocalStorage(KEY, false, BOOL_CODEC);
};
