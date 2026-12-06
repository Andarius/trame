import { createContext, Fragment, type ReactNode, useContext, useEffect, useState } from "react";
import type { AgentPresenceSettings, LiveAgent } from "../api";
import { type AgentSummary, fmtDuration } from "./agent-summary";
import { PresenceDot, ProgressBar } from "../ui/ui";
import { AccountDot } from "./claude-accounts";

// brand marks for the harnesses/providers Trame knows; others send their own icon
const ICONS: Record<string, { viewBox: string; d: string }> = {
  claude: { viewBox: "0 0 24 24", d: "m4.714 15.956 4.718-2.648.079-.23-.08-.128h-.23l-.79-.048-2.695-.073-2.337-.097-2.265-.122-.57-.121-.535-.704.055-.353.48-.321.685.06 1.518.104 2.277.157 1.651.098 2.447.255h.389l.054-.158-.133-.097-.103-.098-2.356-1.596-2.55-1.688-1.336-.972-.722-.491L2 6.223l-.158-1.008.656-.722.88.06.224.061.893.686 1.906 1.476 2.49 1.833.364.304.146-.104.018-.072-.164-.274-1.354-2.446-1.445-2.49-.644-1.032-.17-.619a3 3 0 0 1-.103-.729L6.287.133 6.7 0l.995.134.42.364.619 1.415L9.735 4.14l1.555 3.03.455.898.243.832.09.255h.159V9.01l.127-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.583.28.48.685-.067.444-.286 1.851-.558 2.903-.365 1.942h.213l.243-.242.983-1.306 1.652-2.064.728-.82.85-.904.547-.431h1.032l.759 1.129-.34 1.166-1.063 1.347-.88 1.142-1.263 1.7-.79 1.36.074.11.188-.02 2.853-.606 1.542-.28 1.84-.315.832.388.09.395-.327.807-1.967.486-2.307.462-3.436.813-.043.03.049.061 1.548.146.662.036h1.62l3.018.225.79.522.473.638-.08.485-1.213.62-1.64-.389-3.825-.91-1.31-.329h-.183v.11l1.093 1.068 2.003 1.81 2.508 2.33.127.578-.321.455-.34-.049-2.204-1.657-.85-.747-1.925-1.62h-.127v.17l.443.649 2.343 3.521.122 1.08-.17.353-.607.213-.668-.122-1.372-1.924-1.415-2.168-1.141-1.943-.14.08-.674 7.254-.316.37-.728.28-.607-.461-.322-.747.322-1.476.388-1.924.316-1.53.285-1.9.17-.632-.012-.042-.14.018-1.432 1.967-2.18 2.945-1.724 1.845-.413.164-.716-.37.066-.662.401-.589 2.386-3.036 1.439-1.882.929-1.086-.006-.158h-.055L4.138 18.56l-1.13.146-.485-.456.06-.746.231-.243 1.907-1.312Z" },
  anthropic: { viewBox: "0 0 24 24", d: "M17.304 3.541h-3.672l6.696 16.918H24Zm-10.608 0L0 20.459h3.744l1.37-3.553h7.005l1.369 3.553h3.744L10.536 3.541Zm-.371 10.223L8.616 7.82l2.291 5.945Z" },
  vibe: { viewBox: "1.5 1.5 25 25", d: "M5.36 5.36H8.81V8.47H5.36ZM19.19 5.36H22.64V8.47H19.19ZM12.27 15.73H15.73V18.84H12.27ZM5.36 15.73H8.81V18.84H5.36ZM19.19 15.73H22.64V18.84H19.19ZM5.36 8.81H12.27V11.93H5.36ZM1.9 19.19H12.27V22.3H1.9ZM15.73 19.19H26.1V22.3H15.73ZM5.36 12.27H22.64V15.38H5.36ZM15.73 8.81H22.64V11.93H15.73Z" },
  pi: { viewBox: "0 0 24 24", d: "M3 4.5h18v3.2h-3.6V19.5H14V7.7h-4v11.8H6.6V7.7H3Z" },
  openai: { viewBox: "0 0 512 512", d: "M196.4 185.8v-48.6c0-4.1 1.5-7.2 5.1-9.2l97.8-56.3c13.3-7.7 29.2-11.3 45.6-11.3 61.4 0 100.4 47.6 100.4 98.3 0 3.6 0 7.7-.5 11.8l-101.5-59.4c-6.1-3.6-12.3-3.6-18.4 0zm228.3 189.4V259c0-7.2-3.1-12.3-9.2-15.9L287 168.4l42-24.1c3.6-2 6.7-2 10.2 0l97.8 56.4c28.2 16.4 47.1 51.2 47.1 85 0 38.9-23 74.8-59.4 89.6zM166.2 272.8l-42-24.6c-3.6-2-5.1-5.1-5.1-9.2V126.4c0-54.8 42-96.3 98.8-96.3 21.5 0 41.5 7.2 58.4 20l-100.9 58.4c-6.1 3.6-9.2 8.7-9.2 15.9v148.5zm90.4 52.2-60.2-33.8v-71.7l60.2-33.8 60.2 33.8v71.7zm38.7 155.7c-21.5 0-41.5-7.2-58.4-20l100.9-58.4c6.1-3.6 9.2-8.7 9.2-15.9V237.9l42.5 24.6c3.6 2 5.1 5.1 5.1 9.2v112.6c0 54.8-42.5 96.3-99.3 96.3zM173.8 366.5l-97.7-56.3C47.9 293.8 29 259 29 225.2c0-39.4 23.6-74.8 59.9-89.6v116.7c0 7.2 3.1 12.3 9.2 15.9l128 74.2-42 24.1c-3.6 2-6.7 2-10.2 0zm-5.6 84c-57.9 0-100.4-43.5-100.4-97.3 0-4.1.5-8.2 1-12.3l100.9 58.4c6.1 3.6 12.3 3.6 18.4 0l128.5-74.2v48.6c0 4.1-1.5 7.2-5.1 9.2l-97.8 56.3c-13.3 7.7-29.2 11.3-45.6 11.3zm127 60.9c62 0 113.7-44 125.4-102.4 57.3-14.9 94.2-68.6 94.2-123.4 0-35.8-15.4-70.7-43-95.7 2.6-10.8 4.1-21.5 4.1-32.3 0-73.2-59.4-128-128-128-13.8 0-27.1 2-40.4 6.7-23-22.5-54.8-36.9-89.6-36.9-62 0-113.7 44-125.4 102.4-57.3 14.8-94.2 68.6-94.2 123.4 0 35.8 15.4 70.7 43 95.7-2.6 10.8-4.1 21.5-4.1 32.3 0 73.2 59.4 128 128 128 13.8 0 27.1-2 40.4-6.7 23 22.5 54.8 36.9 89.6 36.9" },
};

