import { useState } from "react";
import type { AgentPresenceSettings, LiveAgent } from "../api";
import { seg } from "../modals/modal-ui";
import { LiveCheck, LiveLine, LiveRail, liveRowCls, LiveTrail } from "../agents/live";
import type { Live } from "../agents/presence";
import { Card, ChipToggle, Row, Stepper, track, type Status } from "./settings-ui";

const FIELDS = [["harness", "Harness"], ["provider", "Provider"], ["model", "Model"], ["tokens", "Tokens"], ["step", "Last step"]] as const;
const DETAILS = [["chip", "Pulsing chip"], ["tint", "Tint"], ["timer", "Timer"], ["motion", "Animations"]] as const;
const now = Date.now();
const sample = (a: Partial<LiveAgent>): LiveAgent => ({
  session_id: "", state: "working", harness: "", name: null, icon: null, provider: null, model: null, tokens: null,
  context_max: null, step: null, question: null, page_id: null, block_id: null, since: now, at: now, session_title: "", links: [], ...a,
});
const SAMPLES: (Live & { text: string })[] = [
  {
    text: "SSE AES-256 on every S3 bucket, in tofu", state: "working",
    a: sample({ harness: "claude-code", provider: "Anthropic", model: "Opus 5.5", tokens: 48_213, context_max: 200_000,
      step: "Edit tofu/modules/s3/main.tf", since: now - 252_000, at: now - 12_000, session_title: "s3-sse" }),
  },
  {
    text: "k3s secrets encryption in etcd", state: "waiting",
    a: sample({ state: "waiting", harness: "codex", provider: "OpenAI", model: "gpt-5.5-codex", tokens: 131_904, context_max: 200_000,
      question: "rotate the existing secrets now or at next deploy?", since: now - 18 * 60_000, session_title: "k3s-etcd" }),
  },
];

// mirrors normalize_agent_presence in settings.rs
const clampMinutes = (p: AgentPresenceSettings) => {
  const clamp = (v: number, def: number, lo: number, hi: number) =>
    Number.isFinite(v) && v > 0 ? Math.min(hi, Math.max(lo, Math.round(v))) : def;
  const liveMinutes = clamp(p.liveMinutes, 2, 1, 30);
  return { liveMinutes, staleMinutes: clamp(p.staleMinutes, 30, Math.max(5, liveMinutes), 240) };
};

// Settings › Agents › On your todos: each change saves the whole block, marked on the row that changed
export function PresenceCard({ value, onSave, status }: {
  value: AgentPresenceSettings;
  onSave: (id: string, value: AgentPresenceSettings) => void;
  status: (id: string) => Status;
}) {
  const set = (id: string, patch: Partial<AgentPresenceSettings>) => {
    const next = { ...value, ...patch };
    onSave(id, { ...next, ...clampMinutes(next) });
  };
  return (
    <Card title="ON YOUR TODOS">
      <Row id="marker" label="Status marker" help="How a todo shows an agent working on it." scope="machine" status={status("marker")}>
        <div className={track}>
          {([["ring", "Spinning checkbox"], ["rail", "Gutter rail"]] as const).map(([m, name]) => (
            <button key={m} type="button" aria-pressed={value.marker === m} className={seg(value.marker === m)} onClick={() => set("marker", { marker: m })}>{name}</button>
          ))}
        </div>
      </Row>
      <Row id="activity" label="Activity line" help="Under the todo: what the agent is doing." scope="machine" status={status("activity")} wide>
        <div className="flex flex-row flex-wrap items-center gap-3">
          <div className={track}>
            {([["always", "Always"], ["hover", "Hover"], ["off", "Off"]] as const).map(([a, name]) => (
              <button key={a} type="button" aria-pressed={value.activity === a} className={seg(value.activity === a)} onClick={() => set("activity", { activity: a })}>{name}</button>
            ))}
          </div>
          <div className="flex flex-row flex-wrap items-center gap-1.5">
            {FIELDS.map(([k, name]) => (
              <ChipToggle key={k} on={value.fields[k]} label={name} onChange={(v) => set("activity", { fields: { ...value.fields, [k]: v } })} />
            ))}
          </div>
        </div>
      </Row>
      <Row id="rowStyle" label="Row" help="How the todo's row moves while an agent works." scope="machine" status={status("rowStyle")}>
        <div className="flex flex-row flex-wrap justify-end gap-1.5">
          {DETAILS.map(([k, name]) => <ChipToggle key={k} on={value[k]} label={name} onChange={(v) => set("rowStyle", { [k]: v })} />)}
        </div>
      </Row>
      <Row id="liveStale" label="Live, then stale" help="Minutes since an agent was last seen before it shows as live, then as stale." scope="machine" status={status("liveStale")}>
        <Stepper id="settings-live-minutes" value={value.liveMinutes} min={1} max={30} label="live minutes" onCommit={(n) => set("liveStale", { liveMinutes: n })} />
        <span className="text-[11.5px] text-ink-faint">then</span>
        <Stepper id="settings-stale-minutes" value={value.staleMinutes} min={Math.max(5, value.liveMinutes)} max={240} label="stale minutes" onCommit={(n) => set("liveStale", { staleMinutes: n })} />
        <span className="text-[11.5px] text-ink-faint">min</span>
      </Row>
      <div id="settings-presence-preview" className="flex flex-col px-4 py-3">
        <div className="flex flex-col rounded-lg border border-line bg-canvas px-1 py-1.5">
          {SAMPLES.map((s) => <Preview key={s.text} value={value} sample={s} />)}
          <div className="flex flex-row items-start gap-2 py-0.5 pl-6 pr-2.5 text-[14px]">
            <span className="mt-[7px] h-3 w-3 shrink-0 rounded-full border-[1.5px] border-copper" />
            <span className="py-1 text-ink">Falco + Falcosidekick to Alertmanager</span>
          </div>
        </div>
      </div>
    </Card>
  );
}

// sample todos drawn by the same pieces as page todos, with the unsaved settings
function Preview({ value, sample }: { value: AgentPresenceSettings; sample: Live & { text: string } }) {
  const [hover, setHover] = useState(false);
  return (
    <div className={`group relative flex flex-row items-start gap-2 py-0.5 pl-6 pr-2.5 text-[14px] ${liveRowCls(sample.state, value)}`}
      onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}>
      <LiveRail state={sample.state} cfg={value} />
      <span className="mt-[7px] flex shrink-0"><LiveCheck state={sample.state} cfg={value} /></span>
      <div className="flex min-w-0 flex-1 flex-col">
        <span className="py-1 text-ink">{sample.text}</span>
        <LiveLine a={sample.a} state={sample.state} cfg={value} hover={hover} />
      </div>
      <LiveTrail a={sample.a} state={sample.state} cfg={value} />
    </div>
  );
}
