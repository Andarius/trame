// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/agents/bot-faces.tsx (licenses/trame-MIT.txt).
import { type CSSProperties, useEffect, useState } from "react";
import Icon from "../components/lucide";
import { AgentIcon } from "../term/controls";
import { saveImage } from "../reconciler/services";
import { termToken } from "../term/term-api";
import { type Bot, botImageUrl } from "./bot-api.ts";
import { runLabel } from "./bot-stats.ts";
import type { BotRun } from "./bot-types.ts";
import { artStyle, botArtSvg, flatFaceSvg, svgUri } from "./bot-art.ts";
import type { Face } from "./bot-api.ts";

// the generated avatars, one row per style
export const FACE_STYLES: { name: string; faces: Face[] }[] = [
  { name: "Face", faces: ["f1", "f2", "f3", "f4"] },
  { name: "Sprite", faces: ["s1", "s2", "s3", "s4"] },
  { name: "Chip", faces: ["c1", "c2", "c3", "c4"] },
  { name: "Blot", faces: ["b1", "b2", "b3", "b4"] },
];

export type Glyph =
  | "slack" | "hook" | "relay" | "clock" | "hand" | "play" | "folder" | "branch" | "person" | "people" | "download"
  | "auto" | "manual" | "acceptEdits" | "plan" | "lock" | "unlock" | "warn"
  | "ignored" | "rejected" | "duplicate" | "skipped";
type Node = [string, Record<string, string | number>];
const p = (d: string): Node => ["path", { d }];
const circle = (cx: number, cy: number, r: number): Node => ["circle", { cx, cy, r }];
const rect = (x: number, y: number, width: number, height: number, rx: number): Node => ["rect", { x, y, width, height, rx }];
const GLYPHS: Record<Glyph, Node[]> = {
  slack: [
    p("M4 6.5a2.5 2.5 0 0 1 2.5-2.5h11A2.5 2.5 0 0 1 20 6.5v8a2.5 2.5 0 0 1-2.5 2.5H10l-4.5 3.5V17H6.5A2.5 2.5 0 0 1 4 14.5z"),
    p("M10 8l-1 6M14 8l-1 6M8.5 9.8h7M8 12.3h7"),
  ],
  hook: [
    p("M9 7a3 3 0 1 1 3.9 2.9L10 15"),
    p("M6.2 13.5A3 3 0 1 0 9 18h6"),
    p("M15 18a3 3 0 1 0 1.9-5.3L13.5 7"),
  ],
  relay: [circle(5, 12, 2.2), circle(19, 6, 2.2), circle(19, 18, 2.2), p("M7 11l10-4M7 13l10 4")],
  clock: [circle(12, 12, 8.5), p("M12 7.5V12l3 2")],
  hand: [p("M6 12l5 5 8-10")],
  person: [circle(12, 8.5, 3.5), p("M5 19.5a7 7 0 0 1 14 0")],
  people: [circle(9, 9, 3), circle(16.5, 10, 2.4), p("M3.5 19a5.5 5.5 0 0 1 11 0M15 14.2a4.5 4.5 0 0 1 5.5 4.8")],
  download: [p("M12 4.5v10M7.5 10.5l4.5 4.5 4.5-4.5M5 19.5h14")],
  play: [["path", { d: "M8 5.5v13l10.5-6.5z", fill: "currentColor", stroke: "none" }]],
  folder: [p("M3.5 7.5a2 2 0 0 1 2-2h4l2 2h7a2 2 0 0 1 2 2v7.5a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z")],
  // sandboxed, not sandboxed
  lock: [rect(5, 10.5, 14, 9.5, 2), p("M8.5 10.5V7.8a3.5 3.5 0 0 1 7 0v2.7")],
  unlock: [rect(5, 10.5, 14, 9.5, 2), p("M8.5 10.5V7.8a3.5 3.5 0 0 1 6.8-1.2")],
  warn: [p("M10.3 4.4 2.8 17.6a2 2 0 0 0 1.7 3h15a2 2 0 0 0 1.7-3L13.7 4.4a2 2 0 0 0-3.4 0zM12 9.5v4M12 17h.01")],
  // permission modes
  auto: [p("M12 3.5l1.9 4.6 4.6 1.9-4.6 1.9L12 16.5l-1.9-4.6L5.5 10l4.6-1.9zM18 15.5l.8 1.9 1.9.8-1.9.8-.8 1.9-.8-1.9-1.9-.8 1.9-.8z")],
  manual: [
    p("M12 3.5l7 2.8v5.4c0 4.2-3 7.4-7 8.8-4-1.4-7-4.6-7-8.8V6.3z"),
    p("M10 10.2a2 2 0 1 1 2.7 1.9c-.5.2-.7.6-.7 1.1v.4M12 16v.1"),
  ],
  acceptEdits: [p("M14.5 5.5l4 4L9 19H5v-4z"), p("M12.5 7.5l4 4")],
  plan: [p("M9 6.5h10M9 12h10M9 17.5h10"), p("M4.5 6l1 1 1.8-2M4.5 11.5l1 1 1.8-2M5 17.5h1")],
  // what a bot did with an incoming event, besides starting a run (play)
  ignored: [p("M6 12h12")],
  rejected: [p("M7 7l10 10M17 7L7 17")],
  duplicate: [rect(8.5, 8.5, 11, 11, 2), p("M5.5 15V6.5a1 1 0 0 1 1-1H15")],
  skipped: [p("M5 17V9.5a3 3 0 0 1 3-3h10.5M15 3l3.5 3.5L15 10")],
  branch: [circle(7, 6, 2.2), circle(7, 18, 2.2), circle(17, 8, 2.2), p("M7 8.2v7.6M17 10.2c0 4-6 3-9.2 6")],
};

