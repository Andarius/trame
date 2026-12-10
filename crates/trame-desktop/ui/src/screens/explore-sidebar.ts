// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

import { useSyncExternalStore, type ReactNode } from "react";

let published: ReactNode = null;
const listeners = new Set<() => void>();

/** Explore publishes its search and file list here; the app sidebar renders it. */
export function publishExploreSidebar(node: ReactNode) {
  published = node;
  listeners.forEach((listener) => listener());
}

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => void listeners.delete(listener);
};

export const useExploreSidebar = () => useSyncExternalStore(subscribe, () => published);
