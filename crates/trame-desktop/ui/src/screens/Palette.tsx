// Adapted from Trame app/web/src/app/Palette.tsx (licenses/trame-MIT.txt).
import { Search } from "lucide-react";
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { type Project, type SearchHit, type StatusDef, search } from "../api";
import { clientColor } from "../components/client-color";
import { createPortal, type HostRef } from "../reconciler";
import { AgentIcon } from "../term/controls";
import { sessionLabel, useTermDock, useTermSessions } from "../term/term-api";
import { EntityIcon, pageGlyph, timeAgo } from "./controls";
import {
  hitScope,
  isContentMatch,
  matchingCommands,
  matchTerms,
  nextScope,
  PALETTE_SCOPES,
  type PaletteScope,
  splitHighlight,
  type TermHit,
} from "./palette-match";

const home = (cwd: string) => cwd.replace(/^\/(home|Users)\/[^/]+/, "~");

type Row = {
  key: string;
  scope: Exclude<PaletteScope, "all">;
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

function Highlight({ text, query, className = "" }: { text: string; query: string; className?: string }) {
  const parts = useMemo(() => splitHighlight(text, query), [text, query]);
  if (!query.trim() || !parts.some((p) => p.hit)) {
    return <span className={`truncate ${className}`}>{text}</span>;
  }
  const last = parts.length - 1;
  return (
    <div className={`flex min-w-0 flex-row items-center overflow-hidden ${className}`}>
      {parts.map((p, i) =>
        p.hit ? (
          <span key={i} className="shrink-0 whitespace-pre rounded-[2px] bg-copper/20 px-[1px] text-copper">
            {p.text}
          </span>
        ) : (
          <span key={i} className={i === last ? "min-w-0 truncate whitespace-pre" : "shrink-0 whitespace-pre"}>
            {p.text}
          </span>
        ),
      )}
    </div>
  );
}

function Kbd({ children }: { children: string }) {
  return (
    <span className="rounded border border-line bg-panel px-1 py-px font-mono text-[10px] text-ink-soft">
      {children}
    </span>
  );
}

export function Palette({
  onClose,
  onRoute,
  onOpen,
  onTerminal,
  statuses,
  projects = [],
  terminals = false,
}: {
  onClose: () => void;
  onRoute: (route: string) => void;
  onOpen: (id: string) => void;
  onTerminal: (id: string) => void;
  statuses: StatusDef[];
  projects?: Project[];
  terminals?: boolean;
}) {
  const { terms } = useTermDock();
  const sessions = useTermSessions();
  const projectNames = useMemo(() => new Map(projects.map((p) => [p.id, p.name])), [projects]);
  const allTerms = useMemo(
    () =>
      Object.values(terms)
        .filter((t) => !t.exited)
        .map((t): TermHit => {
          const session = sessions.find((x) => x.term === t.id);
          const label = session ? sessionLabel(session) : t.title;
          // a shell's default title is its folder's name, already in the path
          const extra = label !== t.title && t.title !== t.cwd.split("/").at(-1);
          const state = session?.waiting ? "waiting" : session?.busy ? "working" : null;
          return {
            id: t.id,
            title: label,
            sub: extra ? `${t.title} · ${home(t.cwd)}` : home(t.cwd),
            agent: session?.agent ?? null,
            state,
            project: t.project ? (projectNames.get(t.project) ?? "") : "",
          };
        }),
    [terms, sessions, projectNames],
  );

  const [query, setQuery] = useState("");
  const [scope, setScope] = useState<PaletteScope>(terminals ? "term" : "all");
  const [showBody, setShowBody] = useState(true);
  const [found, setFound] = useState<SearchHit[]>([]);
  const [error, setError] = useState("");
  const [selected, setSelected] = useState(0);
  const active = useRef<HostRef>(null);
  const seq = useRef(0);

  const trimmed = query.trim();
  const isCmd = !terminals && trimmed.startsWith(">");
  const effectiveScope: PaletteScope = terminals ? "term" : isCmd ? "command" : scope;
  const highlightQuery = isCmd ? trimmed.replace(/^>/, "").trim() : trimmed;

  useEffect(() => {
    let alive = true;
    const request = seq.current;
    if (terminals || query.trim().startsWith(">")) return;
    const timer = setTimeout(
      () => {
        search(query)
          .then((hits) => {
            if (!Array.isArray(hits)) throw new Error("Invalid search response");
            if (alive && seq.current === request) setFound(hits);
          })
          .catch((e) => {
            if (alive && seq.current === request) setError(String(e));
          });
      },
      query ? 120 : 0,
    );
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [query, terminals]);

  const glyph = (h: SearchHit): ReactNode => {
    if (h.kind === "session") {
      return (
        <span
          className="h-2 w-2 shrink-0 rounded-full"
          style={{ backgroundColor: statuses.find((x) => x.key === h.meta)?.color ?? "#6b7280" }}
        />
      );
    }
    if (h.kind === "client") {
      return (
        <span
          className="h-2 w-2 shrink-0 rounded-full"
          style={{ backgroundColor: clientColor(h.title, h.color || null) }}
        />
      );
    }
    return (
      <span className="flex w-4 shrink-0 flex-row justify-center text-ink-soft">
        <EntityIcon
          icon={h.icon || null}
          size={13}
          className="text-ink-soft"
          fallback={h.kind === "database" ? "⌗" : pageGlyph(h.meta === "story" ? "story" : "page", h.mark_role)}
        />
      </span>
    );
  };

  const allRows = useMemo((): Row[] => {
    const showTerms = terminals || !!trimmed || effectiveScope === "term";
    const termRows: Row[] = (showTerms ? matchTerms(allTerms, highlightQuery) : []).map((t) => ({
      key: "term:" + t.id,
      scope: "term",
      tier: "live",
      title: t.title,
      sub: t.sub,
      excerpt: "",
      project: t.project ?? "",
      kindLabel: "terminal",
      stateLabel: t.state ?? undefined,
      stateColor: t.state === "waiting" ? "#e3c567" : t.state === "working" ? "#7bd88f" : undefined,
      at: "live",
      icon: (
        <span className="flex w-4 shrink-0 flex-row justify-center text-[12px] text-ink-soft">
          {t.agent ? <AgentIcon a={{ harness: t.agent, icon: null }} /> : "›_"}
        </span>
      ),
      open: () => onTerminal(t.id),
    }));

    const searchRows: Row[] = (terminals || isCmd ? [] : found).map((h) => {
      const contentHit = !!trimmed && isContentMatch(h);
      const stColor = h.kind === "session" ? (statuses.find((x) => x.key === h.meta)?.color ?? "#6b7280") : undefined;
      return {
        key: `${h.kind}:${h.id}`,
        scope: hitScope(h.kind) as Exclude<PaletteScope, "all">,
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
        open: () =>
          h.kind === "session"
            ? onOpen(h.id)
            : onRoute((h.kind === "database" ? "db:" : h.kind === "client" ? "client:" : "page:") + h.id),
      };
    });

    const cmdRows: Row[] = (terminals ? [] : matchingCommands(query, effectiveScope === "command")).map(
      ([route, title]) => ({
        key: "cmd:" + route,
        scope: "command",
        tier: "title",
        title,
        sub: `> ${route}`,
        excerpt: "",
        project: "",
        kindLabel: "command",
        at: "",
        icon: (
          <span className="flex w-4 shrink-0 flex-row justify-center text-[13px] font-medium text-copper">›</span>
        ),
        open: () => onRoute(route),
      }),
    );

    return [...termRows, ...searchRows, ...cmdRows];
  }, [allTerms, found, query, trimmed, highlightQuery, isCmd, terminals, effectiveScope, statuses, onOpen, onRoute, onTerminal]);

  const counts = useMemo(() => {
    const map: Record<PaletteScope, number> = {
      all: 0,
      term: 0,
      session: 0,
      page: 0,
      project: 0,
      database: 0,
      command: 0,
    };
    const seenTerm = new Set<string>();
    for (const r of allRows) {
      map[r.scope]++;
      if (r.scope === "term") seenTerm.add(r.key);
    }
    if (!seenTerm.size && !terminals && !trimmed && !isCmd) {
      map.term = allTerms.length;
    }
    if (!isCmd && effectiveScope !== "command" && !trimmed) {
      map.command = matchingCommands("", true).length;
    }
    map.all = allRows.length;
    return map;
  }, [allRows, allTerms.length, terminals, trimmed, isCmd, effectiveScope]);

  const groups = useMemo(() => {
    const visible = effectiveScope === "all" ? allRows : allRows.filter((r) => r.scope === effectiveScope);
    if (terminals || effectiveScope === "term") {
      return visible.length ? [{ id: "live", label: "Live terminals", rows: visible, collapsible: false }] : [];
    }
    if (isCmd || effectiveScope === "command") {
      return visible.length ? [{ id: "cmd", label: "Commands", rows: visible, collapsible: false }] : [];
    }
    if (!trimmed) {
      return visible.length ? [{ id: "recent", label: "Recently touched", rows: visible, collapsible: false }] : [];
    }
    const live = visible.filter((r) => r.tier === "live");
    const title = visible.filter((r) => r.tier === "title");
    const body = visible.filter((r) => r.tier === "body");
    return [
      { id: "live", label: "Live terminals", rows: live, collapsible: false },
      { id: "title", label: "Title & command matches", rows: title, collapsible: false },
      { id: "body", label: "Matched in content", rows: body, collapsible: true },
    ].filter((g) => g.rows.length > 0);
  }, [allRows, effectiveScope, terminals, isCmd, trimmed]);

  const flat = useMemo(
    () => groups.flatMap((g) => (g.collapsible && !showBody ? [] : g.rows)),
    [groups, showBody],
  );
  const safeSelected = flat.length ? Math.min(selected, flat.length - 1) : 0;

  const pick = (index: number) => {
    const item = flat[index];
    if (!item) return;
    onClose();
    item.open();
  };

  let cursor = 0;

  return createPortal(
    <div className="absolute inset-0 flex flex-col items-center pt-[96px]">
      <div className="absolute inset-0 bg-black/45" onMouseDown={onClose} />
      <div
        role="dialog"
        id="palette"
        className="flex max-h-[560px] w-[660px] max-w-[92%] flex-col overflow-hidden rounded-xl border border-overlay-border bg-panel-modal shadow-2xl"
        onKeyDown={(e) => {
          if (e.key === "Escape") onClose();
          else if (e.key === "Enter") pick(safeSelected);
          else if (e.key === "Tab" && !terminals) {
            if (isCmd) setQuery(highlightQuery);
            setScope((s) => nextScope(isCmd ? "command" : s, e.shiftKey ? -1 : 1));
            setSelected(0);
          } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            setSelected(
              flat.length ? (safeSelected + (e.key === "ArrowDown" ? 1 : -1) + flat.length) % flat.length : 0,
            );
            requestAnimationFrame(() => active.current?.scrollIntoView());
          } else return;
          e.preventDefault();
          e.stopPropagation();
        }}
      >
        <div className="flex shrink-0 flex-row items-center gap-2.5 border-b border-line-soft px-4 py-2.5">
          <Search size={14} className="shrink-0 text-copper" />
          <input
            autoFocus
            id="palette-input"
            value={query}
            placeholder={terminals ? "Jump to a terminal…" : "Search terminals, sessions, pages, projects…  (> commands)"}
            className="min-w-0 flex-1 bg-transparent text-[13.5px] text-ink outline-none placeholder:text-ink-faint"
            onChange={(e) => {
              seq.current++;
              setQuery(e.target.value);
              setSelected(0);
              setError("");
            }}
          />
          <span className="shrink-0 rounded border border-line bg-panel px-1.5 py-0.5 font-mono text-[10px] text-ink-muted">
            {terminals ? "Ctrl+Shift+P" : isCmd ? "> cmds" : "Ctrl+P"}
          </span>
        </div>

        {!terminals && (
          <div className="flex shrink-0 flex-row items-center gap-1 overflow-x-auto border-b border-line-soft bg-canvas/30 px-3 py-1.5">
            {PALETTE_SCOPES.map(({ key, label }) => {
              const on = effectiveScope === key;
              return (
                <button
                  key={key}
                  type="button"
                  id={`palette-scope-${key}`}
                  onClick={() => {
                    if (isCmd && key !== "command") setQuery(highlightQuery);
                    setScope(key);
                    setSelected(0);
                  }}
                  className={`flex shrink-0 flex-row items-center gap-1.5 whitespace-nowrap rounded-md border px-2 py-[3px] text-[11.5px] font-medium ${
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

        <div className="flex min-h-0 flex-col overflow-y-auto p-1.5">
          {groups.map((g) => {
            const collapsed = g.collapsible && !showBody;
            return (
              <div key={g.id} className="flex shrink-0 flex-col">
                <div className="flex shrink-0 flex-row items-center justify-between px-2.5 pb-1 pt-2">
                  <span className="text-[10px] font-medium uppercase tracking-[0.8px] text-ink-faint">
                    {g.label} · {g.rows.length}
                  </span>
                  {g.collapsible && (
                    <button
                      type="button"
                      id="palette-toggle-body"
                      onClick={() => {
                        setShowBody((v) => !v);
                        setSelected(0);
                      }}
                      className="text-[10px] font-medium uppercase tracking-[0.8px] text-ink-muted hover:text-copper"
                    >
                      {showBody ? "Hide ▾" : "Show ▸"}
                    </button>
                  )}
                </div>
                {!collapsed &&
                  g.rows.map((h) => {
                    const i = cursor++;
                    const isSel = i === safeSelected;
                    return (
                      <button
                        key={h.key}
                        type="button"
                        ref={isSel ? active : undefined}
                        id={`palette-hit-${i}`}
                        onMouseEnter={() => setSelected(i)}
                        onClick={() => pick(i)}
                        className={`flex shrink-0 flex-row items-start gap-2.5 rounded-[7px] border px-2.5 py-[7px] text-left ${
                          isSel ? "border-copper/40 bg-active-row" : "border-transparent hover:bg-hover"
                        }`}
                      >
                        <span className="mt-[2px] flex w-[18px] shrink-0 flex-row items-center justify-center">
                          {h.icon}
                        </span>
                        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                          <div className="flex min-w-0 flex-row items-center gap-1.5">
                            <Highlight text={h.title} query={highlightQuery} className="text-[13px] text-ink" />
                            {h.project && (
                              <span className="shrink-0 whitespace-nowrap rounded border border-line bg-panel px-1.5 py-px text-[10px] text-ink-muted">
                                {h.project}
                              </span>
                            )}
                          </div>
                          {h.sub && (
                            <Highlight text={h.sub} query={highlightQuery} className="text-[11.5px] text-ink-muted" />
                          )}
                          {h.excerpt && (
                            <div className="mt-0.5 flex min-w-0 flex-row border-l-2 border-line pl-2">
                              <Highlight
                                text={h.excerpt}
                                query={highlightQuery}
                                className="text-[11.5px] text-ink-soft"
                              />
                            </div>
                          )}
                        </div>
                        <div className="mt-[2px] flex shrink-0 flex-row items-center gap-2">
                          {h.stateLabel ? (
                            <span
                              className="flex flex-row items-center gap-1 text-[10.5px]"
                              style={{ color: h.stateColor }}
                            >
                              <span
                                className="h-[6px] w-[6px] shrink-0 rounded-full"
                                style={{ backgroundColor: h.stateColor }}
                              />
                              <span>{h.stateLabel}</span>
                            </span>
                          ) : (
                            <span className="text-[10.5px] text-ink-muted">{h.kindLabel}</span>
                          )}
                          <span className="w-12 text-right text-[10.5px] text-ink-faint">{h.at}</span>
                        </div>
                      </button>
                    );
                  })}
              </div>
            );
          })}
          {!flat.length && (
            <span className="px-4 py-7 text-center text-xs text-ink-muted">
              {error ||
                (trimmed
                  ? `No matches for “${trimmed}”`
                  : terminals || effectiveScope === "term"
                    ? "No open terminals"
                    : "Recently touched")}
            </span>
          )}
        </div>

        <div className="flex shrink-0 flex-row items-center justify-between border-t border-line-soft bg-canvas/25 px-3.5 py-2 text-[10.5px] text-ink-faint">
          <div className="flex flex-row items-center gap-3">
            <span className="flex flex-row items-center gap-1">
              <Kbd>↑↓</Kbd>
              <span>navigate</span>
            </span>
            {!terminals && (
              <span className="flex flex-row items-center gap-1">
                <Kbd>Tab</Kbd>
                <span>scope</span>
              </span>
            )}
            <span className="flex flex-row items-center gap-1">
              <Kbd>↵</Kbd>
              <span>open</span>
            </span>
            <span className="flex flex-row items-center gap-1">
              <Kbd>Esc</Kbd>
              <span>close</span>
            </span>
          </div>
          <span>
            {trimmed
              ? `${flat.length} ${flat.length === 1 ? "result" : "results"} · ranked by title then recency`
              : `${flat.length} recent`}
          </span>
        </div>
      </div>
    </div>,
  );
}
