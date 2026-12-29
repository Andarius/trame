// Adapted from Trame app/web/src/ui/icons.tsx at v0.37.0 (licenses/trame-MIT.txt); 16px-grid icons drawn on the 24px lucide host.
import Icon from "../components/lucide";
import { agentMark } from "../term/agent-mark";

type Node = [string, Record<string, string | number>];

// scale the 16px grid up to the host's 24px viewBox
function grid(nodes: Node[], size: number, strokeWidth: number, className?: string) {
  const scaled = nodes.map(([tag, attrs]): Node => [tag, { ...attrs, transform: "scale(1.5)" }]);
  return <Icon iconNode={scaled} size={size} strokeWidth={strokeWidth} className={`shrink-0 ${className ?? ""}`.trim()} />;
}
const dock = (nodes: Node[]) => ({ size = 14 }: { size?: number }) => grid(nodes, size, 1.4);
const p = (d: string): Node => ["path", { d }];
const circle = (cx: number, cy: number, r: number): Node => ["circle", { cx, cy, r }];
const rect = (x: number, y: number, width: number, height: number, rx: number): Node => ["rect", { x, y, width, height, rx }];

// full screen: corners pointing out; open, corners pointing in
export const ExpandIcon = ({ open }: { open: boolean }) =>
  grid([p(open ? "M2 6h4V2M14 6h-4V2M2 10h4v4M14 10h-4v4" : "M6 2H2v4M10 2h4v4M6 14H2v-4M10 14h4v-4")], 14, 1.6);

// a faint ring with a solid top arc, as `border-live/40 border-t-live` draws it; spun while it works
export const LiveRing = ({ size = 10, spin = false, className = "" }: { size?: number; spin?: boolean; className?: string }) => (
  <Icon
    iconNode={[["circle", { cx: 12, cy: 12, r: 10.2, opacity: 0.4 }], ["path", { d: "M4.79 4.79A10.2 10.2 0 0 1 19.21 4.79" }]]}
    size={size}
    strokeWidth={36 / size}
    className={`shrink-0 text-live ${spin ? "animate-spin" : ""} ${className}`.trim()}
  />
);

// a faint ring filled clockwise from the top to `pct` percent, as a usage gauge
export function UsageRing({ pct, size = 13, className = "" }: { pct: number; size?: number; className?: string }) {
  const f = Math.min(Math.max(pct, 0), 100) / 100;
  const a = 2 * Math.PI * f, r = 9;
  const arc: Node = f >= 1
    ? circle(12, 12, r)
    : p(`M12 3A${r} ${r} 0 ${f > 0.5 ? 1 : 0} 1 ${(12 + r * Math.sin(a)).toFixed(2)} ${(12 - r * Math.cos(a)).toFixed(2)}`);
  return (
    <Icon iconNode={[["circle", { cx: 12, cy: 12, r, opacity: 0.3 }], ...(f > 0 ? [arc] : [])]} size={size} strokeWidth={3.2}
      className={`shrink-0 ${className}`.trim()} />
  );
}

// a device by kind: laptop, desktop or server
export function DeviceIcon({ kind, size = 13 }: { kind?: string; size?: number }) {
  const nodes: Node[] = kind === "laptop"
    ? [rect(3, 3.5, 10, 7, 1), p("M1.5 12.5h13")]
    : kind === "server"
    ? [rect(2.5, 2.5, 11, 4.5, 1), rect(2.5, 9, 11, 4.5, 1), p("M5 4.75h.01M5 11.25h.01")]
    : [rect(1.75, 2.5, 12.5, 8.5, 1), p("M6 13.5h4M8 11v2.5")];
  return grid(nodes, size, 1.3);
}

// agent menu actions
export const LinkIcon = dock([p("M6.5 9.5l3-3M7 4.5l1-1a2.5 2.5 0 0 1 3.5 3.5l-1 1M9 11.5l-1 1A2.5 2.5 0 0 1 4.5 9l1-1")]);
export const TagIcon = dock([p("M2.5 3v4.6l6 6 5-5-6-6H3a.5.5 0 0 0-.5.5z"), circle(5.3, 5.4, 0.9)]);
export const ForkIcon = dock([circle(4.5, 3.5, 1.5), circle(11.5, 3.5, 1.5), circle(8, 12.5, 1.5), p("M4.5 5v1.5c0 1.5 3.5 2 3.5 4.5M11.5 5v1.5c0 1.5-3.5 2-3.5 4.5")]);
// a fork leaves its agent's branch for the top of the list, and goes back under it
export const DetachIcon = dock([p("M12.5 13H8a3.5 3.5 0 0 1-3.5-3.5V3"), p("M2 5.5 4.5 3 7 5.5")]);
export const NestIcon = dock([p("M4.5 3v4.5A3.5 3.5 0 0 0 8 11h5.5"), p("M11 8.5l2.5 2.5-2.5 2.5")]);
export const HandoffIcon = dock([circle(3.5, 8, 1.75), p("M7.5 8h6M11 5.5 13.5 8 11 10.5")]);
// a screen with an arrow leaving it
export const MoveMachineIcon = dock([p("M8 2.5H3a1 1 0 0 0-1 1v6.5a1 1 0 0 0 1 1h9a1 1 0 0 0 1-1V8.5M5.5 13.5h4M8.5 7l5-5M10 2h3.5v3.5")]);
export const MoonIcon = dock([p("M13 9.5A5.5 5.5 0 1 1 6.5 3a4.5 4.5 0 0 0 6.5 6.5z")]);
export const PlayIcon = dock([p("M5 3.5v9l7-4.5z")]);
export const RestartIcon = dock([p("M12.5 8A4.5 4.5 0 1 1 11 4.6"), p("M11.5 2v3h-3")]);
export const StopIcon = dock([circle(8, 8, 5.5), rect(6, 6, 4, 4, 0.5)]);
export const ArchiveIcon = dock([rect(2, 2.5, 12, 3, 0.75), p("M3 5.5v7a1 1 0 0 0 1 1h8a1 1 0 0 0 1-1v-7M6.5 8.5h3")]);
export const CloseIcon = dock([p("M4 4l8 8M12 4l-8 8")]);
export const AgentViewIcon = dock([p("M3 3.5h10a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H7l-3 2.5v-2.5H3a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1z"), p("M5 6.5h6M5 8.5h4")]);

