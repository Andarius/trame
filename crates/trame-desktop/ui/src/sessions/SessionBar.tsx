// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/sessions/SessionBar.tsx (licenses/trame-MIT.txt).
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Bookmark, Check, ChevronDown, Play, Plus, Search, SlidersHorizontal, X } from "lucide-react";
import { getSettings, patchSettings, type BoardView, type Group, type StatusDef } from "../api";
import { StatusList } from "./StatusList";
import { applySuggestion, parseQuery, QUERY_SYNTAX, suggestQuery, type QueryValue, type Suggestion } from "../query";
import { createPortal, type HostRef } from "../reconciler";
import { Button, IconButton, MENU_LABEL, MenuRow, POPOVER_FRAME, SegToggle } from "../ui/ui";
import { clientColor } from "../components/client-color";
import { PageIcon, TagChips } from "./session-chips";
import { DEFAULT_SORT, SORT_FIELDS, type Sort, type SortKey } from "./board-model";
import { useTrackSubView } from "../app/view-usage";

const menuPanel = `absolute flex flex-col gap-1 border-chipline p-2 ${POPOVER_FRAME}`;
const menuRow = "flex min-w-0 flex-row items-center justify-between gap-2 rounded px-2 py-1.5 text-left text-xs text-ink-soft hover:bg-hover focus-visible:bg-well";

const GROUPS: { value: Group; label: string; id: string }[] = [
  { value: "none", label: "None", id: "session-group-none" },
  { value: "story", label: "User story", id: "session-group-story" },
  { value: "project", label: "Project", id: "session-group-project" },
  { value: "tag", label: "Tag", id: "session-group-tag" },
];

function ToolbarMenu({ id, label, title, className, panelClassName = "", alignRight, width, children }: {
  id: string;
  label: ReactNode;
  title?: string;
  className: (open: boolean) => string;
  panelClassName?: string;
  alignRight?: boolean;
  width: number;
  children: (close: () => void) => ReactNode;
}) {
  const trigger = useRef<HostRef>(null);
  const [anchor, setAnchor] = useState<{ left: number; top: number } | null>(null);
  const close = () => {
    setAnchor(null);
    trigger.current?.focus();
  };
  useEffect(() => {
    if (!anchor) return;
    const keydown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        close();
      }
    };
    window.addEventListener("keydown", keydown);
    return () => window.removeEventListener("keydown", keydown);
  }, [anchor]);
  return (
    <>
      <button
        id={id}
        ref={trigger}
        className={`flex shrink-0 flex-row items-center ${className(anchor !== null)}`}
        title={title}
        aria-expanded={anchor !== null}
        onClick={() => {
          if (anchor) return close();
          const rect = trigger.current?.getBoundingClientRect();
          if (rect) setAnchor({ left: Math.max(8, alignRight ? rect.right - width : rect.left), top: rect.bottom + 5 });
        }}
      >
        {label}
      </button>
      {anchor && createPortal(
        <>
          <div className="absolute inset-0" onMouseDown={close} />
          <div className={`${menuPanel} ${panelClassName}`} style={{ ...anchor, width }}>{children(close)}</div>
        </>,
      )}
    </>
  );
}

// what a value suggestion looks like elsewhere in the app: face, status dot, page icon
function Lead({ suggestion: { key, value } }: { suggestion: Suggestion }) {
  if (!value) return null;
  if (value.avatar !== undefined) {
    return value.avatar
      ? <img src={value.avatar} className="h-4 w-4 shrink-0 rounded-full" />
      : (
        <span className="flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-chipline text-[8px] font-medium text-ink">
          {value.value.split(/\s+/).map((word) => word[0]).slice(0, 2).join("").toUpperCase()}
        </span>
      );
  }
  if (key === "status") return <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: value.color ?? "#6b7280" }} />;
  if (key === "project") return <span className="w-4 shrink-0"><PageIcon icon={value.icon} glyph="◎" size={12} color={clientColor(value.value, value.color)} /></span>;
  if (key === "story") return <span className="w-4 shrink-0"><PageIcon icon={value.icon} glyph="◇" size={12} /></span>;
  return null;
}

