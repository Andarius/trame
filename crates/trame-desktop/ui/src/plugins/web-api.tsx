import type { ReactNode } from "react";
import type { PropType } from "../api";
import { tokenizeCode, type CodeToken } from "../md/code-tokens";
import { readMarks } from "../page/todo-marks";
import { createPortal, type HostRef } from "../reconciler";
import { flow } from "./jsx-runtime";
import { FieldRow as HostFieldRow } from "./web-api-controls";

export type { BlockViewProps, CardFace, FrontendPlugin, PanelProps, PluginBlock, PluginBlockData } from "./types";
export { openPluginSettings, usePluginEnabled, useResolvedTheme, type Resolved } from "./web-api-state";
export {
  getPlugins, getPluginSettings, getProjects, getUdb, listUdbs, openInBrowser,
  savePluginSettings, setPluginEnabled, updatePage,
} from "../api";
export type { Block, PageDetail, Project, Session, UdbMeta, UdbProp } from "../api";
export {
  Button, EmptyState, EntityIcon, ErrorNote, Field, FIELD_LABEL,
  IconButton, MENU_LABEL, MenuRow, SECTION_LABEL, StatusDot, TextArea, TextInput, timeAgo,
} from "./web-api-controls";
export { appConfirm, Modal, Popover, Select } from "./web-api-overlays";
export {
  CodeInput, type CodeCommand, type CodeCompletion, type CodeMark, type CodeOption, type CodeRange, type CodeState,
} from "./web-api-code";
export { createPortal };

export const version = 1;
export const capabilities = Object.freeze([
  "panel", "sidebar-column", "settings", "portal", "theme", "block", "page-header", "card-badge", "code-input",
]);

/** A card field row; its value lays out as the web's block content: inline boxes keep their width. */
export function FieldRow({ label, children }: { label: string; children: ReactNode }) {
  const value = flow("div", { children });
  return <HostFieldRow label={label}><div className={value.className as string | undefined}>{value.children as ReactNode}</div></HostFieldRow>;
}

export function SidebarColumn({ column, children }: { column?: HostRef | null; children: ReactNode }) {
  return column ? createPortal(children, column) : children;
}

export function markOfContent(content: unknown[], key: string): string | null {
  for (const block of content) {
    if (typeof block !== "object" || block === null) continue;
    const { text } = block as { text?: unknown };
    if (typeof text !== "string") continue;
    const mark = readMarks(text)[key];
    if (typeof mark === "string" && mark) return mark;
  }
  return null;
}

export const TYPE_GLYPH: Record<PropType, string> & Record<string, string> = {
  title: "Aa", text: "≡", number: "#", select: "▾", multi_select: "≔", date: "◷", url: "↗",
  checkbox: "☑", relation: "⇄", formula: "ƒ", rollup: "∑",
};

const tokenClasses: Record<Exclude<CodeToken["kind"], "plain">, string> = {
  comment: "text-ink-muted",
  keyword: "text-copper",
  string: "text-active",
  number: "text-paused",
};

export function highlightCode(code: string, language: string): ReactNode[] {
  return tokenizeCode(code, language).map(({ kind, text }, index) => (
    kind === "plain" ? text : <span key={index} className={tokenClasses[kind]}>{text}</span>
  ));
}
