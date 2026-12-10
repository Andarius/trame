// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/editor/FolderBlock.tsx (licenses/trame-MIT.txt).
import { useEffect, useState } from "react";
import { openReport } from "../app/explore-link";
import { listFolder, openInBrowser, openPath, type FolderEntry } from "../api";

export function FolderBlock({path, view = "list"}: {path: string; view?: "list" | "gallery"}) {
  const [entries, setEntries] = useState<FolderEntry[]>([]);
  const [message, setMessage] = useState("");
  useEffect(() => {
    let live = true;
    setEntries([]);
    setMessage(path ? "Loading…" : "No folder selected.");
    if (path) listFolder(path).then((result) => {
      if (!live) return;
      if ("error" in result) setMessage(result.error);
      else {
        setEntries(result.entries);
        setMessage(result.entries.length ? "" : "Empty folder.");
      }
    }).catch((e) => { if (live) setMessage(String(e)); });
    return () => { live = false; };
  }, [path]);
  const open = async (entry: FolderEntry, browser = false) => {
    try {
      const result = browser ? await openInBrowser("/report-file?path=" + encodeURIComponent(entry.path)) : await openPath(entry.path);
      if (!result.ok) setMessage("Could not open " + entry.name);
    } catch (e) {
      setMessage(String(e));
    }
  };
  const gallery = view === "gallery";
  return <div className="my-1 flex shrink-0 flex-col rounded-lg border border-line bg-panel">
    <div className="flex flex-row items-center gap-2 px-3 py-2">
      <span className="min-w-0 flex-1 truncate font-mono text-xs text-ink-soft">📁 {path}</span>
      {entries.length > 0 && <span className="text-xs text-ink-muted">{entries.length} items</span>}
    </div>
    {!!message && <span className="px-3 py-2 text-xs text-ink-muted">{message}</span>}
    <div className={gallery ? "flex flex-row flex-wrap gap-2 p-2" : "flex flex-col"}>
      {entries.map((entry) => <div key={entry.path}
        className={gallery ? "flex w-40 flex-col gap-1 rounded-md border border-line p-2" : "flex flex-row items-center gap-2 border-t border-line px-3 py-1"}>
        <button className="min-w-0 flex-1 truncate text-left text-xs text-ink-soft hover:text-copper"
          onClick={() => open(entry)}>{entry.kind === "dir" ? "📁" : entry.isHtml ? "🌐" : "📄"} {entry.name}</button>
        {entry.isHtml && <button className="rounded border border-chipline px-2 py-1 text-xs text-copper"
          onClick={() => openReport(entry.path)}>Explore</button>}
        {entry.isHtml && <button className="rounded border border-chipline px-2 py-1 text-xs text-copper"
          onClick={() => open(entry, true)}>Open in browser</button>}
      </div>)}
    </div>
  </div>;
}
