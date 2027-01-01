// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/agents/AllBots.tsx (licenses/trame-MIT.txt).
import { type ReactNode, useRef, useState } from "react";
import type { HostRef } from "../reconciler";
import type { CanvasShape, Point } from "../reconciler/canvas";
import {
  type Bot,
  botRuns,
  botsActivity,
  type BotRun,
  formatImportSummary,
  importConfig,
  readJsonFile,
  useBots,
  usePoll,
} from "./bot-api.ts";
import { BotAvatar, botState, Glyph } from "./bot-faces.tsx";
import { groupBots } from "./bot-groups.ts";
import { heatLevel, mondayMark, pct, sumSources } from "./bot-stats.ts";
import { Button, EmptyState, ErrorNote, timeAgo } from "./bot-ui.tsx";
import { CARD, SOURCE } from "./BotPage.tsx";
import { GroupHeading, useBotsBoard, useBotSections } from "./Bots.tsx";

const DAYS = 28;
const LEVEL = ["", "0.35", "0.6", "0.95"];
const LEVEL_LIGHT = ["", "45%", "50%", "58%"];
const NAME_W = 150, OK_W = 56, GAP = 3;

// Every bot over four weeks: a heatmap per bot, outcomes, where work comes from, what needs you.
export function AllBots({ onOpenBot, onOpenRun, onNew }: {
  onOpenBot: (bot: string) => void;
  onOpenRun: (run: string) => void;
  onNew: () => void;
}) {
  const { bots, loaded, reload } = useBots(true);
  const file = useRef<HostRef>(null);
  const [importMsg, setImportMsg] = useState<string | null>(null);
  const [importErr, setImportErr] = useState<string | null>(null);
  const onImport = async (picked: File | undefined) => {
    if (!picked) return;
    setImportErr(null);
    setImportMsg(null);
    try {
      const res = await importConfig(await readJsonFile(picked));
      reload();
      setImportMsg(formatImportSummary(res));
    } catch (e) {
      setImportErr(e instanceof Error ? e.message : String(e));
    }
  };
  const importInput = (
    <input
      ref={file}
      type="file"
      accept="application/json,.json"
      className="hidden"
      onChange={(e) => (void onImport(e.target.files?.[0]), (e.target.value = ""))}
    />
  );
  const [sections] = useBotSections();
  // an empty section has nothing to show here
  const groups = groupBots(useBotsBoard(), bots, sections).filter((g) => g.bots.length > 0);
  const [width, setWidth] = useState(0);
  const activity = usePoll(() => botsActivity(DAYS), 30_000, "activity");
  // only the bots with a run asking you something: which runs, for the Needs you list
  const asking = bots.filter((b) => b.waiting > 0);
  const waiting = usePoll(
    () => Promise.all(asking.map((b) => botRuns(b.id, 20).then((rs) => rs.filter((r) => !r.remote && r.needsYou).map((r) => ({ bot: b, run: r }))))),
    5000,
    asking.map((b) => b.id).join(),
  );
  if (!loaded) return null;
  if (!bots.length) {
    return (
      <div className="flex flex-col items-start gap-3 px-7 py-7 text-[13px] text-ink-muted">
        No bots yet. A bot is an agent that Slack, a hook or you start in one folder.
        <div className="flex flex-row items-center gap-2">
          <Button variant="primary" onClick={onNew}>New bot</Button>
          <Button id="bots-import" onClick={() => file.current?.click()}>Import…</Button>
        </div>
        {importInput}
        {importErr && <ErrorNote>{importErr}</ErrorNote>}
        {importMsg && <span className="text-[12px] text-ink-soft">{importMsg}</span>}
      </div>
    );
  }
  const byBot = new Map((activity.data ?? []).map((a) => [a.bot, a]));
  const max = Math.max(1, ...(activity.data ?? []).flatMap((a) => a.daily.map((d) => d.runs)));
  const days = activity.data?.[0]?.daily.map((d) => d.day) ?? [];
  const runs = (activity.data ?? []).reduce((n, a) => n + a.runs, 0);
  const success = (activity.data ?? []).reduce((n, a) => n + a.success, 0);
  const failed = (activity.data ?? []).reduce((n, a) => n + a.daily.reduce((m, d) => m + d.failed, 0), 0);
  const other = Math.max(0, runs - success - failed);
  const sources = sumSources((activity.data ?? []).map((a) => a.sources));
  const needs = (waiting.data ?? []).flat();
  const stacked = width - 48 < 768; // upstream's @3xl container breakpoint
  const cell = Math.max(8, Math.floor((width - 48 - NAME_W - OK_W - GAP * (DAYS + 1)) / DAYS));

  return (
    <div id="all-bots" className="flex min-h-full w-full shrink-0 flex-col bg-canvas px-6 py-5" onLayout={(box) => setWidth(box.width)}>
      <div className="mb-3.5 flex flex-row items-center gap-2">
        <span className="text-[18px] font-semibold text-ink">Bots · last 4 weeks</span>
        <Button id="bots-import" size="sm" className="ml-auto" onClick={() => file.current?.click()}>Import…</Button>
        {importInput}
      </div>
      {importErr && <ErrorNote className="mb-3">{importErr}</ErrorNote>}
      {importMsg && <div className="mb-3 text-[12px] text-ink-soft">{importMsg}</div>}
      {activity.error && !activity.data && <ErrorNote className="mb-3">{activity.error}</ErrorNote>}
      <div className="flex flex-col" style={{ gap: GAP }}>
        <div className="flex flex-row items-center" style={{ gap: GAP }}>
          <div style={{ width: NAME_W }} />
          {(days.length ? days : Array.from({ length: DAYS }, () => "")).map((d, i) => (
            <div key={d || i} className="text-center text-[10px] text-ink-faint" style={{ width: cell }}>{d && mondayMark(d)}</div>
          ))}
          <div className="text-right text-[10px] text-ink-faint" style={{ width: OK_W }}>ok</div>
        </div>
        {groups.map((group) => [
          (groups.length > 1 || group.project !== null || group.section !== null) && (
            <GroupHeading key={group.section ?? `project-${group.project?.id ?? "none"}`} group={group} sections={sections.length > 0}
              className="pt-2 text-[11px] font-medium text-ink-muted" />
          ),
          ...group.bots.map((b) => {
          const a = byBot.get(b.id);
          const ok = a ? pct(a.success, a.runs) : null;
          return (
            <div key={b.id} className="flex flex-row items-center" style={{ gap: GAP }}>
              <BotName bot={b} onOpen={() => onOpenBot(b.id)} />
              {(a?.daily ?? Array.from({ length: DAYS }, (_, i) => ({ day: String(i), runs: 0, failed: 0 }))).map((d) => {
                const l = heatLevel(d, max);
                return (
                  <div
                    key={d.day}
                    title={a ? `${d.day}: ${d.runs} run${d.runs === 1 ? "" : "s"}${d.failed ? `, ${d.failed} failed` : ""}` : undefined}
                    className={`rounded-[3px] ${l === "x" ? "bg-blocked" : l === 0 ? "bg-line-soft" : ""}`}
                    style={{
                      width: cell,
                      height: cell,
                      ...(typeof l === "number" && l > 0
                        ? { background: `hsl(${b.hue} ${50 + l * 5}% ${LEVEL_LIGHT[l]} / ${LEVEL[l]})` }
                        : {}),
                    }}
                  />
                );
              })}
              <div className="text-right text-[12px] text-ink-soft" style={{ width: OK_W }}>{ok == null ? "—" : `${ok}%`}</div>
            </div>
          );
          }),
        ])}
      </div>
      <div className={`mt-5 flex gap-3 ${stacked ? "flex-col" : "flex-row"}`}>
        <div className={`${CARD} min-w-0 p-3.5 ${stacked ? "" : "flex-1"}`}>
          <span className="mb-2 mt-0 text-[12px] font-medium text-ink-muted block">Outcomes</span>
          {runs
            ? (
              <div className="flex flex-row items-center gap-3.5">
                <Donut parts={[[success, "live"], [other, "wait"], [failed, "blocked"]]} />
                <div className="flex flex-col gap-0.5 text-[12px] text-ink-soft">
                  <Legend tone="bg-live" text={`${pct(success, runs)}% finished`} />
                  <Legend tone="bg-wait" text={`${pct(other, runs)}% stopped or running`} />
                  <Legend tone="bg-blocked" text={`${pct(failed, runs)}% failed`} />
                </div>
              </div>
            )
            : <EmptyState block className="text-[12px]">No runs in four weeks.</EmptyState>}
        </div>
        <div className={`${CARD} min-w-0 p-3.5 ${stacked ? "" : "flex-1"}`}>
          <span className="mb-2 mt-0 text-[12px] font-medium text-ink-muted block">Where work comes from</span>
          {runs
            ? (
              <div className="flex flex-row flex-wrap gap-1.5">
                {(Object.keys(SOURCE) as (keyof typeof SOURCE)[]).filter((k) => sources[k] > 0).map((k) => (
                  <span
                    key={k}
                    className="flex flex-row items-center gap-1.5 rounded-full border border-chipline px-2 py-[2px] text-[11px] text-ink-soft"
                  >
                    <Glyph name={SOURCE[k].glyph} className="h-3.5 w-3.5" />
                    {SOURCE[k].label} {pct(sources[k], runs)}%
                  </span>
                ))}
              </div>
            )
            : <EmptyState block className="text-[12px]">Nothing yet.</EmptyState>}
        </div>
        <div className={`${CARD} min-w-0 p-3.5 ${stacked ? "" : "flex-1"}`}>
          <span className="mb-2 mt-0 text-[12px] font-medium text-ink-muted block">Needs you</span>
          {needs.length
            ? needs.map(({ bot, run }) => <NeedsYou key={run.id} bot={bot} run={run} onOpen={() => onOpenRun(run.id)} />)
            : <EmptyState block className="text-[12px]">Nothing waits on you.</EmptyState>}
        </div>
      </div>
    </div>
  );
}