// a trigger, source or outcome glyph, stroked in the text color
export function Glyph({ name, className = "h-3 w-3" }: { name: Glyph; className?: string }) {
  return <Icon iconNode={GLYPHS[name]} strokeWidth={1.8} className={`shrink-0 ${className}`} />;
}

const flat = (hue: number) => `hsl(${hue} 42% 58%)`;
// a wash of the hue, for the bot page's hero
export const hueWash = (hue: number, alpha = 0.16): CSSProperties => ({
  background: `linear-gradient(180deg, hsl(${hue} 60% 50% / ${alpha}), transparent 75%)`,
});

const PX = { s: 26, m: 40, l: 72, xl: 96 } as const;
const RADIUS = { s: "rounded-[8px]", m: "rounded-[12px]", l: "rounded-[19px]", xl: "rounded-[23px]" } as const;

// The generated avatar filling its box: a flat face on the hue, or a drawing with no tile.
function BotFace({ face, hue, detail, box }: { face: Face | null; hue: number; detail: boolean; box: number }) {
  const f = face ?? "f1";
  if (artStyle(f)) return <img src={svgUri(botArtSvg(f, hue, detail, box * 2))} alt="" style={{ width: box, height: box }} />;
  const inner = Math.round(box * 0.62);
  return <img src={svgUri(flatFaceSvg(f, inner * 2))} alt="" style={{ width: inner, height: inner }} />;
}

const ICON = 512;
const ICON_BG = "#14161b"; // the app's panel, behind a drawing with no tile
// the bot's avatar at Slack's icon size, as SVG markup to rasterize
function botIconSvg(bot: Pick<Bot, "hue" | "face">) {
  const face = bot.face ?? "f1";
  const art = artStyle(face)
    ? botArtSvg(face, bot.hue, true, 400).replace("<svg ", '<svg x="56" y="56" ')
    : flatFaceSvg(face, 318).replace("<svg ", '<svg x="97" y="97" ');
  const fill = artStyle(face) ? ICON_BG : flat(bot.hue);
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${ICON}" height="${ICON}" viewBox="0 0 ${ICON} ${ICON}"><rect width="${ICON}" height="${ICON}" fill="${fill}"/>${art}</svg>`;
}

// Save the bot's icon (its uploaded image, else its drawn face) as `<name>.png` through the host's save dialog; false when cancelled.
export async function downloadBotIcon(bot: Pick<Bot, "id" | "name" | "hasImage" | "hue" | "face">) {
  let data: Uint8Array | string = botIconSvg(bot);
  let type = "image/svg+xml";
  if (bot.hasImage) {
    const r = await fetch(botImageUrl(bot.id, await termToken(), imageEpoch.get(bot.id)));
    if (!r.ok) throw new Error(`image: ${r.status}`);
    type = r.headers.get("content-type")?.split(";")[0] ?? "image/png";
    data = new Uint8Array(await r.arrayBuffer());
  }
  return saveImage(data, { type, size: ICON, name: `${bot.name}.png` });
}