export function QueryBox({ query, onQuery, values, queryError }: {
  query: string;
  onQuery: (query: string) => void;
  values: Record<string, QueryValue[]>;
  queryError?: string | null;
}) {
  const input = useRef<HostRef>(null);
  const [focused, setFocused] = useState(false);
  const [dismissed, setDismissed] = useState(false);
  const [active, setActive] = useState(0);
  const [caret, setCaret] = useState(query.length);
  const pendingCaret = useRef<number | null>(null);
  const suggestions = focused && !dismissed ? suggestQuery(query, Math.min(caret, query.length), values) : [];
  useEffect(() => {
    if (pendingCaret.current === null) return;
    input.current?.setSelectionRange(pendingCaret.current, pendingCaret.current);
    pendingCaret.current = null;
  }, [query]);
  const anchor = suggestions.length ? input.current?.getBoundingClientRect() : null;
  const errors = parseQuery(query).errors;
  const feedback = queryError ?? errors[0];
  const pick = (index: number) => {
    const suggestion = suggestions[index];
    if (!suggestion) return;
    const next = applySuggestion(query, suggestion);
    pendingCaret.current = next.cursor;
    setCaret(next.cursor);
    onQuery(next.query);
    setActive(0);
  };
  useEffect(() => {
    const keydown = (e: KeyboardEvent) => {
      if (e.key === "/" && !e.target && !e.ctrlKey && !e.altKey && !e.metaKey) {
        e.preventDefault();
        input.current?.focus();
      }
    };
    window.addEventListener("keydown", keydown);
    return () => window.removeEventListener("keydown", keydown);
  }, []);
  const border = feedback ? "border-blocked/60" : focused || query ? "border-copper/40 bg-panel/60" : "border-transparent bg-panel/60 hover:border-line";
  return (
    <div className="flex min-w-[240px] flex-1 flex-col gap-1">
      <div className={`flex h-7 flex-row items-center gap-2 rounded-md border px-2 ${border}`}>
        <Search size={14} strokeWidth={1.75} className="shrink-0 text-ink-muted" />
        <input
          id="session-query"
          ref={input}
          value={query}
          placeholder="status:blocked tag:p1 assigner:carlo -has:specs touched:>7d …"
          title={feedback ?? QUERY_SYNTAX}
          aria-label="Session query"
          className="h-full min-w-0 flex-1 bg-transparent font-mono text-[11.5px] text-ink placeholder:text-ink-faint"
          onSelect={(e) => setCaret((e.target as { selectionStart?: number }).selectionStart ?? query.length)}
          onChange={(e) => {
            setCaret((e.target as { selectionStart?: number }).selectionStart ?? e.target.value.length);
            onQuery(e.target.value);
            setDismissed(false);
            setActive(0);
          }}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          onKeyDown={(e) => {
            if (suggestions.length && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
              const direction = e.key === "ArrowDown" ? 1 : -1;
              e.preventDefault();
              setActive((value) => (value + direction + suggestions.length) % suggestions.length);
            } else if (suggestions.length && (e.key === "Enter" || e.key === "Tab" && !e.shiftKey)) {
              e.preventDefault();
              pick(Math.min(active, suggestions.length - 1));
            } else if (e.key === "Escape") {
              e.preventDefault();
              e.stopPropagation();
              if (suggestions.length) setDismissed(true);
              else input.current?.blur();
            }
          }}
        />
        {feedback && <span role="alert" title={feedback} className="max-w-[45%] shrink truncate text-[11px] text-blocked">{feedback}</span>}
        {query ? (
          <IconButton
            tone="close"
            className="shrink-0 px-0.5"
            aria-label="Clear session filters"
            onClick={() => {
              onQuery("");
              setActive(0);
              input.current?.focus();
            }}
          ><X size={13} strokeWidth={2} /></IconButton>
        ) : (
          <button aria-label="Focus session query" onClick={() => input.current?.focus()} className="shrink-0 rounded border border-b-2 border-chipline px-1 font-mono text-[10px] text-ink-muted">/</button>
        )}
      </div>
      {anchor && createPortal(
        <div className={menuPanel} style={{ left: anchor.left - 22, top: anchor.bottom + 5, minWidth: 220, maxWidth: 360 }}>
          {suggestions.map((suggestion, i) => (
            <div
              key={`${suggestion.label}-${i}`}
              className={`${menuRow} cursor-pointer ${active === i ? "bg-well" : ""}`}
              onMouseDown={() => pick(i)}
              onMouseEnter={() => setActive(i)}
            >
              <Lead suggestion={suggestion} />
              {suggestion.key === "tag" ? <TagChips keys={[suggestion.label]} /> : <span className="min-w-0 flex-1 truncate font-mono">{suggestion.label}</span>}
              {suggestion.hint && suggestion.hint.toLowerCase() !== suggestion.label.toLowerCase() && (
                <span className="max-w-28 truncate text-[10px] text-ink-muted">{suggestion.hint}</span>
              )}
            </div>
          ))}
        </div>,
      )}
    </div>
  );
}