// tool windows on the right stripe of the Terminals view
export const AllToolsIcon = dock([rect(2, 2, 5, 5, 1), rect(9, 2, 5, 5, 1), rect(2, 9, 5, 5, 1), rect(9, 9, 5, 5, 1)]);
export const CardIcon = dock([rect(2.5, 3, 11, 10, 1.5), p("M5 6.5h6M5 9.5h4")]);
export const ChecklistIcon = dock([p("M2.5 4.5l1 1 2-2M2.5 10.5l1 1 2-2M8 4.5h5.5M8 10.5h5.5")]);
// an agent's runs (subagents, forks, workers, /advices): a small tree
export const RunsIcon = dock([circle(4, 3.5, 1.5), circle(12, 8, 1.5), circle(12, 12.5, 1.5), p("M4 5v6.5a1 1 0 0 0 1 1h5.5M4 8h6.5")]);

// the rail's views
export const ChartIcon = ({ size = 16 }: { size?: number }) => dock([p("M2 13.5h12M4.5 11V8M8 11V4M11.5 11V6.5")])({ size });
export const BoardIcon = ({ size = 16 }: { size?: number }) => dock([rect(2.5, 2.5, 11, 11, 2), p("M5.5 5.5v5M8 5.5v2.5M10.5 5.5v3.5")])({ size });
// a robot head: the Bots view in the rail
export const BotIcon = ({ size = 16 }: { size?: number }) => dock([rect(2.5, 5, 11, 8.5, 2.5), p("M8 2.5V5M6 9v.5M10 9v.5")])({ size });
export const CalendarIcon = ({ size = 16 }: { size?: number }) => dock([rect(2.5, 3.5, 11, 10, 1.5), p("M2.5 6.5h11M5.5 2v3M10.5 2v3")])({ size });

// terminal dock and sidebar
export const TerminalIcon = dock([rect(1.5, 2.5, 13, 11, 2), p("M4.5 6l2 2-2 2M8.5 10.5h3")]);
export const FolderIcon = dock([p("M1.75 4.25a1 1 0 0 1 1-1h3.1l1.4 1.5h6a1 1 0 0 1 1 1v6.5a1 1 0 0 1-1 1H2.75a1 1 0 0 1-1-1z")]);
export const BranchIcon = dock([circle(4.5, 3.5, 1.5), circle(4.5, 12.5, 1.5), circle(11.5, 5.5, 1.5), p("M4.5 5v6M11.5 7c0 2.5-2 3.5-7 4")]);
export const PinIcon = dock([p("M6 2h4M7 2v4L4.5 9h7L9 6V2M8 9v5")]);
export const PrIcon = dock([circle(4, 3.5, 1.5), circle(4, 12.5, 1.5), circle(12, 12.5, 1.5), p("M4 5v6M12 11V7a2 2 0 0 0-2-2H7.5M9 3.5 7.5 5 9 6.5")]);
export const SplitRightIcon = dock([rect(1.75, 2.75, 12.5, 10.5, 1.5), p("M8 2.75v10.5")]);
export const SplitDownIcon = dock([rect(1.75, 2.75, 12.5, 10.5, 1.5), p("M1.75 8h12.5")]);
export const PlusIcon = dock([p("M8 3v10M3 8h10")]);
// the terminal's right-click menu
export const CopyIcon = dock([rect(5.25, 5.25, 8.5, 8.5, 1.5), p("M10.75 5.25V3.75a1.5 1.5 0 0 0-1.5-1.5h-5.5a1.5 1.5 0 0 0-1.5 1.5v5.5a1.5 1.5 0 0 0 1.5 1.5h1.5")]);
export const PasteIcon = dock([rect(3.25, 3.25, 9.5, 11, 1.5), rect(5.75, 1.75, 4.5, 3, 1)]);
// a window of its own, and back into the dock
export const PopOutIcon = dock([p("M7 2.75H3.25a1.5 1.5 0 0 0-1.5 1.5v8.5a1.5 1.5 0 0 0 1.5 1.5h8.5a1.5 1.5 0 0 0 1.5-1.5V9"), p("M9.5 2.5h4v4M13.5 2.5 7.5 8.5")]);
export const DockIcon = dock([rect(1.75, 2.75, 12.5, 10.5, 1.5), p("M1.75 9.5h12.5M8 5v3M6.5 6.5 8 8l1.5-1.5")]);
export const ChevronIcon = ({ size = 16, up = false }: { size?: number; up?: boolean }) =>
  grid([p(up ? "M4 10l4-4 4 4" : "M4 6l4 4 4-4")], size, 1.4);
