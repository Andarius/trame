// Adapted from Trame app/web/src/app/Palette.tsx (licenses/trame-MIT.txt).
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { type SearchHit, type StatusDef, search } from "../api";
import { clientColor } from "../components/client-color";
import { sessionLabel, useTermDock, useTermSessions } from "../term/term-api";
import { AgentIcon } from "../term/controls";
import { createPortal, type HostRef } from "../reconciler";
import { EntityIcon, pageGlyph, timeAgo } from "./controls";
import { matchingCommands } from "./palette-match";

type TermHit = { id: string; title: string; sub: string; agent: string | null };
const home = (cwd: string) => cwd.replace(/^\/(home|Users)\/[^/]+/, "~");

// open shells whose name, agent session or folder contains every word of the query
const matchTerms = (all: TermHit[], query: string) => {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return all.filter((t) => words.every((w) => `${t.title} ${t.sub}`.toLowerCase().includes(w)));
};

export function Palette({
  onClose,
  onRoute,
  onOpen,
  onTerminal,
  statuses,
  terminals = false,
}: {
  onClose: () => void;
  onRoute: (route: string) => void;
  onOpen: (id: string) => void;
  onTerminal: (id: string) => void;
  statuses: StatusDef[];
  terminals?: boolean;
}) {
  const { terms } = useTermDock();
  const sessions = useTermSessions();
  const allTerms = useMemo(() => Object.values(terms).filter((t) => !t.exited).map((t): TermHit => {
    const session = sessions.find((x) => x.term === t.id);
    const label = session ? sessionLabel(session) : t.title;
    // a shell's default title is its folder's name, already in the path
    const extra = label !== t.title && t.title !== t.cwd.split("/").at(-1);
    return { id: t.id, title: label, sub: extra ? `${t.title} · ${home(t.cwd)}` : home(t.cwd), agent: session?.agent ?? null };
  }), [terms, sessions]);
  const [query, setQuery] = useState("");
  const [found, setFound] = useState<SearchHit[]>([]);
  const [error, setError] = useState("");
  const [selected, setSelected] = useState(0);
  const active = useRef<HostRef>(null);
  const seq = useRef(0);
  useEffect(() => {
    let alive = true;
    const request = seq.current;
    if (query.trim().startsWith(">")) return;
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
  }, [query]);
  const glyph = (h: SearchHit): ReactNode => {
    if (h.kind === "session") {
      return <span className="h-[7px] w-[7px] shrink-0 rounded-full" style={{ backgroundColor: statuses.find((x) => x.key === h.meta)?.color ?? "#666" }} />;
    }
    if (h.kind === "client") {
      return <span className="h-[7px] w-[7px] shrink-0 rounded-full" style={{ backgroundColor: clientColor(h.title, h.color || null) }} />;
    }
    return (
      <span className="flex w-4 shrink-0 flex-row justify-center">
        <EntityIcon icon={h.icon || null} size={12}
          fallback={h.kind === "database" ? "▦" : pageGlyph(h.meta === "story" ? "story" : "page", h.mark_role)} />
      </span>
    );
  };
  const items = [
    ...(terminals || query.trim() ? matchTerms(allTerms, query) : []).map((t) => ({
      key: "term" + t.id,
      title: t.title,
      sub: t.sub,
      kind: "terminal",
      at: "",
      icon: (
        <span className="flex w-4 shrink-0 flex-row justify-center text-[12px] text-ink-muted">
          {t.agent ? <AgentIcon a={{ harness: t.agent, icon: null }} /> : "›_"}
        </span>
      ),
      open: () => onTerminal(t.id),
    })),
    ...(terminals ? [] : found).map((h) => ({
      key: h.kind + h.id,
      title: h.title,
      sub: h.sub,
      kind: h.kind === "client" ? "project" : h.meta,
      at: timeAgo(h.at),
      icon: glyph(h),
      open: () =>
        h.kind === "session"
          ? onOpen(h.id)
          : onRoute((h.kind === "database" ? "db:" : h.kind === "client" ? "client:" : "page:") + h.id),
    })),
    ...(terminals ? [] : matchingCommands(query)).map(([route, title]) => ({
      key: route,
      title,
      sub: "",
      kind: "command",
      at: "",
      icon: <EntityIcon icon="" fallback="›" size={12} />,
      open: () => onRoute(route),
    })),
  ];
  const pick = (index: number) => {
    if (items[index]) {
      onClose();
      items[index].open();
    }
  };
  return createPortal(
    <div className="absolute inset-0 flex flex-col items-center pt-[115px]">
      <div className="absolute inset-0 bg-black/45" onMouseDown={onClose} />
      <div
        role="dialog"
        id="palette"
        className="flex max-h-[504px] w-[600px] flex-col overflow-hidden rounded-xl border border-overlay-border bg-panel-modal shadow-2xl"
        onKeyDown={(e) => {
          if (e.key === "Escape") onClose();
          else if (e.key === "Enter") pick(selected);
          else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            setSelected(
              items.length ? (selected + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length : 0,
            );
            requestAnimationFrame(() => active.current?.scrollIntoView());
          } else return;
          e.preventDefault();
          e.stopPropagation();
        }}
      >
        <input
          autoFocus
          id="palette-input"
          value={query}
          placeholder={terminals ? "Jump to a terminal…" : "Search terminals, sessions, pages, projects…   > commands"}
          className="h-11 shrink-0 border-b border-line-soft bg-transparent px-4 text-[13.5px] text-ink placeholder:text-ink-faint"
          onChange={(e) => {
            seq.current++;
            setQuery(e.target.value);
            setSelected(0);
            setFound([]);
            setError("");
          }}
        />
        <div className="flex min-h-0 flex-col overflow-y-auto p-1.5">
          {items.map((h, i) => (
            <button
              key={h.key}
              ref={i === selected ? active : undefined}
              id={`palette-hit-${i}`}
              onMouseEnter={() => setSelected(i)}
              onClick={() => pick(i)}
              className={`flex shrink-0 flex-row items-center gap-2.5 rounded-md px-2.5 py-1.5 ${i === selected ? "bg-panel" : "hover:bg-hover"}`}
            >
              {h.icon}
              <div className="min-w-0 flex-1 flex-col">
                <span className="truncate text-[13px]">{h.title || "Untitled"}</span>
                {h.sub && <span className="truncate text-[11px] text-ink-muted">{h.sub}</span>}
              </div>
              <span className="text-[10.5px] text-ink-muted">{h.kind}</span>
              <span className="w-14 text-right text-[10.5px] text-ink-muted">{h.at}</span>
            </button>
          ))}
          {!items.length && (
            <span className="p-4 text-xs text-ink-muted">
              {error || (query ? `No matches for “${query}”` : terminals ? "No open terminals" : "Recently touched")}
            </span>
          )}
        </div>
        <span className="shrink-0 border-t border-line-soft px-4 py-2 text-[10.5px] text-ink-muted">
          ↑↓ navigate　　　 ↵ open　　　 esc close
        </span>
      </div>
    </div>,
  );
}