let tokenNow: string | null = null;
// the app token for <img> URLs, which can't send the header
export function useTermTokenValue() {
  const [token, setToken] = useState(tokenNow);
  useEffect(() => {
    if (!token) void termToken().then((t) => setToken((tokenNow = t)), () => {});
  }, [token]);
  return token;
}
// bumped on a change so every avatar refetches
const imageEpoch = new Map<string, number>();
export const bumpBotImage = (id: string) => imageEpoch.set(id, (imageEpoch.get(id) ?? 0) + 1);

export type BotState = "working" | "needs you" | "idle";
// what a bot is doing now, from its live counts and, on its page, its recent runs
export const botState = (bot: Pick<Bot, "working" | "waiting">, runs: BotRun[] | null = null): BotState =>
  bot.waiting > 0 || runs?.some((r) => r.needsYou)
    ? "needs you"
    : bot.working > 0 || runs?.some((r) => runLabel(r) === "working")
    ? "working"
    : "idle";
const DOT: Record<BotState, string> = { working: "bg-live", "needs you": "bg-wait", idle: "bg-ink-faint" };

// A bot's generated avatar, or its uploaded image; with a run-state dot and the agent's logo in a corner.
export function BotAvatar(
  { bot, size = "s", state, provider, ring = "border-panel" }: {
    bot: Pick<Bot, "id" | "hue" | "face" | "hasImage" | "provider">;
    size?: keyof typeof PX;
    state?: BotState | null;
    provider?: boolean;
    ring?: string; // the dot's border, to match the background it sits on
  },
) {
  const token = useTermTokenValue();
  const big = size === "l" || size === "xl";
  const box = PX[size];
  const image = bot.hasImage && token && bot.id;
  const tile = !image && !artStyle(bot.face ?? "f1");
  return (
    <span
      className={`relative flex shrink-0 items-center justify-center ${RADIUS[size]}`}
      style={{ width: box, height: box, ...(tile ? { backgroundColor: flat(bot.hue) } : {}) }}
    >
      {image
        ? <img src={botImageUrl(bot.id, token, imageEpoch.get(bot.id))} alt="" className={`object-cover ${RADIUS[size]}`} style={{ width: box, height: box }} />
        : <BotFace face={bot.face} hue={bot.hue} detail={size !== "s"} box={box} />}
      {state && (
        <span
          title={state}
          className={`absolute rounded-full ${ring} ${DOT[state]} ${
            big ? "-bottom-0.5 -right-0.5 h-3.5 w-3.5 border-[3px]" : "-bottom-0.5 -right-0.5 h-[9px] w-[9px] border-2"
          }`}
        />
      )}
      {provider && (
        <span className="absolute -left-[3px] -top-[3px] flex h-[18px] w-[18px] items-center justify-center rounded-[5px] border border-line bg-panel">
          <AgentIcon a={{ harness: bot.provider, icon: null }} size={12} />
        </span>
      )}
    </span>
  );
}

// each trigger's tile tint
export const TRIGGER_TONE = {
  slack: "bg-chart-5/15 text-chart-5",
  hook: "bg-copper/15 text-copper",
  relay: "bg-chart-7/15 text-chart-7",
  clock: "bg-live/15 text-live",
} as const;

// an on/off switch, copper when on
export function Switch(
  { on, onChange, disabled, label }: { on: boolean; onChange?: (on: boolean) => void; disabled?: boolean; label: string },
) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={on}
      aria-label={label}
      title={label}
      disabled={disabled}
      className={`relative h-[17px] w-[30px] shrink-0 rounded-full disabled:opacity-40 ${on ? "bg-copper" : "bg-chipline"}`}
      onClick={() => onChange?.(!on)}
    >
      <span
        className={`absolute top-[2px] h-[13px] w-[13px] rounded-full ${on ? "left-[15px] bg-copper-ink" : "left-[2px] bg-ink"}`}
      />
    </button>
  );
}
