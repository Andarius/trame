// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/agents/agents.tsx (licenses/trame-MIT.txt).
import { Fragment, type ReactNode, useState } from "react";
import { ChevronDown } from "lucide-react";
import { AgentIcon, PresenceDot } from "../term/controls";
import { agentMark } from "../term/agent-mark";
import { type AgentSummary, fmtDuration } from "./agent-summary";

const fmtTokens = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
// provider of a model id, for its logo: claude-* is Anthropic, gpt-*, o* and codex are OpenAI
function providerOf(model: string | null | undefined, agent: string | null | undefined): "claude" | "codex" | undefined {
  const m = (model ?? "").toLowerCase();
  if (m.startsWith("claude") || (!m && agent === "claude")) return "claude";
  if (/^(gpt|o\d|codex)/.test(m) || (!m && agent === "codex")) return "codex";
  return undefined;
}
const fmtCost = (usd: number) => (usd < 0.01 ? "<$0.01" : `$${usd.toFixed(2)}`);

// "claude · claude-opus-5-5 · 48.2k tok · $0.62 · log · now": who in ink-muted, the rest dimmed
export function AgentLine({ agent, name, icon, provider, model, tokens, contextMax, cost, kind, when }: {
  agent?: string | null;
  name?: string | null;
  icon?: string | null;
  provider?: string | null; // explicit provider name; else inferred from the model
  model?: string | null;
  tokens?: number | null;
  contextMax?: number | null;
  cost?: number | null;
  kind?: string;
  when?: string;
}) {
  const named = provider?.toLowerCase();
  const logo = named === "anthropic" ? "claude" : named === "openai" ? "codex" : providerOf(model, agent);
  // Claude on an Anthropic model (Codex on OpenAI) says it once: the agent's logo + the model
  const sameVendor = !!logo && agentMark(agent ?? "") === agentMark(logo);
  const label = name ?? (sameVendor && model ? null : agent);
  const parts: ReactNode[] = [];
  const mark = logo && !sameVendor ? agentMark(logo) : null;
  if (model) {
    parts.push(
      <span key="m" className="flex flex-row items-center gap-1 font-mono">
        {mark && <img src={mark} width={12} height={12} className="shrink-0" />}
        {model}
      </span>,
    );
  }
  if (tokens != null) {
    const pct = contextMax ? Math.min(100, (tokens / contextMax) * 100) : null;
    parts.push(
      <span key="t" className="flex flex-row items-center gap-1.5 font-mono" title={pct !== null ? `${Math.round(pct)}% of the context window` : `${tokens.toLocaleString()} tokens`}>
        {fmtTokens(tokens)} tok
        {pct !== null && <span className="h-1 w-9 rounded bg-card"><span className="block h-1 rounded bg-ink-faint" style={{ width: `${pct}%` }} /></span>}
      </span>,
    );
  }
  if (cost != null) parts.push(<span key="c" className="font-mono">{fmtCost(cost)}</span>);
  if (kind) parts.push(<span key="k">{kind}</span>);
  if (when) parts.push(<span key="w">{when}</span>);
  if (!agent && !parts.length) return null;
  return (
    <div className="mt-0.5 flex flex-row flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] text-ink-faint">
      {agent && (
        <span className="flex flex-row items-center gap-1 font-medium text-ink-muted">
          <AgentIcon a={{ harness: agent, icon: icon ?? null }} />
          {label}
        </span>
      )}
      {parts.map((part, i) => (
        <Fragment key={i}>
          {(i > 0 || label) && <span className="opacity-60">·</span>}
          {part}
        </Fragment>
      ))}
    </div>
  );
}

// a worklog entry's attribution line
export function EventMeta({ e, agent, when }: {
  e: { kind: string; model?: string | null; tokens?: number | null; cost_usd?: number | null; agent_name?: string | null };
  agent: string | null;
  when: string;
}) {
  return <AgentLine agent={agent} name={e.agent_name} model={e.model} tokens={e.tokens} cost={e.cost_usd} kind={e.kind} when={when} />;
}

// a session joining or leaving a card: one pill in the journal
export function PresencePill({ e, when }: { e: { summary: string | null; agent_name?: string | null; agent?: string | null }; when: string }) {
  const joined = (e.summary ?? "").startsWith("joined");
  return (
    <div className="flex flex-col gap-0.5">
      <span className="flex w-fit flex-row items-center gap-1.5 rounded-full border border-chipline/70 px-2 py-0.5 text-[11px] text-ink-muted">
        <PresenceDot state={joined ? "working" : "off"} />
        <span className="font-medium text-ink-soft">{e.agent_name ?? e.agent ?? "agent"}</span>
        {e.summary}
      </span>
      <span className="text-[11px] text-ink-faint">{when}</span>
    </div>
  );
}

// one line with stacked logos and totals; the per-agent list folds under it
export function AgentsSummary({ agents }: { agents: AgentSummary[] }) {
  const [open, setOpen] = useState(false);
  if (!agents.length) return <span className="text-[12px] text-ink-faint">none yet</span>;
  const tokens = agents.reduce((n, a) => n + (a.tokens ?? 0), 0);
  const cost = agents.some((a) => a.cost != null) ? agents.reduce((n, a) => n + (a.cost ?? 0), 0) : null;
  const ms = agents.reduce((n, a) => n + a.ms, 0);
  const sep = <span className="text-ink-faint/60">·</span>;
  const live = agents.find((a) => a.state);
  return (
    <div className="flex flex-col gap-1">
      <button type="button" aria-expanded={open}
        className="flex w-fit flex-row items-center gap-1.5 whitespace-nowrap rounded-md px-1 py-0.5 text-left text-[12px] text-ink-soft hover:bg-panel"
        onClick={() => setOpen((v) => !v)}>
        <span className="mr-1 flex flex-row">
          {agents.slice(0, 4).map((a) => (
            <span key={a.key} className="-mr-1.5 flex h-5 w-5 flex-row items-center justify-center rounded-full border-2 border-canvas bg-card">
              <AgentIcon a={{ harness: a.agent, icon: null }} />
            </span>
          ))}
        </span>
        <span className="font-semibold">{agents.length} agent{agents.length > 1 ? "s" : ""}</span>
        {tokens > 0 && <>{sep}<span>{fmtTokens(tokens)} tok</span></>}
        {ms > 0 && <>{sep}<span>{fmtDuration(ms)}</span></>}
        {cost != null && <>{sep}<span>${cost.toFixed(2)}</span></>}
        {live && <PresenceDot state={live.state ?? "off"} />}
        <ChevronDown size={14} className={`shrink-0 text-ink-muted ${open ? "rotate-180" : ""}`} />
      </button>
      {open && (
        <div className="flex min-w-0 flex-col gap-1 pl-1">
          {agents.map((a) => (
            <div key={a.key} className="flex min-w-0 flex-row items-center gap-2 whitespace-nowrap text-[12px]">
              <AgentIcon a={{ harness: a.agent, icon: null }} />
              <span title={a.key} className="min-w-0 truncate font-semibold text-ink-soft">{a.key}</span>
              {a.model && <span title={a.model} className="min-w-0 truncate text-ink-faint">{a.model}</span>}
              <span className="flex-1" />
              {a.tokens != null && <span className="text-ink-muted">{fmtTokens(a.tokens)}</span>}
              {a.ms > 0 && <span className="text-[11px] text-ink-faint">{fmtDuration(a.ms)}</span>}
              <PresenceDot state={a.state ?? "off"} />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
