// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/term/ReplayTerminal.tsx (licenses/trame-MIT.txt).

import { useId, useState } from "react";
import { LinkPreview, type LinkHover, previewable } from "./LinkPreview";
import { useTermLook } from "./TerminalView";

// A read-only terminal showing `text` (ANSI), with the same look as the shells
export function ReplayTerminal({ text, className, onLink }: { text: string; className?: string; onLink: (url: string) => void }) {
  const key = useId();
  const { look, zoom } = useTermLook();
  const [pr, setPr] = useState<LinkHover | null>(null); // a PR or Trame link hovered
  return (
    <div className={`flex flex-col overflow-hidden rounded-lg px-3 py-2 ${className ?? ""}`}
      style={look.theme?.background ? { background: look.theme.background } : undefined}>
      <terminal id="recent-replay" terminalId={`replay:${key}`} replay={text} visible tabIndex={0} className="min-h-0 flex-1"
        {...look}
        onLink={({ url }) => onLink(url)}
        onLinkHover={({ url, image, x = 0, y = 0 }) => setPr(url && !image && previewable(url) ? { url, x, y } : null)}
        // nothing to type into, but Ctrl/⌘ + = - 0 size the font like the shells'
        onKeyDown={(e) => {
          if (zoom(e)) e.preventDefault();
          e.stopPropagation();
        }} />
      {pr && <LinkPreview {...pr} />}
    </div>
  );
}
