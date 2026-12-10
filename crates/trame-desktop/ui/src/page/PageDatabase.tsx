// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/page/PageDatabase.tsx (licenses/trame-MIT.txt).
import type { PageComment } from "../api";
import { DatabaseView } from "../udb/DatabaseView";

// A database on a page: unframed, as wide as its row lets it (see editor/span.ts); `className` spaces a placed one.
export function PageDatabase({dbId, pageId, className = "", ...props}: {
  dbId: string; pageId: string; fallback?: {name:string; icon?:string|null; row_count?:number};
  comments?: PageComment[]; onLink?: (href:string)=>void; className?: string;
}) {
  return <div className={`flex min-w-0 shrink-0 flex-col ${className}`}>
    <DatabaseView key={dbId} databaseId={dbId} pageId={pageId} {...props}/>
  </div>;
}