const sameQuery = (a: string, b: string) => a.trim().split(/\s+/).join(" ") === b.trim().split(/\s+/).join(" ");
const row = "flex w-full flex-row items-center gap-2 rounded-md px-2 py-1.5 text-left text-[12.5px]";

// saved views in one menu: pick, save the query as a new one, delete
function ViewsMenu({ query, group, count, onView, onResumeAll }: {
  query: string;
  group: Group;
  count: (query: string) => number;
  onView: (view: BoardView) => void;
  onResumeAll: () => void;
}) {
  const [views, setViews] = useState<BoardView[]>([]);
  const [loaded, setLoaded] = useState(false);
  const [name, setName] = useState<string | null>(null);
  const [remove, setRemove] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let active = true;
    getSettings().then((settings) => {
      if (!Array.isArray(settings.boardViews)) throw new Error("Missing saved views");
      if (active) { setViews(settings.boardViews); setLoaded(true); }
    }).catch(() => { if (active) setError("Saved views could not be loaded."); });
    return () => { active = false; };
  }, []);
  const persist = async (next: BoardView[]) => {
    if (saving) return;
    setSaving(true);
    setError(null);
    try {
      const settings = await patchSettings({ boardViews: next });
      if (!Array.isArray(settings.boardViews)) throw new Error("Missing saved views");
      setViews(settings.boardViews);
      setName(null);
      setRemove(null);
    } catch {
      setError("Saved views could not be updated.");
    } finally {
      setSaving(false);
    }
  };
  const save = () => {
    const title = name?.trim();
    if (!title || !query.trim()) return;
    void persist([
      ...views.filter((view) => view.name.toLowerCase() !== title.toLowerCase()),
      { name: title, q: query.trim(), group },
    ]);
  };
  const current = views.find((view) => sameQuery(view.q, query));
  useTrackSubView(current ? `board-view:${current.name}` : null);
  return (
    <ToolbarMenu
      id="session-views"
      alignRight
      width={256}
      title={current ? `View: ${current.name}` : "Saved views"}
      className={() => `h-7 max-w-[200px] gap-1.5 rounded-md px-2 text-[12px] hover:bg-hover ${current ? "text-copper" : "text-ink-soft hover:text-ink"}`}
      panelClassName="p-1"
      label={<>
        <Bookmark size={14} strokeWidth={1.75} className="shrink-0" fill={current ? "currentColor" : "none"} />
        <span className="truncate">{current?.name ?? "Views"}</span>
        <ChevronDown size={12} strokeWidth={2} className="shrink-0 opacity-60" />
      </>}
    >
      {(close) => (
        <>
          {loaded && views.length === 0 && name === null && (
            <span className="px-2 py-1.5 text-[12px] text-ink-muted">No saved views. Type a query, then save it here.</span>
          )}
          {views.map((view) => {
            const on = view === current;
            return (
              <div key={view.name} className="group/view flex flex-row items-center rounded-md hover:bg-hover">
                <button
                  aria-pressed={on}
                  title={view.q}
                  onClick={() => { onView(view); close(); }}
                  className={`${row} min-w-0 flex-1 ${on ? "text-copper" : "text-ink-soft"}`}
                >
                  <Check size={13} strokeWidth={2} className={`shrink-0 ${on ? "" : "invisible"}`} />
                  <span className="min-w-0 flex-1 truncate">{view.name}</span>
                  <span className="text-[11px] text-ink-faint">{count(view.q)}</span>
                </button>
                <IconButton
                  tone="danger"
                  aria-label={`Delete the view ${view.name}`}
                  title="Delete this view"
                  className="mr-1 shrink-0 px-1 opacity-0 group-hover/view:opacity-100"
                  onClick={() => setRemove(view.name)}
                >
                  <X size={13} strokeWidth={2} />
                </IconButton>
              </div>
            );
          })}
          {remove && (
            <div className="flex flex-row items-center gap-1 px-2 py-1 text-xs text-ink-muted">
              <span className="min-w-0 flex-1 truncate">Delete “{remove}”?</span>
              <Button size="sm" variant="danger" disabled={saving} onClick={() => void persist(views.filter((view) => view.name !== remove))}>Delete</Button>
              <Button size="sm" disabled={saving} onClick={() => setRemove(null)}>Cancel</Button>
            </div>
          )}
          {(current && count(query) > 0 || query.trim() && !current) && <div className="my-1 h-px bg-line" />}
          {current && count(query) > 0 && (
            <MenuRow id="session-resume-all" title="Resume every card of this view, each in its own Trame terminal" onClick={() => { close(); onResumeAll(); }}>
              <Play size={13} strokeWidth={2} className="shrink-0" />
              Resume all {count(query)}
            </MenuRow>
          )}
          {query.trim() && !current && (name !== null
            ? (
              <div className="flex flex-row items-center gap-1 p-1">
                <input
                  autoFocus
                  aria-label="View name"
                  placeholder="Name this view, then Enter"
                  className="h-7 min-w-0 flex-1 rounded-md border border-copper px-2 text-[12.5px] text-ink placeholder:text-ink-faint"
                  value={name}
                  disabled={saving}
                  onChange={(event) => setName(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key !== "Enter" && event.key !== "Escape") return;
                    event.preventDefault();
                    event.stopPropagation();
                    if (event.key === "Enter") save();
                    else setName(null);
                  }}
                />
                <Button size="sm" disabled={saving || !name.trim()} onClick={save}>Save</Button>
              </div>
            )
            : (
              <MenuRow id="session-save-view" onClick={() => setName("")}>
                <Plus size={13} strokeWidth={2} className="shrink-0" />
                Save this query as a view
              </MenuRow>
            ))}
          {error && <span className="px-2 py-1 text-xs text-ink-muted">{error}</span>}
        </>
      )}
    </ToolbarMenu>
  );
}

