import type { ReactNode } from "react";

// inline SVG with hardcoded colors — the span version relied on the --color-copper
// var and color-mix opacity, one of which the Linux WebKitGTK webview drops (logo
// rendered invisible). SVG with literal hex is bulletproof across both webviews.
// debug builds get a blue mark so a dev window can't pass for the installed app
export function LogoMark({ debug = false }: { debug?: boolean }) {
  return (
    <svg
      width="26"
      height="26"
      viewBox="0 0 26 26"
      aria-hidden="true"
      className="shrink-0"
    >
      <rect width="26" height="26" rx="7" fill={debug ? "#5b8fd6" : "#c98a63"} />
      <rect
        x="6"
        y="11"
        width="14"
        height="3.5"
        rx="1.75"
        fill="#120e0b"
        fillOpacity="0.85"
      />
      <rect
        x="11.5"
        y="6"
        width="3.5"
        height="14"
        rx="1.75"
        fill="#120e0b"
        fillOpacity="0.55"
      />
    </svg>
  );
}

// `right`: the panel on the right (the docked card details)
export function SidebarIcon({ size = 15, right = false }: { size?: number; right?: boolean }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      aria-hidden="true"
    >
      <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="2" />
      <path d={right ? "M10 2.75v10.5" : "M6 2.75v10.5"} />
    </svg>
  );
}

export function ChartIcon({ size = 16 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path d="M2 13.5h12" />
      <path d="M4.5 11V8" />
      <path d="M8 11V4" />
      <path d="M11.5 11V6.5" />
    </svg>
  );
}

export function BoardIcon({ size = 16 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <rect x="2.5" y="2.5" width="11" height="11" rx="2" />
      <path d="M5.5 5.5v5" />
      <path d="M8 5.5v2.5" />
      <path d="M10.5 5.5v3.5" />
    </svg>
  );
}

// a robot head: the Bots view in the rail
export function BotIcon({ size = 16 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <rect x="2.5" y="5" width="11" height="8.5" rx="2.5" />
      <path d="M8 2.5V5" />
      <path d="M6 9v.5" />
      <path d="M10 9v.5" />
    </svg>
  );
}

export function CalendarIcon({ size = 16 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <rect x="2.5" y="3.5" width="11" height="10" rx="1.5" />
      <path d="M2.5 6.5h11" />
      <path d="M5.5 2v3" />
      <path d="M10.5 2v3" />
    </svg>
  );
}

export function GroupIcon() {
  return (
    <svg
      width="15"
      height="15"
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      aria-hidden="true"
    >
      <rect x="2" y="2.5" width="12" height="4" rx="1" />
      <rect x="2" y="9.5" width="12" height="4" rx="1" />
    </svg>
  );
}

// inline SVG (not a glyph): the Unicode gear renders as a colored emoji on WKWebView
// and as tofu with the FE0E text selector on WebKitGTK — neither is acceptable
export function GearIcon({ size = 15 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="3" />
      <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z" />
    </svg>
  );
}

// two sliders: a list's view options (grouping)
export function SlidersIcon({ size = 15 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.4"
      strokeLinecap="round"
      aria-hidden="true"
    >
      <path d="M5 2v6.2M5 11.8V14M11 2v1.7M11 7.3V14" />
      <circle cx="5" cy="10" r="1.8" />
      <circle cx="11" cy="5.5" r="1.8" />
    </svg>
  );
}

// a shell prompt: ›_ drawn, since the glyphs render tiny on WebKitGTK
export function TerminalIcon({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="shrink-0">
      <rect x="1.5" y="2.5" width="13" height="11" rx="2" strokeWidth="1.2" />
      <path d="M4.5 6l2 2-2 2M8.5 10.5h3" />
    </svg>
  );
}

// a git branch: a worktree's checkout
export function FolderIcon({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" aria-hidden="true" className="shrink-0">
      <path d="M1.75 4.25a1 1 0 0 1 1-1h3.1l1.4 1.5h6a1 1 0 0 1 1 1v6.5a1 1 0 0 1-1 1H2.75a1 1 0 0 1-1-1z" />
    </svg>
  );
}

export function BranchIcon({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="shrink-0">
      <circle cx="4.5" cy="3.5" r="1.5" />
      <circle cx="4.5" cy="12.5" r="1.5" />
      <circle cx="11.5" cy="5.5" r="1.5" />
      <path d="M4.5 5v6M11.5 7c0 2.5-2 3.5-7 4" />
    </svg>
  );
}

