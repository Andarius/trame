// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/agents/BotWiring.tsx (licenses/trame-MIT.txt).
import { type ReactNode, useMemo, useState } from "react";
import type { CanvasShape, Point } from "../reconciler/canvas";
import { modeOf, PROVIDER_NAME } from "./agent-run";
import {
  type Bot,
  type BotRun,
  type BotStats,
  listBotSchedules,
  listBotWebhooks,
  usePoll,
  useTriggerActions,
} from "./bot-api.ts";
import { BotAvatar, type BotState, Glyph, Switch, TRIGGER_TONE } from "./bot-faces.tsx";
import { botFolder, folderName } from "./bot-stats.ts";
import { timeAgo } from "./bot-ui.tsx";
import type { RunFilter } from "./BotPage.tsx";
import { BotTriggers } from "./BotTriggers.tsx";

const TRIG_W = 190, BOT_W = 230, OUT_W = 200, NODE_H = 56, BOT_H = 100, PAD = 24, H = 340;
const NODE = "absolute flex flex-row items-center gap-2.5 rounded-xl border bg-panel px-3 py-2.5 text-left shadow-md";
const CLICK = "cursor-pointer hover:border-copper/60 hover:bg-hover";

type Node = {
  key: string;
  glyph: Parameters<typeof Glyph>[0]["name"];
  title: string;
  sub: string;
  on: boolean;
  show?: RunFilter; // clicking shows these runs
  hint?: string;
  aside?: ReactNode; // a control on the node itself
};

// a horizontal S-curve between two points, as a polyline
export const curve = (x1: number, y1: number, x2: number, y2: number): Point[] => {
  const mx = (x1 + x2) / 2;
  return Array.from({ length: 33 }, (_, i) => {
    const t = i / 32, u = 1 - t;
    const b = [u * u * u, 3 * u * u * t, 3 * u * t * t, t * t * t];
    return [b[0] * x1 + b[1] * mx + b[2] * mx + b[3] * x2, b[0] * y1 + b[1] * y1 + b[2] * y2 + b[3] * y2];
  });
};

// a polyline cut into dashes
export function dashes(points: Point[], on = 4, off = 4): Point[][] {
  const out: Point[][] = [];
  let run: Point[] = [points[0]];
  let drawing = true, left = on;
  for (let i = 1; i < points.length; i++) {
    let [x, y] = points[i - 1];
    const [tx, ty] = points[i];
    let dist = Math.hypot(tx - x, ty - y);
    while (dist > left) {
      const f = left / dist;
      x += (tx - x) * f;
      y += (ty - y) * f;
      dist -= left;
      if (drawing) {
        run.push([x, y]);
        out.push(run);
        run = [];
      } else run = [[x, y]];
      drawing = !drawing;
      left = drawing ? on : off;
    }
    left -= dist;
    if (drawing) run.push([tx, ty]);
  }
  if (drawing && run.length > 1) out.push(run);
  return out;
}