function BotName({ bot, onOpen }: { bot: Bot; onOpen: () => void }) {
  return (
    <button
      id={`all-bots-open-${bot.id}`}
      type="button"
      title={bot.cwd ?? bot.workspace}
      className="flex min-w-0 flex-row items-center gap-2 rounded-md text-left text-[12.5px] font-medium text-ink hover:text-copper"
      style={{ width: NAME_W }}
      onClick={onOpen}
    >
      <BotAvatar bot={bot} state={botState(bot) === "idle" ? null : botState(bot)} ring="border-canvas" />
      <span className="truncate">{bot.name}</span>
    </button>
  );
}

function NeedsYou({ bot, run, onOpen }: { bot: Bot; run: BotRun; onOpen: () => void }) {
  return (
    <div className="flex flex-row items-center gap-2.5 py-1">
      <BotAvatar bot={bot} size="m" state="needs you" />
      <div className="min-w-0 flex-1">
        <span className="block truncate text-[12.5px] font-semibold text-ink">{bot.name}</span>
        <div className="truncate text-[11.5px] text-ink-faint">{run.summary} · {timeAgo(run.startedAt)}</div>
      </div>
      <Button variant="primary" size="sm" onClick={onOpen}>Open</Button>
    </div>
  );
}

function Legend({ tone, text }: { tone: string; text: ReactNode }) {
  return (
    <span className="flex flex-row items-center gap-1.5">
      <span className={`h-[7px] w-[7px] rounded-full ${tone}`} />
      {text}
    </span>
  );
}

const SIZE = 64, OUTER = 32, HOLE = 21;
// a ring of shares
function Donut({ parts }: { parts: [number, string][] }) {
  const total = parts.reduce((n, [v]) => n + v, 0) || 1;
  let at = 0;
  const arc = (a: number, b: number, r: number): Point[] => {
    const count = Math.max(2, Math.ceil((b - a) * 24));
    return Array.from({ length: count + 1 }, (_, i) => {
      const t = a + ((b - a) * i) / count - Math.PI / 2;
      return [SIZE / 2 + r * Math.cos(t), SIZE / 2 + r * Math.sin(t)];
    });
  };
  const shapes: CanvasShape[] = [];
  for (const [value, color] of parts) {
    const from = (at / total) * 2 * Math.PI;
    at += value;
    const to = (at / total) * 2 * Math.PI;
    if (value > 0) shapes.push({ kind: "path", points: [...arc(from, to, OUTER), ...arc(from, to, HOLE).reverse()], color });
  }
  return <canvas className="shrink-0" style={{ width: SIZE, height: SIZE }} draw={shapes} role="img" aria-label="outcomes" />;
}
