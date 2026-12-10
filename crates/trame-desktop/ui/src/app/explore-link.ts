const listeners = new Set<(path: string) => void>();

/** Asks the app to open Explore on a report file; the app remembers the page to return to. */
export const openReport = (path: string) => listeners.forEach((listener) => listener(path));

export function onOpenReport(listener: (path: string) => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