// a pushpin: kept at the top
export function PinIcon({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="shrink-0">
      <path d="M6 2h4M7 2v4L4.5 9h7L9 6V2M8 9v5" />
    </svg>
  );
}

// a pull request: two branches merging
export function PrIcon({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="shrink-0">
      <circle cx="4" cy="3.5" r="1.5" />
      <circle cx="4" cy="12.5" r="1.5" />
      <circle cx="12" cy="12.5" r="1.5" />
      <path d="M4 5v6M12 11V7a2 2 0 0 0-2-2H7.5M9 3.5 7.5 5 9 6.5" />
    </svg>
  );
}

// terminal dock toolbar
function DockSvg({ size, children }: { size: number; children: ReactNode }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {children}
    </svg>
  );
}
export const SplitRightIcon = ({ size = 16 }: { size?: number }) => (
  <DockSvg size={size}>
    <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="1.5" />
    <path d="M8 2.75v10.5" />
  </DockSvg>
);
export const SplitDownIcon = ({ size = 16 }: { size?: number }) => (
  <DockSvg size={size}>
    <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="1.5" />
    <path d="M1.75 8h12.5" />
  </DockSvg>
);
// a window with an arrow leaving it: show this shell in a window of its own
export const PopOutIcon = ({ size = 16 }: { size?: number }) => (
  <DockSvg size={size}>
    <path d="M7 2.75H3.25a1.5 1.5 0 0 0-1.5 1.5v8.5a1.5 1.5 0 0 0 1.5 1.5h8.5a1.5 1.5 0 0 0 1.5-1.5V9" />
    <path d="M9.5 2.5h4v4M13.5 2.5 7.5 8.5" />
  </DockSvg>
);
// a window with its bottom strip filled: back into the dock
export const DockIcon = ({ size = 16 }: { size?: number }) => (
  <DockSvg size={size}>
    <rect x="1.75" y="2.75" width="12.5" height="10.5" rx="1.5" />
    <path d="M1.75 9.5h12.5M8 5v3M6.5 6.5 8 8l1.5-1.5" />
  </DockSvg>
);
export const MaximizeIcon = ({ size = 16, restore = false }: { size?: number; restore?: boolean }) => (
  <DockSvg size={size}>
    {restore
      ? <path d="M6.5 2.5v4h-4M9.5 13.5v-4h4M6.5 6.5 2 2M9.5 9.5 14 14" />
      : <path d="M9.5 2.5h4v4M6.5 13.5h-4v-4M13.5 2.5 9 7M2.5 13.5 7 9" />}
  </DockSvg>
);
export const ChevronIcon = ({ size = 16, up = false }: { size?: number; up?: boolean }) => (
  <DockSvg size={size}>
    <path d={up ? "M4 10l4-4 4 4" : "M4 6l4 4 4-4"} />
  </DockSvg>
);
export const PlusIcon = ({ size = 16 }: { size?: number }) => (
  <DockSvg size={size}>
    <path d="M8 3v10M3 8h10" />
  </DockSvg>
);

// a device by kind: laptop, desktop or server
export function DeviceIcon({ kind, size = 13 }: { kind?: string; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" className="shrink-0">
      {kind === "laptop"
        ? <><rect x="3" y="3.5" width="10" height="7" rx="1" /><path d="M1.5 12.5h13" /></>
        : kind === "server"
        ? <><rect x="2.5" y="2.5" width="11" height="4.5" rx="1" /><rect x="2.5" y="9" width="11" height="4.5" rx="1" /><path d="M5 4.75h.01M5 11.25h.01" /></>
        : <><rect x="1.75" y="2.5" width="12.5" height="8.5" rx="1" /><path d="M6 13.5h4M8 11v2.5" /></>}
    </svg>
  );
}

