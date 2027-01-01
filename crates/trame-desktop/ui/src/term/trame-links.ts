// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/term/trame-links.ts (licenses/trame-MIT.txt).

// What a Trame link names: a `trame://` link (what agents report) or this app's own http link.
export type TrameTarget =
  | { kind: "card" | "page" | "db"; id: string }
  | { kind: "agent"; run: string }
  | { kind: "board"; q: string; group?: "project" | "story" | "tag" }
  | { kind: "view"; name: string }
  | { kind: "window"; name: AppWindow };

// the windows of their own a `trame://window/<name>` link opens (the desktop entry's actions)
export const APP_WINDOWS = ["agents", "bots"] as const;
export type AppWindow = typeof APP_WINDOWS[number];
const isAppWindow = (name: string): name is AppWindow => (APP_WINDOWS as readonly string[]).includes(name);

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// a saved view opened through POST /api/open keeps its grouping
function boardTarget(params: URLSearchParams): TrameTarget {
  const group = params.get("group");
  return group === "project" || group === "story" || group === "tag"
    ? { kind: "board", q: params.get("q") ?? "", group }
    : { kind: "board", q: params.get("q") ?? "" };
}

/** The target of a `trame://card|session|page|db/<id>`, `board?q=…`, `view/<name>` or `window/<name>` link. */
export function trameScheme(uri: string): TrameTarget | null {
  const m = uri.trim().match(/^trame(?:-gpui)?:\/\/([a-z]+)\/?([^?#]*)(\?[^#]*)?/i);
  if (!m) return null;
  const [, kind, path, query] = m;
  const segs = path.split("/").filter(Boolean);
  switch (kind.toLowerCase()) {
    case "agent":
      return /^[0-9a-f]{32}$/.test(path) && !query ? { kind: "agent", run: path } : null;
    case "board":
      return segs.length
        ? null
        : boardTarget(new URLSearchParams(query ?? ""));
    case "view": {
      if (segs.length !== 1) return null;
      try {
        return { kind: "view", name: decodeURIComponent(segs[0]) };
      } catch {
        return null;
      }
    }
    case "window":
      return segs.length === 1 && isAppWindow(segs[0]) && !query ? { kind: "window", name: segs[0] } : null;
    case "card":
    case "session":
      return segs.length === 1 && UUID.test(segs[0])
        ? { kind: "card", id: segs[0] }
        : null;
    case "page":
    case "db":
      return segs.length === 1 && UUID.test(segs[0])
        ? { kind: kind.toLowerCase() as "page" | "db", id: segs[0] }
        : null;
    default:
      return null;
  }
}

/** A card or page id an http link to this app (or another local Trame) opens, for its hover preview. */
export function trameHttpTarget(
  uri: string,
  origin: string,
): TrameTarget | null {
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return null;
  }
  const loopback = ["127.0.0.1", "localhost", "[::1]"].includes(u.hostname);
  if (
    u.origin !== origin &&
    !(loopback && /[?&](card|session|page|db)=/.test(u.search))
  ) return null;
  const q = u.searchParams;
  const card = q.get("card") ?? q.get("session");
  if (card) return { kind: "card", id: card };
  const page = q.get("page");
  if (page) return { kind: "page", id: page };
  const db = q.get("db");
  return db ? { kind: "db", id: db } : null;
}

let pendingLink: string | null = null;
let desktopHandler: ((url: string) => void) | undefined;

export function receiveDesktopLink(url: string) {
  if (!trameScheme(url)) return;
  if (desktopHandler) desktopHandler(url);
  else pendingLink = url;
}

/** Opens a link as a click in a terminal does: Trame's own in the app, any other with the system. */
export const openAppLink = (url: string) => desktopHandler?.(url);

export function subscribeDesktopLinks(handler: (url: string) => void) {
  desktopHandler = handler;
  if (pendingLink) {
    handler(pendingLink);
    pendingLink = null;
  }
  return () => { desktopHandler = undefined; };
}
