// Adapted from Trame app/web/src/app/WorkingNow.tsx at v0.37.0 (licenses/trame-MIT.txt).
import { useEffect, useMemo, useState } from "react";
import type { BoardData } from "../api";
import type { AgentPresence } from "../agents/presence";
import { EntityIcon, FoldLabel, useFold, usePreference } from "../screens/controls";
import { AgentIcon } from "../term/controls";
import { leaves, setTermDrag, useTermDock, type TermInfo } from "../term/term-api";
import { PrIcon, TerminalIcon } from "../ui/icons";
import { workingNow, type CardNode, type StoryNode } from "./working-now";

type Open = {
  onOpen: (id: string) => void;
  onRoute: (view: string) => void;
  onOpenTerminals: (card: string) => void;
};

const harnessLabel = (h: string) => (h.startsWith("claude") ? "Claude" : h === "codex" ? "Codex" : h);
const row = "flex w-full min-w-0 flex-row items-center gap-2 rounded-md px-2 py-[4px] text-left hover:bg-active-row";
// children line up under their parent's title; the guide line runs under the parent's icon
const storyNest = "ml-[34px] flex flex-col border-l border-line pl-[5px]";
const cardNest = "ml-[11px] flex flex-col border-l border-line pl-[3px]";

// working: a running clock; waiting: how long it has waited on you
export function Elapsed({ since, state }: { since: number; state: "working" | "waiting" }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), state === "working" ? 1000 : 30_000);
    return () => clearInterval(timer);
  }, [state]);
  const s = Math.max(0, Math.floor((now - since) / 1000));
  if (state === "waiting") return <>waiting {s < 3600 ? `${Math.max(1, Math.round(s / 60))}m` : `${Math.floor(s / 3600)}h`}</>;
  const mm = String(Math.floor(s / 60) % 60).padStart(2, "0");
  const ss = String(s % 60).padStart(2, "0");
  return <>{s >= 3600 ? `${Math.floor(s / 3600)}:` : ""}{mm}:{ss}</>;
}

// a live agent's dot: green while working, yellow while it waits for you
function LiveDot({ state }: { state: "working" | "waiting" }) {
  return <span className={`h-[7px] w-[7px] shrink-0 rounded-full ring-[3px] ${state === "waiting" ? "bg-wait ring-wait/20" : "bg-live ring-live/20"}`} />;
}