// the sort fields in order, each reversible and removable, plus the ones still free to add
function SessionSort({ sort, onChange }: { sort: Sort[]; onChange: (sort: Sort[]) => void }) {
  const [adding, setAdding] = useState(false);
  const available = (Object.keys(SORT_FIELDS) as SortKey[]).filter((key) => !sort.some((item) => item.key === key));
  const chip = "flex flex-row items-center gap-1 rounded-md border border-line px-2 py-1 text-[11.5px] text-ink-muted";
  const small = "px-0.5 text-ink-muted/70 hover:text-ink";
  return (
    <div aria-label="Session sorting" className="flex flex-row flex-wrap items-center gap-1.5">
      {sort.map(({ key, dir }, index) => (
        <div key={key} className={chip}>
          <span>{index + 1}. {SORT_FIELDS[key]}</span>
          {index > 0 && (
            <IconButton className={small} aria-label={`Move ${SORT_FIELDS[key]} sort earlier`} onClick={() => {
              const next = [...sort];
              [next[index - 1], next[index]] = [next[index], next[index - 1]];
              onChange(next);
            }}>←</IconButton>
          )}
          <IconButton className={small} aria-label={`Reverse ${SORT_FIELDS[key]} sort`}
            onClick={() => onChange(sort.map((item) => item.key === key ? { ...item, dir: item.dir === 1 ? -1 : 1 } : item))}>
            {dir === 1 ? "↑" : "↓"}
          </IconButton>
          <IconButton className={small} aria-label={`Remove ${SORT_FIELDS[key]} sort`} onClick={() => onChange(sort.filter((item) => item.key !== key))}>×</IconButton>
        </div>
      ))}
      {available.length > 0 && (
        <button
          id="session-sort-add"
          aria-expanded={adding}
          className="flex flex-row items-center gap-1 rounded-md px-1.5 py-1 text-[11.5px] text-ink-muted hover:text-ink"
          onClick={() => setAdding((on) => !on)}
        >
          + Add sort…
          <ChevronDown size={11} strokeWidth={2} className="shrink-0 opacity-60" />
        </button>
      )}
      {adding && available.map((key) => (
        <button
          key={key}
          className="rounded-md border border-dashed border-chipline px-2 py-1 text-[11.5px] text-ink-soft hover:bg-hover"
          onClick={() => { onChange([...sort, { key, dir: key === "touched" ? -1 : 1 }]); setAdding(false); }}
        >
          {SORT_FIELDS[key]}
        </button>
      ))}
    </div>
  );
}

