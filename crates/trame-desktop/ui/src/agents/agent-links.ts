// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

import { openAppLink } from "../term/trame-links.ts";

// the place in the file agents put after its path: `:12`, `:12:4`, `:12-20`, `#L12`, `#L12-L20`
const PLACE = /(?::\d+(?:[:-]\d+)*|#L\d+(?:C\d+)?(?:-L?\d+(?:C\d+)?)?)$/;

function encodePath(path: string): string {
  return path.split("/").map((name) => {
    try {
      return encodeURIComponent(decodeURIComponent(name));
    } catch {
      return encodeURIComponent(name); // a bare % in the name
    }
  }).join("/");
}

/** The URL a link in an agent's message opens: there, `/path` is a file, not a page of Trame's server. */
export function agentLinkUrl(href: string): string {
  if (/^file:\/\//i.test(href)) return href.replace(PLACE, "");
  return href.startsWith("/") ? `file://${encodePath(href.replace(PLACE, ""))}` : href;
}

export const openAgentLink = (href: string) => openAppLink(agentLinkUrl(href));
