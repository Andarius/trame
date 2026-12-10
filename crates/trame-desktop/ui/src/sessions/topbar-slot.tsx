// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Stands in for upstream's `topbar-actions` portal target: the card view fills the app header.
import { type ReactNode, useEffect, useSyncExternalStore } from "react";

let content: ReactNode = null;
const listeners = new Set<() => void>();
const set = (next: ReactNode) => {
  content = next;
  listeners.forEach((l) => l());
};

export function TopbarSlot() {
  return useSyncExternalStore((l) => {
    listeners.add(l);
    return () => { listeners.delete(l); };
  }, () => content);
}

// shown in the app header while the caller is mounted
export function useTopbar(node: ReactNode) {
  useEffect(() => {
    set(node);
  });
  useEffect(() => () => set(null), []);
}
