import { Fragment, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { AgentIcon } from "../agents/agents";
import { search, type SearchHit } from "../api";
import { revealTerminal, sessionLabel, useTermDock, useTermSessions } from "../term/term-api";
import { clientColor, EntityIcon, pageGlyph, STATUS, timeAgo } from "../ui/ui";

type Scope = "all" | "term" | "session" | "page" | "project" | "database";
const SCOPES: readonly { key: Scope; label: string }[] = [
  { key: "all", label: "All" },
  { key: "term", label: "Terminals" },
  { key: "session", label: "Sessions" },
  { key: "page", label: "Pages" },
  { key: "project", label: "Projects" },
  { key: "database", label: "DBs" },
];

type TermHit = { id: string; title: string; sub: string; agent: string | null; state: "working" | "waiting" | null };
const home = (cwd: string) => cwd.replace(/^\/(home|Users)\/[^/]+/, "~");

const rankText = (title: string, sub: string, q: string) => {
  const ql = q.trim().toLowerCase();
  if (!ql) return 0;
  const pos = title.toLowerCase().indexOf(ql);
  if (pos === 0) return 0;
  if (pos > 0) return /[^a-z0-9]/i.test(title[pos - 1] ?? "") ? 1 : 2;
  return sub.toLowerCase().includes(ql) ? 3 : 4;
};

// open shells whose name, agent session or folder contains every word of `q`, prefix matches first
const matchTerms = (all: TermHit[], q: string) => {
  const trimmed = q.trim();
  const words = trimmed.toLowerCase().split(/\s+/).filter(Boolean);
  const hits = all.filter((t) => words.every((w) => `${t.title} ${t.sub}`.toLowerCase().includes(w)));
  return trimmed ? hits.sort((a, b) => rankText(a.title, a.sub, trimmed) - rankText(b.title, b.sub, trimmed)) : hits;
};

function Highlight({ text, query }: { text: string; query: string }) {
  const cleaned = query.trim();
  if (!cleaned || !text) return <>{text}</>;
  const words = [...new Set(cleaned.split(/\s+/).filter(Boolean))].sort((a, b) => b.length - a.length);
  if (!words.length) return <>{text}</>;
  const re = new RegExp(`(${words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`, "ig");
  const parts = text.split(re).filter(Boolean);
  return (
    <>
      {parts.map((p, i) =>
        words.some((w) => w.toLowerCase() === p.toLowerCase()) ? (
          <mark key={i} className="rounded-[2px] bg-copper/20 px-[1px] text-copper">
            {p}
          </mark>
        ) : (
          <Fragment key={i}>{p}</Fragment>
        ),
      )}
    </>
  );
}

type Row = {
  key: string;
  scope: Exclude<Scope, "all">;
  tier: "live" | "title" | "body" | "recent";
  title: string;
  sub: string;
  excerpt: string;
  project: string;
  kindLabel: string;
  stateLabel?: string;
  stateColor?: string;
  at: string;
  icon: ReactNode;
  open: () => void;
};

// Quick-find (Ctrl+P): tiered relevance (live terminals, title matches, collapsible content
// matches) with a Tab-cyclable scope rail. Empty query = recently touched.
export function Palette(
  { onClose, onPick, terminals = false }: {
    onClose: () => void;
    onPick: (hit: SearchHit) => void;
    terminals?: boolean;
  },
) {
  const [q, setQ] = useState("");
  const [scope, setScope] = useState<Scope>(terminals ? "term" : "all");
  const [showBody, setShowBody] = useState(true);
  const [found, setFound] = useState<SearchHit[]>([]);
  const { terms } = useTermDock();
  const sessions = useTermSessions();
  const allTerms = useMemo(() =>
    Object.values(terms).filter((t) => !t.exited).map((t): TermHit => {
      const s = sessions.find((x) => x.term === t.id);
      const label = s ? sessionLabel(s) : t.title;
      // a shell's default title is its folder's name, already in the path
      const extra = label !== t.title && t.title !== t.cwd.split("/").at(-1);
      const state = s?.waiting ? "waiting" : s?.busy ? "working" : null;
      return { id: t.id, title: label, sub: extra ? `${t.title} · ${home(t.cwd)}` : home(t.cwd), agent: s?.agent ?? null, state };
    }), [terms, sessions]);

  const [sel, setSel] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const rowRefs = useRef<Map<number, HTMLButtonElement>>(new Map());
  const seq = useRef(0);
  const trimmed = q.trim();
  const effectiveScope: Scope = terminals ? "term" : scope;

  useEffect(() => inputRef.current?.focus(), []);

  // debounced fetch; seq guards against out-of-order responses
  useEffect(() => {
    if (terminals) return;
    const id = ++seq.current;
    const t = setTimeout(() => {
      search(q).then((r) => {
        if (seq.current === id && Array.isArray(r)) setFound(r);
      }).catch(() => {});
    }, q ? 120 : 0);
    return () => clearTimeout(t);
  }, [q, terminals]);
  useEffect(() => setSel(0), [q, scope]);

  const glyph = (h: SearchHit) => {
    if (h.kind === "session") {
      return (
        <span
          className="h-2 w-2 shrink-0 rounded-full"
          style={{ background: STATUS[h.meta as keyof typeof STATUS]?.color ?? "#6b7280" }}
        />
      );
    }
    if (h.kind === "client") {
      return (
        <span
          className="h-2 w-2 shrink-0 rounded-full"
          style={{ background: clientColor(h.title, h.color || null) }}
        />
      );
    }
    return (
      <span className="w-4 shrink-0 text-center text-[13px] leading-none text-ink-soft">
        <EntityIcon
          icon={h.icon || null}
          fallback={h.kind === "database" ? "⌗" : pageGlyph(h.meta === "story" ? "story" : "page", h.mark_role)}
        />
      </span>
    );
  };

  const allRows = useMemo((): Row[] => {
    const showTerms = terminals || !!trimmed || effectiveScope === "term";
    const termRows: Row[] = (showTerms ? matchTerms(allTerms, q) : []).map((t) => ({
      key: `term:${t.id}`,
      scope: "term",
      tier: "live",
      title: t.title,
      sub: t.sub,
      excerpt: "",
      project: "",
      kindLabel: "terminal",
      stateLabel: t.state ?? undefined,
      stateColor: t.state === "waiting" ? "#e3c567" : t.state === "working" ? "#7bd88f" : undefined,
      at: "live",
      icon: (
        <span className="flex w-4 shrink-0 justify-center text-[12px] text-ink-soft">
          {t.agent ? <AgentIcon a={{ harness: t.agent, icon: null }} /> : "›_"}
        </span>
      ),
      open: () => {
        onClose();
        void revealTerminal(t.id);
      },
    }));

    const searchRows: Row[] = (terminals ? [] : found).map((h) => {
      const contentHit = !!trimmed && (h.match_in === "body" || h.match_in === "sub");
      const stColor = h.kind === "session" ? (STATUS[h.meta as keyof typeof STATUS]?.color ?? "#6b7280") : undefined;
      return {
        key: `${h.kind}:${h.id}`,
        scope: h.kind === "client" ? "project" : h.kind,
        tier: !trimmed ? "recent" : contentHit ? "body" : "title",
        title: h.title || "Untitled",
        sub: contentHit ? "" : h.sub,
        excerpt: contentHit ? (h.excerpt || h.sub) : "",
        project: h.project ?? "",
        kindLabel: h.kind === "client" ? "project" : h.meta,
        stateLabel: h.kind === "session" ? h.meta : undefined,
        stateColor: stColor,
        at: timeAgo(h.at),
        icon: glyph(h),
        open: () => onPick(h),
      };
    });

    return [...termRows, ...searchRows];
  }, [allTerms, found, q, trimmed, terminals, effectiveScope, onClose, onPick]);

  const counts = useMemo(() => {
    const map: Record<Scope, number> = { all: allRows.length, term: 0, session: 0, page: 0, project: 0, database: 0 };
    for (const r of allRows) map[r.scope]++;
    if (!map.term && !terminals && !trimmed) map.term = allTerms.length;
    return map;
  }, [allRows, allTerms.length, terminals, trimmed]);

  const groups = useMemo(() => {
    const visible = effectiveScope === "all" ? allRows : allRows.filter((r) => r.scope === effectiveScope);
    if (terminals || effectiveScope === "term") {
      return visible.length ? [{ id: "live", label: "Live terminals", rows: visible, collapsible: false }] : [];
    }
    if (!trimmed) {
      return visible.length ? [{ id: "recent", label: "Recently touched", rows: visible, collapsible: false }] : [];
    }
    return [
      { id: "live", label: "Live terminals", rows: visible.filter((r) => r.tier === "live"), collapsible: false },
      { id: "title", label: "Title matches", rows: visible.filter((r) => r.tier === "title"), collapsible: false },
      { id: "body", label: "Matched in content", rows: visible.filter((r) => r.tier === "body"), collapsible: true },
    ].filter((g) => g.rows.length > 0);
  }, [allRows, effectiveScope, terminals, trimmed]);

  const flat = useMemo(
    () => groups.flatMap((g) => (g.collapsible && !showBody ? [] : g.rows)),
    [groups, showBody],
  );
  const safeSel = flat.length ? Math.min(sel, flat.length - 1) : 0;

  const move = (dir: -1 | 1) =>
    setSel((s) => {
      const n = flat.length ? (s + dir + flat.length) % flat.length : 0;
      rowRefs.current.get(n)?.scrollIntoView({ block: "nearest" });
      return n;
    });

  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") onClose();
    else if (e.key === "ArrowDown") { e.preventDefault(); move(1); }
    else if (e.key === "ArrowUp") { e.preventDefault(); move(-1); }
    else if (e.key === "Tab" && !terminals) {
      e.preventDefault();
      const idx = SCOPES.findIndex((s) => s.key === scope);
      setScope(SCOPES[(idx + (e.shiftKey ? -1 : 1) + SCOPES.length) % SCOPES.length].key);
    } else if (e.key === "Enter" && flat[safeSel]) {
      e.preventDefault();
      flat[safeSel].open();
    }
  };

  let cursor = 0;
  rowRefs.current.clear();

  return (
    <div className="fixed inset-0 z-[70] flex items-start justify-center bg-black/45 pt-[11vh]" onClick={onClose}>
      <div
        className="flex max-h-[68vh] w-[660px] max-w-[94vw] flex-col overflow-hidden rounded-xl border border-overlay-border bg-panel-modal shadow-2xl shadow-black/60"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="flex items-center gap-2.5 border-b border-line-soft px-4 py-3">
          <svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" className="shrink-0 text-copper" aria-hidden="true">
            <circle cx="7" cy="7" r="4.8" />
            <path d="M10.7 10.7 14 14" strokeLinecap="round" />
          </svg>
          <input
            ref={inputRef}
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={onKey}
            placeholder={terminals ? "Jump to a terminal…" : "Search terminals, sessions, pages, projects…"}
            className="min-w-0 flex-1 bg-transparent text-[13.5px] text-ink outline-none placeholder:text-ink-faint"
          />
          <span className="shrink-0 rounded border border-line bg-panel px-1.5 py-0.5 font-mono text-[10px] text-ink-muted">
            {terminals ? "Ctrl+Shift+P" : "Ctrl+P"}
          </span>
        </div>

        {!terminals && (
          <div className="flex items-center gap-1 overflow-x-auto border-b border-line-soft bg-canvas/30 px-3 py-1.5">
            {SCOPES.map(({ key, label }) => {
              const on = effectiveScope === key;
              return (
                <button
                  key={key}
                  type="button"
                  onClick={() => {
                    setScope(key);
                    inputRef.current?.focus();
                  }}
                  className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-md border px-2 py-[3px] text-[11.5px] font-medium ${
                    on
                      ? "border-copper/55 bg-copper/10 text-copper"
                      : "border-transparent text-ink-muted hover:bg-hover hover:text-ink-soft"
                  }`}
                >
                  <span>{label}</span>
                  <span className={`text-[10px] ${on ? "text-copper/85" : "text-ink-faint"}`}>{counts[key]}</span>
                </button>
              );
            })}
          </div>
        )}

        <div className="flex-1 overflow-y-auto p-1.5">
          {groups.map((g) => {
            const collapsed = g.collapsible && !showBody;
            return (
              <div key={g.id}>
                <div className="flex items-center justify-between px-2.5 pb-1 pt-2">
                  <span className="text-[10px] font-medium uppercase tracking-[0.8px] text-ink-faint">
                    {g.label} · {g.rows.length}
                  </span>
                  {g.collapsible && (
                    <button
                      type="button"
                      onClick={() => setShowBody((v) => !v)}
                      className="text-[10px] font-medium uppercase tracking-[0.8px] text-ink-muted hover:text-copper"
                    >
                      {showBody ? "Hide ▾" : "Show ▸"}
                    </button>
                  )}
                </div>
                {!collapsed &&
                  g.rows.map((h) => {
                    const i = cursor++;
                    const isSel = i === safeSel;
                    return (
                      <button
                        key={h.key}
                        type="button"
                        ref={(el) => {
                          if (el) rowRefs.current.set(i, el);
                        }}
                        className={`flex w-full items-start gap-2.5 rounded-[7px] border px-2.5 py-[7px] text-left ${
                          isSel ? "border-copper/40 bg-active-row" : "border-transparent hover:bg-hover"
                        }`}
                        onMouseMove={() => setSel(i)}
                        onClick={h.open}
                      >
                        <span className="mt-[2px] flex w-[18px] shrink-0 items-center justify-center">{h.icon}</span>
                        <span className="min-w-0 flex-1">
                          <span className="flex min-w-0 items-center gap-1.5">
                            <span className="truncate text-[13px] text-ink">
                              <Highlight text={h.title} query={q} />
                            </span>
                            {h.project && (
                              <span className="shrink-0 whitespace-nowrap rounded border border-line bg-panel px-1.5 py-px text-[10px] text-ink-muted">
                                {h.project}
                              </span>
                            )}
                          </span>
                          {h.sub && (
                            <span className="mt-0.5 block truncate text-[11.5px] text-ink-muted">
                              <Highlight text={h.sub} query={q} />
                            </span>
                          )}
                          {h.excerpt && (
                            <span className="mt-1 block truncate border-l-2 border-line pl-2 text-[11.5px] text-ink-soft">
                              <Highlight text={h.excerpt} query={q} />
                            </span>
                          )}
                        </span>
                        <span className="mt-[2px] flex shrink-0 items-center gap-2">
                          {h.stateLabel ? (
                            <span className="inline-flex items-center gap-1 text-[10.5px]" style={{ color: h.stateColor }}>
                              <span className="h-[6px] w-[6px] shrink-0 rounded-full" style={{ background: h.stateColor }} />
                              {h.stateLabel}
                            </span>
                          ) : (
                            <span className="text-[10.5px] text-ink-muted">{h.kindLabel}</span>
                          )}
                          <span className="w-12 text-right text-[10.5px] text-ink-faint">{h.at}</span>
                        </span>
                      </button>
                    );
                  })}
              </div>
            );
          })}
          {!flat.length && (
            <p className="px-3 py-6 text-center text-[12px] text-ink-muted">
              {trimmed
                ? `No matches for “${trimmed}”`
                : terminals || effectiveScope === "term"
                  ? "No open terminals"
                  : "Recently touched"}
            </p>
          )}
        </div>

        <div className="flex items-center justify-between border-t border-line-soft bg-canvas/25 px-3.5 py-2 text-[10.5px] text-ink-faint">
          <div className="flex items-center gap-3">
            <span><kbd className="mr-1 rounded border border-line bg-panel px-1 py-px font-mono text-[10px] text-ink-soft">↑↓</kbd>navigate</span>
            {!terminals && (
              <span><kbd className="mr-1 rounded border border-line bg-panel px-1 py-px font-mono text-[10px] text-ink-soft">Tab</kbd>scope</span>
            )}
            <span><kbd className="mr-1 rounded border border-line bg-panel px-1 py-px font-mono text-[10px] text-ink-soft">↵</kbd>open</span>
            <span><kbd className="mr-1 rounded border border-line bg-panel px-1 py-px font-mono text-[10px] text-ink-soft">Esc</kbd>close</span>
          </div>
          <span>
            {trimmed
              ? `${flat.length} ${flat.length === 1 ? "result" : "results"} · ranked by title then recency`
              : `${flat.length} recent`}
          </span>
        </div>
      </div>
    </div>
  );
}