// gradient marks that don't reduce to one fill color
const IMAGES: Record<string, string> = {
  antigravity: "data:image/png;base64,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",
};
const ICON_COLOR: Record<string, string> = { claude: "text-[#d97757]", vibe: "text-[#fa520f]" };

// Maps: harness/provider are agent-supplied strings ("__proto__" must not hit a prototype)
const HARNESS_ICON = new Map([
  ["claude-code", "claude"],
  ["claude", "claude"],
  ["codex", "openai"],
  ["vibe", "vibe"],
  ["mistral-vibe", "vibe"],
  ["agy", "antigravity"],
  ["antigravity", "antigravity"],
  ["pi", "pi"],
]);
const PROVIDER_ICON = new Map([["anthropic", "anthropic"], ["openai", "openai"]]);

function Svg({ name, className = "", size = "h-3.5 w-3.5" }: { name: string; className?: string; size?: string }) {
  const i = ICONS[name];
  return (
    <svg viewBox={i.viewBox} aria-hidden="true" className={`${size} shrink-0 fill-current ${className}`}>
      <path d={i.d} />
    </svg>
  );
}

// the harness's logo, else the icon the agent sent (emoji or image URL), else a monogram
// `size` swaps the default 14px for a larger logo (a page header)
// `account`: the Claude config dir it runs on, dotted when not the default
export function AgentIcon(
  { a, size = "h-3.5 w-3.5", account }: { a: Pick<LiveAgent, "harness" | "icon">; size?: string; account?: string | null },
) {
  const icon = <Icon a={a} size={size} />;
  return account ? <AccountDot dir={account}>{icon}</AccountDot> : icon;
}

function Icon({ a, size }: { a: Pick<LiveAgent, "harness" | "icon">; size: string }) {
  const known = HARNESS_ICON.get(a.harness.toLowerCase());
  if (known && IMAGES[known]) return <img src={IMAGES[known]} alt="" className={`${size} shrink-0`} />;
  if (known) return <Svg name={known} className={ICON_COLOR[known] ?? ""} size={size} />;
  if (a.icon && /^(https?:|data:image\/)/.test(a.icon)) {
    return <img src={a.icon} alt="" className="h-3.5 w-3.5 shrink-0 rounded-sm object-cover" />;
  }
  if (a.icon) return <span className="text-[12px] leading-none">{a.icon}</span>;
  return (
    <span className="grid h-3.5 w-3.5 shrink-0 place-items-center rounded-sm bg-card text-[8.5px] font-bold uppercase text-ink-soft">
      {a.harness[0]}
    </span>
  );
}

