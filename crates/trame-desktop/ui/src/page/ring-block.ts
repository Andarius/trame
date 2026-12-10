// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/ui/due.tsx focusBlock (licenses/trame-MIT.txt).
import { useSyncExternalStore } from "react";

const RING_MS = 1600;
let ringed: string | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;
const listeners = new Set<() => void>();

/** Rings a block for a moment, as a Due row does for its todo. */
export function ringBlock(id: string) {
  ringed = id;
  clearTimeout(timer);
  timer = setTimeout(() => { ringed = null; listeners.forEach((listener) => listener()); }, RING_MS);
  listeners.forEach((listener) => listener());
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

export const useIsRinged = (id: string | undefined) => useSyncExternalStore(subscribe, () => id !== undefined && ringed === id);