// agent menu actions
export const LinkIcon = ({ size = 14 }: { size?: number }) => (
  <DockSvg size={size}><path d="M6.5 9.5l3-3M7 4.5l1-1a2.5 2.5 0 0 1 3.5 3.5l-1 1M9 11.5l-1 1A2.5 2.5 0 0 1 4.5 9l1-1" /></DockSvg>
);
export const ForkIcon = ({ size = 14 }: { size?: number }) => (
  <DockSvg size={size}><circle cx="4.5" cy="3.5" r="1.5" /><circle cx="11.5" cy="3.5" r="1.5" /><circle cx="8" cy="12.5" r="1.5" /><path d="M4.5 5v1.5c0 1.5 3.5 2 3.5 4.5M11.5 5v1.5c0 1.5-3.5 2-3.5 4.5" /></DockSvg>
);
export const MoonIcon = ({ size = 14 }: { size?: number }) => (
  <DockSvg size={size}><path d="M13 9.5A5.5 5.5 0 1 1 6.5 3a4.5 4.5 0 0 0 6.5 6.5z" /></DockSvg>
);
export const PlayIcon = ({ size = 14 }: { size?: number }) => (
  <DockSvg size={size}><path d="M5 3.5v9l7-4.5z" /></DockSvg>
);
export const StopIcon = ({ size = 14 }: { size?: number }) => (
  <DockSvg size={size}><circle cx="8" cy="8" r="5.5" /><rect x="6" y="6" width="4" height="4" rx=".5" /></DockSvg>
);
export const CloseIcon = ({ size = 14 }: { size?: number }) => (
  <DockSvg size={size}><path d="M4 4l8 8M12 4l-8 8" /></DockSvg>
);
export const AgentViewIcon = ({ size = 14 }: { size?: number }) => (
  <DockSvg size={size}><path d="M3 3.5h10a1 1 0 0 1 1 1v6a1 1 0 0 1-1 1H7l-3 2.5v-2.5H3a1 1 0 0 1-1-1v-6a1 1 0 0 1 1-1z" /><path d="M5 6.5h6M5 8.5h4" /></DockSvg>
);

// tool windows on the right stripe of the Terminals view
export const CardIcon = ({ size = 14 }: { size?: number }) => (
  <DockSvg size={size}><rect x="2.5" y="3" width="11" height="10" rx="1.5" /><path d="M5 6.5h6M5 9.5h4" /></DockSvg>
);
export const ChecklistIcon = ({ size = 14 }: { size?: number }) => (
  <DockSvg size={size}><path d="M2.5 4.5l1 1 2-2M2.5 10.5l1 1 2-2M8 4.5h5.5M8 10.5h5.5" /></DockSvg>
);
// an agent's runs (subagents, forks, workers, /advices): a small tree
export const RunsIcon = ({ size = 14 }: { size?: number }) => (
  <DockSvg size={size}><circle cx="4" cy="3.5" r="1.5" /><circle cx="12" cy="8" r="1.5" /><circle cx="12" cy="12.5" r="1.5" /><path d="M4 5v6.5a1 1 0 0 0 1 1h5.5M4 8h6.5" /></DockSvg>
);
// Settings' nav: the keymap, the sync hub, embeds and About
export const KeyboardIcon = ({ size = 14 }: { size?: number }) => (
  <DockSvg size={size}><rect x="1.5" y="4" width="13" height="8" rx="1.5" /><path d="M4 7h1M7 7h1M10 7h2M5 9.5h6" /></DockSvg>
);
export const SyncIcon = ({ size = 14 }: { size?: number }) => (
  <DockSvg size={size}><path d="M3 6.5a5 5 0 0 1 9-1.5M13 9.5a5 5 0 0 1-9 1.5M12.5 2.5V5H10M3.5 13.5V11H6" /></DockSvg>
);
export const EmbedIcon = ({ size = 14 }: { size?: number }) => (
  <DockSvg size={size}><rect x="2" y="3" width="12" height="10" rx="1.5" /><path d="M2 6h12M6.5 8.5L5 10l1.5 1.5M9.5 8.5L11 10l-1.5 1.5" /></DockSvg>
);
export const InfoIcon = ({ size = 14 }: { size?: number }) => (
  <DockSvg size={size}><circle cx="8" cy="8" r="6" /><path d="M8 7.25v4M8 5v.25" /></DockSvg>
);
// an app window with a spark: the Artifacts view in the rail
export const ArtifactIcon = ({ size = 16 }: { size?: number }) => (
  <DockSvg size={size}><rect x="2" y="2.5" width="12" height="11" rx="2" /><path d="M2 5.5h12M8 7.5l.8 1.7 1.7.8-1.7.8L8 12.5l-.8-1.7-1.7-.8 1.7-.8z" /></DockSvg>
);
export const TrashIcon = ({ size = 14 }: { size?: number }) => (
  <DockSvg size={size}><path d="M3 4.5h10M6.5 4.5V3h3v1.5M4.5 4.5l.5 8.5h6l.5-8.5M7 7v3.5M9 7v3.5" /></DockSvg>
);