// What starts the bot on the left, the bot, what its runs give back on the right: each node acts or shows its runs.
export function BotWiring(
  { bot, state, runs, stats, reload, onShow, onOpenRun, onSettings, width: pageWidth = 860 }: {
    bot: Bot;
    state: BotState;
    runs: BotRun[] | null;
    stats: BotStats | null;
    reload: () => void;
    onShow: (f: RunFilter) => void;
    onOpenRun: (run: string) => void;
    onSettings: () => void;
    width?: number;
  },
) {
  const { notice, error, copy, toggleSlack } = useTriggerActions(bot, reload);
  const schedules = usePoll(() => listBotSchedules(bot.id), 15_000, bot.id);
  const webhooks = usePoll(() => listBotWebhooks(bot.id), 15_000, bot.id);
  const [width, setWidth] = useState(860);
  const w = Math.max(680, width);
  const activeSchedules = (schedules.data ?? []).filter((s) => s.enabled);
  const activeWebhooks = (webhooks.data ?? []).filter((wh) => wh.enabled);

  const count = (k: keyof BotStats["sources"]) => (stats?.sources[k] ? ` · ${stats.sources[k]} in 30 d` : "");
  const stop = (e: { stopPropagation: () => void }) => e.stopPropagation();
  const lastHook = runs?.find((r) => r.source === "hook");
  const triggers: Node[] = [
    {
      key: "slack",
      glyph: "slack",
      title: "Slack",
      sub: `${bot.slackApp ? `@${bot.slackApp.botName || bot.name}` : "not connected"}${count("slack")}`,
      on: bot.slack,
      show: { source: "slack" },
      hint: "show its Slack runs",
      aside: (
        <span className="flex" onClick={stop}>
          <Switch on={bot.slack} label={bot.slack ? "stop Slack mentions" : "start on Slack mentions"} onChange={toggleSlack} />
        </span>
      ),
    },
    {
      key: "hook",
      glyph: "hook",
      title: activeWebhooks.length > 0 ? `Webhooks (${activeWebhooks.length})` : "Hook",
      sub: activeWebhooks.length > 0
        ? `${activeWebhooks.map((wh) => wh.provider).join(" · ")}${count("hook")}`
        : lastHook
        ? `last call ${timeAgo(lastHook.startedAt)}${count("hook")}`
        : "never called",
      on: true,
      show: { source: "hook" },
      hint: "show its hook & webhook runs",
      aside: (
        <button
          type="button"
          title="copy the hook command"
          className="rounded-md border border-chipline px-1.5 py-0.5 text-[10.5px] text-ink-soft hover:border-copper hover:text-copper"
          onClick={(e) => (stop(e), void copy(false))}
        >
          Copy
        </button>
      ),
    },
    { key: "relay", glyph: "relay", title: "Relay", sub: "coming soon", on: false },
    {
      key: "clock",
      glyph: "clock",
      title: activeSchedules.length > 0 ? `Schedule (${activeSchedules.length})` : "Schedule",
      sub: activeSchedules.length > 0
        ? `${activeSchedules[0].cron}${count("schedule")}`
        : "no schedule yet",
      on: activeSchedules.length > 0,
      show: { source: "schedule" },
      hint: "show its scheduled runs",
    },
  ];
  const outcomes: Node[] = [
    {
      key: "thread",
      glyph: "slack",
      title: "Reply in thread",
      sub: "status card + Stop",
      on: bot.slack,
      show: { source: "slack" },
      hint: "show the runs answered in Slack",
    },
    {
      key: "changes",
      glyph: "branch",
      title: `Changes in ${bot.cwd ? folderName(bot.cwd) : "its workspace"}`,
      sub: stats ? `${stats.success} finished · ${stats.error} failed` : "commits or a pull request",
      on: true,
      show: { outcome: "success" },
      hint: "show the finished runs",
    },
    { key: "answer", glyph: "relay", title: "Answer the asker", sub: "via relay · coming soon", on: false },
  ];

  const botX = (w - BOT_W) / 2, botY = (H - BOT_H) / 2, botMid = botY + BOT_H / 2;
  const outX = w - PAD - OUT_W;
  const trigY = (i: number) => 22 + i * ((H - 44 - NODE_H) / (triggers.length - 1));
  const outY = (i: number) => 44 + i * ((H - 88 - NODE_H) / (outcomes.length - 1));
  const mode = bot.provider === "claude" ? modeOf(bot.mode)?.label : null;
  const hasSchedules = activeSchedules.length > 0;

  const lines = useMemo(() => {
    const shapes: CanvasShape[] = [];
    for (let x = 0; x < w; x += 18) for (let y = 0; y < H; y += 18) shapes.push({ kind: "circle", x, y, radius: 0.9, color: "line" });
    const wire = (points: Point[], on: boolean, color: string) => {
      for (const part of on ? [points] : dashes(points)) {
        shapes.push({ kind: "path", points: part, stroke: 1.6, color, opacity: on ? 1 : 0.6 });
      }
    };
    triggers.forEach((t, i) =>
      wire(
        curve(PAD + TRIG_W, trigY(i) + NODE_H / 2, botX, botMid - 9 + i * 6),
        t.on,
        t.key === "clock" && t.on ? "live" : "chipline",
      )
    );
    outcomes.forEach((o, i) => wire(curve(botX + BOT_W, botMid - 6 + i * 6, outX, outY(i) + NODE_H / 2), o.on, o.on ? "copper" : "chipline"));
    return shapes;
  }, [w, bot.slack, stats === null, hasSchedules]);

  return (
    <div className="flex shrink-0 flex-col px-7 py-[18px]">
      <div
        id="bot-wiring"
        className="relative shrink-0 overflow-hidden rounded-xl border border-line"
        style={{ height: H }}
        onLayout={(box) => setWidth(box.width)}
      >
        <canvas className="pointer-events-none absolute inset-0" style={{ width: w, height: H }} draw={lines} aria-hidden="true" />
        {triggers.map((t, i) => (
          <WireNode key={t.key} n={t} x={PAD} y={trigY(i)} w={TRIG_W} onShow={onShow}>
            <span className={`flex h-[30px] w-[30px] shrink-0 items-center justify-center rounded-lg ${TRIGGER_TONE[t.glyph as keyof typeof TRIGGER_TONE]}`}>
              <Glyph name={t.glyph} className="h-4 w-4" />
            </span>
          </WireNode>
        ))}
        <button
          id="bot-wiring-bot"
          type="button"
          title="edit this bot"
          className={`${NODE} ${CLICK} border-copper/55 px-4 py-3.5`}
          style={{ left: botX, top: botY, width: BOT_W, height: BOT_H }}
          onClick={onSettings}
        >
          <BotAvatar bot={bot} size="m" state={state} />
          <div className="min-w-0 text-[12.5px]">
            <span className="block truncate text-[15px] font-semibold text-ink">{bot.name}</span>
            <span className="block truncate text-[11px] text-ink-faint">
              {PROVIDER_NAME[bot.provider]}
              {mode && ` · ${mode}`} · {botFolder(bot)}
            </span>
            <span className="block text-[11px] text-ink-faint">
              {state === "idle" ? "idle" : state === "working" ? `${Math.max(bot.working, 1)} running` : "needs you"}
            </span>
          </div>
        </button>
        {outcomes.map((o, i) => (
          <WireNode key={o.key} n={o} x={outX} y={outY(i)} w={OUT_W} onShow={onShow}>
            <span className="flex h-[22px] w-[22px] shrink-0 items-center justify-center rounded-md bg-active-row text-ink-soft">
              <Glyph name={o.glyph} />
            </span>
          </WireNode>
        ))}
      </div>
      {(notice || error) && (
        <div className={`mt-2 text-[11.5px] ${error ? "text-blocked" : "text-ink-muted"}`}>{error ?? notice}</div>
      )}
      <div className="mt-2 text-[11px] text-ink-faint">Click a node to see its runs; the bot opens its settings.</div>
      <BotTriggers
        bot={bot}
        webhooks={webhooks.data ?? []}
        schedules={schedules.data ?? []}
        reloadTriggers={() => (webhooks.reload(), schedules.reload(), reload())}
        onOpenRun={onOpenRun}
        width={pageWidth}
      />
    </div>
  );
}

function WireNode(
  { n, x, y, w, children, onShow }: {
    n: Node;
    x: number;
    y: number;
    w: number;
    children: ReactNode;
    onShow: (f: RunFilter) => void;
  },
) {
  const body = (
    <>
      {children}
      <div className="min-w-0 flex-1 text-[12.5px] text-ink">
        <span className="block truncate">{n.title}</span>
        <span className="block truncate text-[11px] text-ink-faint">{n.sub}</span>
      </div>
      {n.aside}
    </>
  );
  const style = { left: x, top: y, width: w, height: NODE_H };
  if (!n.show) {
    return (
      <div className={`${NODE} border-line opacity-50`} style={style} title={n.sub}>
        {body}
      </div>
    );
  }
  return (
    <div
      id={`bot-wire-${n.key}`}
      role="button"
      tabIndex={0}
      title={n.hint}
      className={`${NODE} ${CLICK} border-line ${n.on ? "" : "opacity-60"}`}
      style={style}
      onClick={() => onShow(n.show!)}
    >
      {body}
    </div>
  );
}