function Toggle({ id, on, label, hint, onChange }: { id: string; on: boolean; label: string; hint: string; onChange: () => void }) {
  return (
    <button id={id} role="switch" aria-checked={on} onClick={onChange} className="flex w-full flex-row items-center gap-2 py-1 text-left">
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="text-[12.5px] text-ink-soft">{label}</span>
        <span className="text-[11px] text-ink-muted">{hint}</span>
      </span>
      <span className={`relative h-4 w-7 shrink-0 rounded-full ${on ? "bg-copper" : "bg-chipline"}`}>
        <span className={`absolute top-0.5 h-3 w-3 rounded-full ${on ? "left-3.5 bg-copper-ink" : "left-0.5 bg-ink-muted"}`} />
      </span>
    </button>
  );
}

// the board's display settings in one menu: grouping, density, columns and sort; a dot when any differs from its default
function DisplayMenu({ list, group, onGroup, compact, onCompact, hideEmpty, onHideEmpty, sort, onSort, statuses, onStatusesChanged }: {
  list: boolean;
  group: Group;
  onGroup: (group: Group) => void;
  compact: boolean;
  onCompact: () => void;
  hideEmpty: boolean;
  onHideEmpty: () => void;
  sort: Sort[];
  onSort: (sort: Sort[]) => void;
  statuses: StatusDef[];
  onStatusesChanged: () => void;
}) {
  const sorted = JSON.stringify(sort) !== JSON.stringify(DEFAULT_SORT);
  const changed = sorted || (!list && (group !== "none" || compact || hideEmpty));
  return (
    <ToolbarMenu
      id="session-display"
      alignRight
      width={300}
      title="Group, density, columns and sort"
      className={(open) => `h-7 gap-1.5 rounded-md border border-chipline px-2.5 text-[12px] ${open ? "bg-panel text-ink" : "text-ink-soft hover:bg-hover hover:text-ink"}`}
      panelClassName="gap-3 p-3"
      label={<>
        <SlidersHorizontal size={14} strokeWidth={1.75} />
        Display
        {changed && <span className="h-1.5 w-1.5 rounded-full bg-copper" aria-label="changed" />}
      </>}
    >
      {(close) => (
        <>
          {!list && (
            <>
              <div className="flex flex-col gap-1.5">
                <span className={MENU_LABEL}>GROUP BY</span>
                <SegToggle fill size="md" options={GROUPS} value={group} onChange={onGroup} />
              </div>
              <div className="flex flex-col">
                <Toggle id="session-compact" on={compact} label="Compact" hint="One line per card" onChange={onCompact} />
                <Toggle id="session-hide-empty" on={hideEmpty} label="Hide empty statuses" hint="Columns with no card" onChange={onHideEmpty} />
              </div>
            </>
          )}
          <div className="flex flex-col gap-1.5">
            <div className="flex flex-row items-center">
              <span className={`flex-1 ${MENU_LABEL}`}>SORT</span>
              {sorted && <Button variant="link" onClick={() => onSort(DEFAULT_SORT)}>Reset</Button>}
            </div>
            <SessionSort sort={sort} onChange={onSort} />
          </div>
          {!list && <StatusList statuses={statuses} onChanged={onStatusesChanged} />}
        </>
      )}
    </ToolbarMenu>
  );
}

export function SessionBar({ query, onQuery, values, queryError, sort, onSort, group, onGroup, compact, onCompact, hideEmpty, onHideEmpty, list = false, statuses, onStatusesChanged, onView, onResumeAll, count }: {
  query: string;
  onQuery: (query: string) => void;
  values: Record<string, QueryValue[]>;
  queryError: string | null;
  sort: Sort[];
  onSort: (sort: Sort[]) => void;
  group: Group;
  onGroup: (group: Group) => void;
  compact: boolean;
  onCompact: () => void;
  hideEmpty: boolean;
  onHideEmpty: () => void;
  list?: boolean;
  statuses: StatusDef[];
  onStatusesChanged: () => void;
  onView: (view: BoardView) => void;
  onResumeAll: () => void;
  count: (query: string) => number;
}) {
  return (
    <div className="flex shrink-0 flex-row items-center gap-2 border-b border-line bg-canvas px-6 pb-3">
      <QueryBox query={query} onQuery={onQuery} values={values} queryError={queryError} />
      <ViewsMenu query={query} group={group} onView={onView} onResumeAll={onResumeAll} count={count} />
      <DisplayMenu list={list} group={group} onGroup={onGroup} compact={compact} onCompact={onCompact} hideEmpty={hideEmpty}
        onHideEmpty={onHideEmpty} sort={sort} onSort={onSort} statuses={statuses} onStatusesChanged={onStatusesChanged} />
    </div>
  );
}