// a fold's arrow: right while folded, down on the group's hover while open; drawn, as ▸ sits off the text's middle
export const FoldMark = ({ folded }: { folded: boolean }) => (
  <span aria-hidden="true" className={folded ? "" : "opacity-0 group-hover/fold:opacity-100"}>
    {grid([p(folded ? "M6 4l4 4-4 4" : "M4 6l4 4 4-4")], 10, 1.8)}
  </span>
);
export const MaximizeIcon = ({ size = 16, restore = false }: { size?: number; restore?: boolean }) =>
  grid([p(restore ? "M6.5 2.5v4h-4M9.5 13.5v-4h4M6.5 6.5 2 2M9.5 9.5 14 14" : "M9.5 2.5h4v4M6.5 13.5h-4v-4M13.5 2.5 9 7M2.5 13.5 7 9")], size, 1.4);
export const SidebarIcon = ({ size = 15, right = false }: { size?: number; right?: boolean }) =>
  grid([rect(1.75, 2.75, 12.5, 10.5, 2), p(right ? "M10 2.75v10.5" : "M6 2.75v10.5")], size, 1.4);

// a list's grouping menu: two vertical sliders
export const SlidersIcon = ({ size = 15 }: { size?: number }) =>
  grid([p("M5 2v6.2M5 11.8V14M11 2v1.7M11 7.3V14"), circle(5, 10, 1.8), circle(11, 5.5, 1.8)], size, 1.4);

// the turn mark ✻ (eight teardrop spokes), drawn so it can spin while a turn works
const SPOKE = "M12 11.3C10.8 8.9 10.5 5.8 10.9 3.8a1.1 1.1 0 0 1 2.2 0c.4 2 .1 5.1-1.1 7.5z";
export const TurnMarkIcon = ({ size = 11, className = "" }: { size?: number; className?: string }) => (
  <Icon
    iconNode={[0, 45, 90, 135, 180, 225, 270, 315].map((a) => ["path", { d: SPOKE, fill: "currentColor", stroke: "none", transform: `rotate(${a} 12 12)` }])}
    size={size}
    className={`shrink-0 ${className}`.trim()}
  />
);

// Settings' nav: the keymap, the sync hub, embeds and About
export const KeyboardIcon = dock([rect(1.5, 4, 13, 8, 1.5), p("M4 7h1M7 7h1M10 7h2M5 9.5h6")]);
export const SyncIcon = dock([p("M3 6.5a5 5 0 0 1 9-1.5M13 9.5a5 5 0 0 1-9 1.5M12.5 2.5V5H10M3.5 13.5V11H6")]);
export const EmbedIcon = dock([rect(2, 3, 12, 10, 1.5), p("M2 6h12M6.5 8.5L5 10l1.5 1.5M9.5 8.5L11 10l-1.5 1.5")]);
export const InfoIcon = dock([circle(8, 8, 6), p("M8 7.25v4M8 5v.25")]);

// a bot's sandbox tools: the GitHub mark (16px grid), Sentry and Grafana (24px), and the marks of Vibe and Z.AI for their keys
export const GITHUB = "M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8z";
const mark = (node: Node, size: number, className: string) => (
  <Icon iconNode={[node]} size={size} strokeWidth={2} className={`shrink-0 ${className}`} />
);
export function ToolIcon({ name, size = 14 }: { name: string; size?: number }) {
  if (name === "gh") return mark(["path", { d: GITHUB, fill: "currentColor", stroke: "none", transform: "scale(1.5)" }], size, "text-ink-soft");
  if (name === "sentry") {
    return mark(p("M2 20h5a5 5 0 0 0-3-5l2-3.5a9 9 0 0 1 5 8.5h4A13 13 0 0 0 8 8l3-5h2l9 16-1 1h-3"), size, "text-[#ad97ff]");
  }
  if (name === "gcx") {
    const d = "M20 7l-4-2-2-3-4 3-5 1v4l-3 3 3 4 2 3 5 2c5 0 9-4 9-9S17 5 13 6c-5 0-8 5-6 9 2 5 10 4 10-1 0-4-5-5-6-2-.5 2 1 3 2 2";
    return mark(p(d), size, "text-[#ed9747]");
  }
  if (name === "vibe" || name === "zai") return <img src={agentMark(name)} width={size} height={size} className="shrink-0" alt="" />;
  return <span className="flex text-ink-soft"><TerminalIcon size={size} /></span>;
}
