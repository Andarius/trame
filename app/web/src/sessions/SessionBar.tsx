import { type ReactNode, useEffect, useRef, useState } from "react";
import { applySuggestion, parseQuery, QUERY_SYNTAX, type QueryValue, type Suggestion, suggestQuery } from "../query";
import { Bookmark, Check, ChevronDown, Play, Plus, Search, X } from "lucide-react";
import { appConfirm, clientColor, EntityIcon, IconButton, pageGlyph, Popover, StatusDot, TagChips } from "../ui/ui";
import { type BoardView, deleteView, type Group, sameQuery, saveView, useBoardViews } from "./views";

// the gh-style query box; "/" focuses it
export function QueryBox(
  {
    query, onQuery, onClear, values = {},
  }: {
    query: string;
    onQuery: (q: string) => void;
    onClear: () => void;
    /** values proposed after `key:` (queryValues) */
    values?: Record<string, QueryValue[]>;
  },
) {
  const input = useRef<HTMLInputElement>(null);
  // completion: caret position, highlighted row, and whether Escape closed the list for this edit
  const [caret, setCaret] = useState<number | null>(null);
  const [at, setAt] = useState(0);
  const [closed, setClosed] = useState(false);
  const suggestions = caret === null || closed ? [] : suggestQuery(query, caret, values);
  const syncCaret = () => {
    const el = input.current;
    setCaret(el && el === document.activeElement ? el.selectionStart : null);
  };
  const accept = (i: number) => {
    const next = applySuggestion(query, suggestions[i]);
    onQuery(next.query);
    setCaret(next.cursor);
    setAt(0);
    requestAnimationFrame(() => input.current?.setSelectionRange(next.cursor, next.cursor));
  };
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement;
      if (e.key !== "/" || t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)) return;
      e.preventDefault();
      input.current?.focus();
    };
    document.addEventListener("keydown", k);
    return () => document.removeEventListener("keydown", k);
  }, []);
  const { errors } = parseQuery(query);
  const active = query.trim();
  return (
    <div
      onClick={() => input.current?.focus()}
      className={`relative flex h-7 min-w-[240px] flex-1 cursor-text items-center gap-2 rounded-md border px-2 focus-within:bg-panel ${
        errors.length
          ? "border-blocked/60"
          : active
          ? "border-copper/40 bg-panel/60"
          : "border-transparent bg-panel/60 hover:border-line focus-within:border-chipline"
      }`}
    >
      <Search size={14} strokeWidth={1.75} className="shrink-0 text-ink-muted" aria-hidden="true" />
      <input
        ref={input}
        value={query}
        aria-label="Session query"
        placeholder="status:blocked tag:p1 assigner:carlo -has:specs touched:>7d …"
        title={errors.length ? errors.join("\n") : QUERY_SYNTAX}
        spellCheck={false}
        className="min-w-[120px] flex-1 bg-transparent py-0.5 font-mono text-[11.5px] text-ink outline-none placeholder:text-ink-faint"
        onChange={(e) => {
          onQuery(e.target.value);
          setCaret(e.target.selectionStart);
          setClosed(false);
          setAt(0);
        }}
        onSelect={syncCaret}
        onFocus={syncCaret}
        onBlur={() => setCaret(null)}
        onKeyDown={(e) => {
          if (suggestions.length) {
            const move = { ArrowDown: 1, ArrowUp: -1 }[e.key];
            if (move) {
              e.preventDefault();
              setAt((at + move + suggestions.length) % suggestions.length);
              return;
            }
            if (e.key === "Enter" || e.key === "Tab") {
              e.preventDefault();
              accept(Math.min(at, suggestions.length - 1));
              return;
            }
            if (e.key === "Escape") {
              setClosed(true);
              return;
            }
          }
          if (e.key === "Escape") e.currentTarget.blur();
        }}
      />
      {errors.length > 0 && (
        <span role="alert" title={errors.join("\n")} className="max-w-[45%] shrink truncate text-[11px] text-blocked">{errors[0]}</span>
      )}
      {active
        ? (
          <IconButton tone="close" title="Clear all filters"
            onClick={onClear}
            className="shrink-0 px-0.5"
          >
            <X size={13} strokeWidth={2} />
          </IconButton>
        )
        : <span className="shrink-0 rounded border border-b-2 border-chipline px-1 font-mono text-[10px] text-ink-muted">/</span>}
      {suggestions.length > 0 && (
        <div role="listbox" aria-label="Query suggestions"
          className="absolute left-0 top-full z-40 mt-1 min-w-[220px] max-w-[360px] rounded-lg border border-chipline bg-panel-modal p-1.5 shadow-2xl shadow-black/60">
          {suggestions.map((sg, i) => (
            <div key={sg.label} role="option" aria-selected={i === at}
              onMouseDown={(e) => {
                e.preventDefault(); // keep focus in the input
                accept(i);
              }}
              onMouseEnter={() => setAt(i)}
              className={`flex cursor-pointer items-center gap-2 rounded-md px-2 py-1 text-xs ${i === at ? "bg-panel" : ""}`}
            >
              <Lead sg={sg} />
              {sg.key === "tag" ? <TagChips keys={[sg.label]} /> : <span className="truncate font-mono text-ink">{sg.label}</span>}
              {sg.hint && sg.hint.toLowerCase() !== sg.label.toLowerCase() && (
                <span className="ml-auto shrink-0 truncate text-[10.5px] text-ink-muted">{sg.hint}</span>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

// a person's picture, else their initials
function Face({ name, avatar }: { name: string; avatar: string | null }) {
  return avatar
    ? <img src={avatar} alt="" className="size-4 shrink-0 rounded-full object-cover" />
    : (
      <span className="flex size-4 shrink-0 items-center justify-center rounded-full bg-chipline text-[8px] font-medium text-ink">
        {name.split(/\s+/).map((w) => w[0]).slice(0, 2).join("").toUpperCase()}
      </span>
    );
}

// what a value suggestion looks like elsewhere in the app: face, status dot, page icon
function Lead({ sg: { key, value: v } }: { sg: Suggestion }) {
  if (!v) return null;
  if (v.avatar !== undefined) return <Face name={v.value} avatar={v.avatar} />;
  if (key === "status") return <StatusDot status={v.value} />;
  if (key === "project") {
    return (
      <span className="w-4 shrink-0 text-center text-[11px]" style={{ color: clientColor(v.value, v.color) }}>
        <EntityIcon icon={v.icon} fallback={pageGlyph("project")} size={14} />
      </span>
    );
  }
  if (key === "story") {
    return (
      <span className="w-4 shrink-0 text-center text-[11px] text-ink-muted">
        <EntityIcon icon={v.icon} fallback={pageGlyph("story")} size={14} />
      </span>
    );
  }
  return null;
}

// saved views in one menu: pick, resume all of the active one, save the query as a new one
function ViewsMenu(
  { query, group, onView, count, onResumeAll }: {
    query: string;
    group: Group;
    onView: (v: BoardView) => void;
    count: (q: string) => number;
    onResumeAll: () => void;
  },
) {
  const views = useBoardViews();
  const [open, setOpen] = useState(false);
  const [naming, setNaming] = useState(false);
  const current = views.find((v) => sameQuery(v.q, query));
  const add = (raw: string) => {
    const name = raw.trim();
    setNaming(false);
    if (name && query.trim()) saveView({ name, q: query.trim(), group });
  };
  const row = "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[12.5px]";
  return (
    <div className="relative shrink-0">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        title={current ? `View: ${current.name}` : "Saved views"}
        className={`flex h-7 max-w-[200px] items-center gap-1.5 rounded-md px-2 text-[12px] hover:bg-hover ${
          current ? "text-copper" : "text-ink-soft hover:text-ink"
        }`}
      >
        <Bookmark size={14} strokeWidth={1.75} className="shrink-0" fill={current ? "currentColor" : "none"} />
        <span className="truncate">{current?.name ?? "Views"}</span>
        <ChevronDown size={12} strokeWidth={2} className="shrink-0 opacity-60" />
      </button>
      {open && (
        <Popover onClose={() => setOpen(false)} className="flex w-64 flex-col p-1" style={{ left: "auto", right: 0 }}>
          {views.length === 0 && !naming && (
            <p className="px-2 py-1.5 text-[12px] text-ink-muted">No saved views. Type a query, then save it here.</p>
          )}
          {views.map((v) => {
            const on = v === current;
            return (
              <div key={v.name} className="group/view flex items-center rounded-md hover:bg-hover">
                <button
                  type="button"
                  aria-pressed={on}
                  title={v.q}
                  onClick={() => {
                    onView(v);
                    setOpen(false);
                  }}
                  className={`${row} min-w-0 flex-1 ${on ? "text-copper" : "text-ink-soft"}`}
                >
                  <Check size={13} strokeWidth={2} className={`shrink-0 ${on ? "" : "invisible"}`} />
                  <span className="truncate">{v.name}</span>
                  <span className="ml-auto text-[11px] text-ink-faint">{count(v.q)}</span>
                </button>
                <IconButton
                  tone="danger"
                  aria-label={`Delete the view ${v.name}`}
                  className="mr-1 shrink-0 px-1 opacity-0 group-hover/view:opacity-100"
                  onClick={() =>
                    appConfirm(`Delete the view "${v.name}"?`).then((ok) => {
                      if (ok) deleteView(v.name);
                    })}
                >
                  <X size={13} strokeWidth={2} />
                </IconButton>
              </div>
            );
          })}
          {(current && count(query) > 0 || query.trim() && !current) && <div className="my-1 h-px bg-line" />}
          {current && count(query) > 0 && (
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                onResumeAll();
              }}
              title="Resume every card of this view, each in its own Trame terminal"
              className={`${row} text-ink-soft hover:bg-hover hover:text-copper`}
            >
              <Play size={13} strokeWidth={2} className="shrink-0" />
              Resume all {count(query)}
            </button>
          )}
          {query.trim() && !current && (naming
            ? (
              <input
                autoFocus
                aria-label="View name"
                placeholder="Name this view, then Enter"
                onKeyDown={(e) => {
                  if (e.key !== "Enter" && e.key !== "Escape") return;
                  const name = e.key === "Enter" ? e.currentTarget.value : "";
                  e.currentTarget.value = ""; // the unmount blur then saves nothing twice
                  add(name);
                }}
                onBlur={(e) => add(e.currentTarget.value)}
                className="m-1 rounded-md border border-copper bg-transparent px-2 py-1 text-[12.5px] text-ink outline-none"
              />
            )
            : (
              <button type="button" onClick={() => setNaming(true)} className={`${row} text-ink-soft hover:bg-hover hover:text-ink`}>
                <Plus size={13} strokeWidth={2} className="shrink-0" />
                Save this query as a view
              </button>
            ))}
        </Popover>
      )}
    </div>
  );
}

export function SessionBar(
  props: {
    query: string;
    onQuery: (q: string) => void;
    onClear: () => void;
    values?: Record<string, QueryValue[]>;
    group: Group;
    onView: (v: BoardView) => void;
    count: (q: string) => number;
    onResumeAll: () => void;
    children?: ReactNode;
  },
) {
  return (
    <div className="flex items-center gap-2">
      <QueryBox {...props} />
      <ViewsMenu
        query={props.query}
        group={props.group}
        onView={props.onView}
        count={props.count}
        onResumeAll={props.onResumeAll}
      />
      {props.children}
    </div>
  );
}
