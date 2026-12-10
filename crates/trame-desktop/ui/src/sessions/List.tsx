// Adapted from Trame app/web/src/sessions/List.tsx (licenses/trame-MIT.txt).
import { useRef, useState } from "react";
import type { HostRef } from "../reconciler";
import { WindowedRows, type WindowRow } from "../ui/WindowedRows";
import { CardBadges } from "../plugins/slots";
import { clientColor } from "../components/client-color";
import { timeAgo } from "../screens/controls";
import { hasTerm, termOf } from "../query";
import { pagesById, projectOf, sessionTagKeys, storyOf, sessionAnchor } from "../tree";
import type { Sort, SortKey, SessionBoard } from "./board-model";
import { Checkbox, shiftRange, type Selection } from "./selection";
import { PageIcon, pageGlyph, ShellMarker, TagChips } from "./session-chips";

// laid-out height of a row, until its chunk has been measured
const ROW_HEIGHT = 46;
const ROW = "flex flex-row items-center gap-4";
const columns: [SortKey, string, string][] = [
  ["title", "SESSION", "min-w-0 flex-1"],
  ["status", "STATUS", "w-[110px] shrink-0"],
  ["location", "LOCATION", "w-[280px] shrink-0"],
  ["branch", "BRANCH", "w-[150px] shrink-0"],
  ["touched", "TOUCHED", "w-[90px] shrink-0"],
];