export type LiveState = "working" | "waiting";

// working needs a recent heartbeat; a waiting agent sits idle, so it lasts until stale
export function liveState(a: LiveAgent, cfg: AgentPresenceSettings, now = Date.now()): LiveState | null {
  const age = now - a.at;
  if (a.state === "working" && age <= cfg.liveMinutes * 60_000) return "working";
  if (a.state === "waiting" && age <= cfg.staleMinutes * 60_000) return "waiting";
  return null;
}

export type Live = { a: LiveAgent; state: LiveState };

// the todo this agent works on now: its pushed target, else any todo its session links
// an agent live on a page or card: icon, name, working/needs-you dot
export function LiveAgentChip({ a, state }: Live) {
  return (
    <span
      title={`${a.session_title} — ${state === "working" ? "working" : "needs you"}`}
      className="inline-flex items-center gap-1.5 rounded-md border border-chipline/60 px-1.5 py-0.5 text-[11px] text-ink-muted"
    >
      <AgentIcon a={a} />
      {a.name ?? a.harness}
      <PresenceDot state={state} />
    </span>
  );
}

export const worksOn = (a: LiveAgent, blockId: string) =>
  a.block_id ? a.block_id === blockId : a.links.some((l) => l.block_id === blockId);

// live: working/waiting now; recent: every report of the last hours, idle included
export const AgentsContext = createContext<{ live: Live[]; recent: LiveAgent[]; cfg: AgentPresenceSettings | null }>({
  live: [],
  recent: [],
  cfg: null,
});
export const useAgents = () => useContext(AgentsContext);

// live agents, the ones waiting on you first, then the most recently active
export function liveAgents(agents: LiveAgent[], cfg: AgentPresenceSettings | null, now = Date.now()): Live[] {
  if (!cfg) return [];
  return agents
    .flatMap((a) => {
      const state = liveState(a, cfg, now);
      return state ? [{ a, state }] : [];
    })
    .sort((x, y) => (x.state === y.state ? y.a.at - x.a.at : x.state === "waiting" ? -1 : 1));
}

const fmtTokens = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
const ago = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return s < 60 ? `${s}s ago` : `${Math.round(s / 60)}m ago`;
};

// working: a running clock; waiting: how long it has waited on you
export function Elapsed({ since, state }: { since: number; state: LiveState }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), state === "working" ? 1000 : 30_000);
    return () => clearInterval(t);
  }, [state]);
  const s = Math.max(0, Math.floor((now - since) / 1000));
  if (state === "waiting") return <>waiting {s < 3600 ? `${Math.max(1, Math.round(s / 60))}m` : `${Math.floor(s / 3600)}h`}</>;
  const mm = String(Math.floor(s / 60) % 60).padStart(2, "0");
  const ss = String(s % 60).padStart(2, "0");
  return <>{s >= 3600 ? `${Math.floor(s / 3600)}:` : ""}{mm}:{ss}</>;
}

const dotCls = (state: LiveState) => (state === "working" ? "bg-live" : "bg-wait");

// Row pieces shared by page todos and the settings preview.
export const liveRowCls = (state: LiveState, cfg: AgentPresenceSettings) =>
  cfg.tint ? (state === "working" ? "rounded-md bg-live/[0.07]" : "rounded-md bg-wait/[0.09]") : "";

export const liveRingCls = (state: LiveState, cfg: AgentPresenceSettings) =>
  cfg.marker !== "ring"
    ? null
    : state === "working"
    ? `border-live/40 border-t-live ${cfg.motion ? "motion-safe:animate-spin" : ""}`
    : "border-dashed border-wait";

export function LiveRail({ state, cfg }: { state: LiveState; cfg: AgentPresenceSettings }) {
  if (cfg.marker !== "rail") return null;
  return (
    <span
      aria-hidden="true"
      className={`absolute bottom-1.5 left-2.5 top-1.5 w-[3px] rounded-full ${dotCls(state)} ${
        state === "working" && cfg.motion ? "motion-safe:animate-pulse" : ""
      }`}
    />
  );
}