function CardRow({ node, fork, open, board }: { node: CardNode; fork?: boolean; open: Open; board: BoardData }) {
  const { tabs } = useTermDock();
  const { card, agent, shells, forks } = node;
  const link = agent?.a.links[0];
  const status = board.statuses.find((s) => s.key === card.status);
  return (
    <div className="flex flex-col">
      <button
        type="button"
        className={row}
        title={card.title}
        draggable
        dragPreview={card.title}
        onClick={() => open.onOpen(card.id)}
        onDragStart={() => setTermDrag({
          kind: "card",
          id: card.id,
          tab: tabs.find((tab) => leaves(tab.root).some((id) => shells.some((shell) => shell.id === id)))?.id ?? null,
          cwd: card.repo_path,
        })}
        onDragEnd={() => setTermDrag(null)}
      >
        {fork && <span className="w-3 shrink-0 text-center text-[11px] text-copper" title="fork">⑂</span>}
        {agent
          ? <LiveDot state={agent.state} />
          : <span className="h-[7px] w-[7px] shrink-0 rounded-full" style={{ backgroundColor: status?.color ?? "#6b7280" }} />}
        <span className="min-w-0 truncate text-[12.5px] text-ink">{card.title}</span>
        {card.pr_url && <span className="ml-auto shrink-0 text-ink-muted" title="has a PR"><PrIcon /></span>}
      </button>
      {(agent || shells.length > 0 || forks.length > 0) && (
        <div className={cardNest}>
          {agent && (
            <button
              type="button"
              className={`${row} ${agent.state === "waiting" ? "bg-wait/[0.08]" : ""}`}
              title={agent.a.question ?? agent.a.step ?? undefined}
              onClick={() => (link ? open.onRoute("page:" + link.page_id) : open.onOpen(card.id))}
            >
              <AgentIcon a={agent.a} />
              <span className={`min-w-0 truncate text-[11.5px] ${agent.state === "waiting" ? "italic text-ink-soft" : "text-ink-muted"}`}>
                {agent.state === "waiting"
                  ? `needs you: ${agent.a.question ?? "waiting for input"}`
                  : `${harnessLabel(agent.a.harness)}${agent.a.model ? ` · ${agent.a.model}` : ""}`}
              </span>
              <span className="ml-auto shrink-0 font-mono text-[10px] text-ink-faint"><Elapsed since={agent.a.since} state={agent.state} /></span>
            </button>
          )}
          {forks.map((f) => <CardRow key={f.card.id} node={f} fork open={open} board={board} />)}
          {shells.map((shell) => (
            <button
              key={shell.id}
              type="button"
              className={row}
              draggable={!shell.exited}
              dragPreview={shell.title}
              title="drag onto a terminal pane to split it"
              onClick={() => open.onOpenTerminals(card.id)}
              onDragStart={() => setTermDrag({ kind: "term", id: shell.id })}
              onDragEnd={() => setTermDrag(null)}
            >
              <span className="text-ink-muted"><TerminalIcon /></span>
              <span className={`min-w-0 truncate text-[11.5px] ${shell.exited ? "text-ink-faint" : "text-ink-muted"}`}>{shell.title}</span>
              {shell.exited && <span className="ml-auto shrink-0 text-[10px] text-ink-faint">exited</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function StoryRow({ story, collapsed, toggle, open, board }: {
  story: StoryNode; collapsed: boolean; toggle: () => void; open: Open; board: BoardData;
}) {
  const waiting = story.cards.some(function busy(n): boolean {
    return n.agent?.state === "waiting" || n.forks.some(busy);
  });
  return (
    <div className="flex flex-col">
      <div className={row}>
        <button type="button" className="w-3 shrink-0 text-[9px] text-ink-faint" aria-label={collapsed ? "Expand" : "Collapse"} onClick={toggle}>
          {collapsed ? "▸" : "▾"}
        </button>
        <button
          type="button"
          className="flex min-w-0 flex-1 flex-row items-center gap-1.5 text-left"
          disabled={!story.id}
          onClick={() => story.id && open.onRoute("page:" + story.id)}
        >
          {story.project?.icon
            ? <EntityIcon icon={story.project.icon} size={14} />
            : <span className="w-3.5 text-center text-[12px] text-ink-muted">◇</span>}
          <span className="min-w-0 truncate text-[12.5px] font-semibold text-ink">{story.title}</span>
          {collapsed && waiting && <LiveDot state="waiting" />}
        </button>
        {story.project && <span className="shrink-0 text-[10.5px] text-ink-faint">{story.project.name}</span>}
      </div>
      {!collapsed && (
        <div className={storyNest}>
          {story.cards.map((n) => <CardRow key={n.card.id} node={n} open={open} board={board} />)}
        </div>
      )}
    </div>
  );
}

// What runs now, nested like Claude Code's session list: story, card, agent, forks, shells.
export function WorkingNow({ board, presence, shells, ...open }: {
  board: BoardData;
  presence: AgentPresence;
  shells: TermInfo[];
} & Open) {
  const [collapsed, setCollapsed] = usePreference<string[]>("trame:workingCollapsed", [], JSON.parse, JSON.stringify);
  const [folded, setFolded] = useFold("working");
  const tree = useMemo(() => workingNow(board, presence.live, shells), [board, presence.live, shells]);
  if (!tree.length) return null;
  return (
    <div className="flex flex-col">
      <div className="flex flex-row px-2 pb-1.5 pt-4 text-[10.5px] font-medium tracking-[0.8px] text-ink-muted/70">
        <FoldLabel folded={folded} onToggle={() => setFolded((f) => !f)}>WORKING NOW</FoldLabel>
      </div>
      {!folded && tree.map((story) => {
        const key = story.id ?? "none";
        return (
          <StoryRow
            key={key}
            story={story}
            board={board}
            open={open}
            collapsed={collapsed.includes(key)}
            toggle={() => setCollapsed(collapsed.includes(key) ? collapsed.filter((k) => k !== key) : [...collapsed, key])}
          />
        );
      })}
    </div>
  );
}