export function List({
  board,
  sort,
  selection,
  query,
  onSort,
  onOpen,
  onOpenFull,
  onFilter,
  onWorkspace,
  cardsWithShells,
}: {
  board: SessionBoard;
  sort: Sort[];
  selection: Selection;
  query: string;
  onSort: (sort: Sort[]) => void;
  onOpen: (id: string) => void;
  refresh?: () => void;
  onFilter: (term: string) => void;
  onOpenFull?: (id: string) => void;
  onWorkspace?: (id: string) => void;
  cardsWithShells?: ReadonlySet<string>;
}) {
  const byId = pagesById(board.pages);
  const { selected } = selection;
  const [anchor, setAnchor] = useState<string | null>(null);
  const scroller = useRef<HostRef>(null);
  const ids = board.sessions.map((s) => s.id);
  const all = ids.length > 0 && ids.every((id) => selected.has(id));
  const toggle = (id: string, shift: boolean) => {
    const range = shift ? shiftRange(ids, anchor, id) : null;
    if (range) selection.selectMany(range, !selected.has(id));
    else selection.toggle(id);
    setAnchor(id);
  };
  return (
    <div id="session-list" ref={scroller} className="min-h-0 flex-1 overflow-auto px-5 pt-3">
      <div className="flex min-w-[720px] flex-col">
        <div className={`${ROW} px-3 pb-2.5 pt-1 text-[10px] font-medium tracking-[0.7px] text-ink-muted/75`}>
          <Checkbox on={all} label="Select all" className="" onToggle={() => selection.selectMany(ids, !all)} />
          {columns.map(([key, label, width]) => {
            const index = sort.findIndex((entry) => entry.key === key);
            return (
              <button
                key={key}
                title="Click to sort; Shift-click to add a sort field"
                className={`${width} flex flex-row items-center gap-1 text-left tracking-[0.7px] hover:text-ink-soft ${index >= 0 ? "text-ink-soft" : ""}`}
                onClick={(e) => {
                  const current = sort.find((entry) => entry.key === key);
                  const next: Sort = { key, dir: current ? (current.dir === 1 ? -1 : 1) : key === "touched" ? -1 : 1 };
                  onSort(
                    e.shiftKey ? (current ? sort.map((entry) => (entry.key === key ? next : entry)) : [...sort, next]) : [next],
                  );
                }}
              >
                {label}
                <span className="text-[7px] leading-none">{index >= 0 ? `${index + 1}${sort[index].dir === 1 ? "▲" : "▼"}` : ""}</span>
              </button>
            );
          })}
        </div>
        <WindowedRows scroller={scroller} rows={board.sessions.map((s): WindowRow => ({ key: s.id, height: ROW_HEIGHT, render: () => {
          const openRow = (event: { ctrlKey: boolean; metaKey: boolean; detail: number }) => {
            if ((event.ctrlKey || event.metaKey) && onWorkspace) onWorkspace(s.id);
            else if (event.detail === 2 && onOpenFull) onOpenFull(s.id);
            else onOpen(s.id);
          };
          const project = board.projects.find((p) => p.id === projectOf(s, byId));
          const story = storyOf(s, byId);
          const anchorPage = sessionAnchor(s, byId);
          const target = story ?? anchorPage;
          const tail = anchorPage && anchorPage.id !== story?.id && anchorPage.id !== target?.id ? anchorPage : null;
          const st = board.statuses.find((status) => status.key === s.status);
          const done = st?.terminal ?? false;
          const targetTerm = target ? termOf(target.kind === "story" ? "story" : "page", target.title) : "";
          return (
            <div
              key={s.id}
              className={`${ROW} shrink-0 border-b border-line-soft px-3 py-2.5 text-[11.5px] ${selected.has(s.id) ? "bg-active-row" : "hover:bg-panel/60"}`}
            >
              <Checkbox id={`session-select-${s.id}`} on={selected.has(s.id)} label={`Select ${s.title}`} onToggle={(shift) => toggle(s.id, shift)} />
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <div className="flex min-w-0 flex-row items-center gap-1.5">
                  <button className={`min-w-0 flex-1 truncate text-left text-[12.5px] font-medium ${done ? "text-ink-muted" : ""}`} onClick={openRow}>
                    {s.title}
                  </button>
                  <CardBadges sessionId={s.id} />
                  {cardsWithShells?.has(s.id) && <ShellMarker />}
                </div>
                <TagChips keys={sessionTagKeys(s, byId)} onClick={(tag) => onFilter(termOf("tag", tag))} />
              </div>
              <button className="flex w-[110px] shrink-0 flex-row items-center gap-1.5 text-left text-[11.5px]" style={{ color: st?.color }} onClick={openRow}>
                <span className="h-[7px] w-[7px] shrink-0 rounded-full" style={{ backgroundColor: st?.color }} />
                <span className="truncate">{st?.label ?? s.status}</span>
              </button>
              <div className="flex w-[280px] shrink-0 flex-row items-center gap-1.5">
                {project && (
                  <button
                    className="max-w-[110px] shrink-0 truncate rounded px-1.5 py-0.5 text-[10px] font-medium leading-none"
                    style={{ color: clientColor(project.name, project.color), backgroundColor: clientColor(project.name, project.color) + "24" }}
                    title={`Show only “${project.name}”`}
                    onClick={() => onFilter(termOf("project", project.name))}
                  >
                    {project.name}
                  </button>
                )}
                {target && (
                  <>
                    {project && <span className="shrink-0 text-[10px] text-ink-muted/50">›</span>}
                    <button
                      title={`Show only “${target.title}”`}
                      className={`flex min-w-0 flex-row items-center gap-1 text-left text-[11.5px] hover:text-copper ${hasTerm(query, targetTerm) ? "text-copper" : "text-ink-muted"}`}
                      onClick={() => onFilter(targetTerm)}
                    >
                      <PageIcon icon={target.icon} glyph={pageGlyph(target.kind, target.mark_role)} size={9} />
                      <span className="truncate">{target.title}</span>
                    </button>
                    {tail && <span className="min-w-0 truncate text-[11px] text-ink-muted/60" title={tail.title}>› {tail.title}</span>}
                  </>
                )}
              </div>
              <button className="w-[150px] shrink-0 truncate text-left text-[11px] text-ink-muted" onClick={openRow}>
                {s.branch ?? ""}
              </button>
              <button className="w-[90px] shrink-0 text-left text-[11.5px] text-ink-muted" onClick={openRow}>
                {timeAgo(s.last_touched)}
              </button>
            </div>
          );
        } }))} />
      </div>
    </div>
  );
}