// The step (or the agent's question) first, then who/model/numbers in the shared AgentLine.
export function LiveLine({ a, state, cfg }: Live & { cfg: AgentPresenceSettings }) {
  if (cfg.activity === "off") return null;
  const f = cfg.fields;
  const what = f.step
    ? state === "waiting" ? a.question && `asks: “${a.question}”` : a.step
    : null;
  return (
    <div
      className={`flex-col pb-1 [overflow-wrap:anywhere] ${
        cfg.activity === "hover" ? "hidden group-focus-within:flex group-hover:flex" : "flex"
      }`}
    >
      {what && (
        <span className={`text-[12px] text-ink-soft ${state === "waiting" ? "italic" : ""}`}>{what}</span>
      )}
      <AgentLine
        agent={f.harness ? a.harness : null}
        name={f.harness ? a.name : null}
        icon={a.icon}
        provider={f.provider ? a.provider : null}
        model={f.model ? a.model : null}
        tokens={f.tokens ? a.tokens : null}
        contextMax={a.context_max}
        when={state === "working" ? ago(Date.now() - a.at) : undefined}
      />
    </div>
  );
}

export function LiveTrail({ a, state, cfg }: Live & { cfg: AgentPresenceSettings }) {
  return (
    <span className="mt-1 flex shrink-0 items-center gap-1.5" title={`${a.name ?? a.harness} · ${a.session_title}`}>
      {cfg.chip && (
        <span
          className={`inline-flex items-center gap-1.5 rounded-md border px-1.5 py-0.5 text-[11px] leading-none text-ink-soft ${
            state === "working" ? "border-live/60" : "border-wait/70"
          }`}
        >
          <PresenceDot state={state} className={cfg.motion ? "motion-safe:animate-pulse" : ""} />
          <b className="font-semibold text-ink">{state === "working" ? "working" : "needs you"}</b>
        </span>
      )}
      {cfg.timer && (
        <span className="inline-flex items-center gap-1 rounded-full border border-chipline/60 px-1.5 py-0.5 font-mono text-[11px] font-semibold tabular-nums text-ink-soft">
          <PresenceDot state={state} />
          <Elapsed since={a.since} state={state} />
        </span>
      )}
    </span>
  );
}

// provider of a model id, for its logo: claude-* → Anthropic, gpt-*/o*/codex → OpenAI
function providerOf(model: string | null | undefined, agent: string | null | undefined): string | undefined {
  const m = (model ?? "").toLowerCase();
  if (m.startsWith("claude") || (!m && agent === "claude")) return "anthropic";
  if (/^(gpt|o\d|codex)/.test(m) || (!m && agent === "codex")) return "openai";
  return undefined;
}

const fmtCost = (usd: number) => (usd < 0.01 ? "<$0.01" : `$${usd.toFixed(2)}`);

// "Ⓐ claude · Ⓐ claude-opus-5-5 · 48.2k tok ▬ · $0.62 · log · now" — who in ink-muted,
// the rest dimmed (ink-faint); shared by live todos and worklog entries
export function AgentLine({ agent, name, icon, provider, model, tokens, contextMax, cost, kind, when }: {
  agent?: string | null;
  name?: string | null; // the session's own name, shown instead of the agent id
  icon?: string | null;
  provider?: string | null; // explicit provider name; else inferred from the model
  model?: string | null;
  tokens?: number | null;
  contextMax?: number | null;
  cost?: number | null;
  kind?: string;
  when?: string;
}) {
  const logo = (provider ? PROVIDER_ICON.get(provider.toLowerCase()) : undefined) ?? providerOf(model, agent);
  // Claude on an Anthropic model (Codex on OpenAI) says it once: the agent's logo + the model
  const vendor = { claude: "anthropic", openai: "openai" }[HARNESS_ICON.get((agent ?? "").toLowerCase()) ?? ""];
  const sameVendor = !!logo && logo === vendor;
  const label = name ?? (sameVendor && model ? null : agent);
  const parts: ReactNode[] = [];
  if (model || (provider && !logo)) {
    parts.push(
      <span key="m" className="inline-flex items-center gap-1 font-mono" title={provider ?? undefined}>
        {logo && !sameVendor && <Svg name={logo} className="h-3 w-3" />}
        {model ?? provider}
      </span>,
    );
  }
  if (tokens != null) {
    const pct = contextMax ? Math.min(100, (tokens / contextMax) * 100) : null;
    parts.push(
      <span
        key="t"
        className="inline-flex items-center gap-1.5 font-mono tabular-nums"
        title={pct !== null
          ? `${fmtTokens(tokens)} of ${fmtTokens(contextMax!)} tokens (${Math.round(pct)}% of the context window)`
          : `${tokens.toLocaleString()} tokens`}
      >
        {fmtTokens(tokens)} tok
        {pct !== null && (
          <ProgressBar value={pct / 100} color="bg-ink-faint" track="bg-card rounded" fill="" className="w-9" />
        )}
      </span>,
    );
  }
  if (cost != null) parts.push(<span key="c" className="font-mono tabular-nums">{fmtCost(cost)}</span>);
  if (kind) parts.push(<span key="k">{kind}</span>);
  if (when) parts.push(<span key="w">{when}</span>);
  if (!agent && !parts.length) return null;
  const lead = agent && (
    <span className="inline-flex items-center gap-1 font-medium text-ink-muted">
      <AgentIcon a={{ harness: agent, icon: icon ?? null }} />
      {label}
    </span>
  );
  return (
    <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] text-ink-faint">
      {lead}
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
  return (
    <AgentLine agent={agent} name={e.agent_name} model={e.model} tokens={e.tokens} cost={e.cost_usd} kind={e.kind} when={when} />
  );
}

// a session joining or leaving a card: one pill in the journal instead of a log line
export function PresencePill({ e, when }: {
  e: { summary: string | null; agent_name?: string | null; agent?: string | null };
  when: string;
}) {
  const joined = (e.summary ?? "").startsWith("joined");
  return (
    <div className="flex flex-col gap-0.5">
      <span className="inline-flex w-fit items-center gap-1.5 rounded-full border border-chipline/70 px-2 py-0.5 text-[11px] text-ink-muted">
        <PresenceDot state={joined ? "working" : "off"} />
        <span className="font-medium text-ink-soft">{e.agent_name ?? e.agent ?? "agent"}</span>
        {e.summary}
      </span>
      <span className="text-[11px] text-ink-faint">{when}</span>
    </div>
  );
}

// Design 4: one line with stacked logos and totals; the per-agent list folds under it.
export function AgentsSummary({ agents }: { agents: AgentSummary[] }) {
  const [open, setOpen] = useState(false);
  if (!agents.length) return <span className="text-[12px] text-ink-faint">none yet</span>;
  const tokens = agents.reduce((n, a) => n + (a.tokens ?? 0), 0);
  const cost = agents.some((a) => a.cost != null) ? agents.reduce((n, a) => n + (a.cost ?? 0), 0) : null;
  const ms = agents.reduce((n, a) => n + a.ms, 0);
  const sep = <span className="text-ink-faint/60">·</span>;
  const dot = (s: AgentSummary["state"]) => (
    <PresenceDot state={s ?? "off"} className="shrink-0" />
  );
  return (
    <div className="flex flex-col gap-1">
      <button
        type="button"
        aria-expanded={open}
        className="flex w-fit items-center gap-1.5 whitespace-nowrap rounded-md px-1 py-0.5 text-left text-[12px] text-ink-soft hover:bg-panel"
        onClick={() => setOpen((v) => !v)}
      >
        <span className="mr-1 flex">
          {agents.slice(0, 4).map((a) => (
            <span
              key={a.key}
              className="-mr-1.5 grid h-5 w-5 place-items-center rounded-full border-2 border-canvas bg-card"
            >
              <AgentIcon a={{ harness: a.agent, icon: null }} />
            </span>
          ))}
        </span>
        <b className="font-semibold">{agents.length} agent{agents.length > 1 ? "s" : ""}</b>
        {tokens > 0 && <>{sep}<span className="tabular-nums">{fmtTokens(tokens)} tok</span></>}
        {ms > 0 && <>{sep}<span>{fmtDuration(ms)}</span></>}
        {cost != null && <>{sep}<span className="tabular-nums">${cost.toFixed(2)}</span></>}
        {agents.some((a) => a.state) && dot(agents.find((a) => a.state)!.state)}
        <svg
          viewBox="0 0 16 16"
          aria-hidden="true"
          className={`h-3.5 w-3.5 shrink-0 text-ink-muted transition-transform ${open ? "rotate-180" : ""}`}
        >
          <path d="M4 6l4 4 4-4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      {open && (
        <div className="flex min-w-0 flex-col gap-1 pl-1">
          {agents.map((a) => (
            // one line per agent: a long name or model truncates, the numbers never wrap
            <div key={a.key} className="flex min-w-0 items-center gap-2 whitespace-nowrap text-[12px]">
              <AgentIcon a={{ harness: a.agent, icon: null }} />
              <b title={a.key} className="min-w-0 truncate font-semibold text-ink-soft">{a.key}</b>
              {a.model && <span title={a.model} className="min-w-0 truncate text-ink-faint">{a.model}</span>}
              <span className="flex-1" />
              {a.tokens != null && <span className="tabular-nums text-ink-muted">{fmtTokens(a.tokens)}</span>}
              {a.ms > 0 && <span className="text-[11px] text-ink-faint">{fmtDuration(a.ms)}</span>}
              {dot(a.state)}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
