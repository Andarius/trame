// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/sessions/SessionSort.tsx (licenses/trame-MIT.txt).
import type { BoardData, Group, Session, StatusDef } from "../api";
import { pagesById, projectOf, sessionTagKeys, storyOf } from "../tree";
import { sectionOf, sortSections } from "./tag-sections";

export const SORT_FIELDS = {
  priority: "Priority",
  title: "Session",
  status: "Status",
  location: "Location",
  branch: "Branch",
  touched: "Touched",
};

export type SortKey = keyof typeof SORT_FIELDS;
export type Sort = { key: SortKey; dir: 1 | -1 };
export type SessionBoard = Pick<BoardData, "pages" | "projects" | "sessions" | "statuses" | "stories">;

export const DEFAULT_SORT: Sort[] = [{ key: "touched", dir: -1 }];

const BUILTIN_STATUSES = [
  { key: "active", label: "Active", color: "#7bd88f", terminal: false },
  { key: "paused", label: "Paused", color: "#e3c567", terminal: false },
  { key: "blocked", label: "Blocked", color: "#e06c75", terminal: false },
  { key: "done", label: "Done", color: "#6b7280", terminal: true },
].map((status, index) => ({ ...status, id: status.key, sort_key: String(index) }));

export function boardStatuses(sessions: Session[], defined: StatusDef[] = BUILTIN_STATUSES): StatusDef[] {
  const known = new Set(defined.map(({ key }) => key));
  return [
    ...defined,
    ...[...new Set(sessions.map(({ status }) => status))]
      .filter((key) => !known.has(key))
      .map((key) => ({ id: key, key, label: key, sort_key: "", color: "#8a91a0", terminal: false })),
  ];
}

function tagPriority(tags: string[]): number | null {
  let priority: number | null = null;
  for (const tag of tags) {
    const match = /^(?:(?:priority|priorite)-)?p(\d+)$/i.exec(tag);
    if (!match) continue;
    const value = Number(match[1]);
    priority = priority === null ? value : Math.min(priority, value);
  }
  return priority;
}

export function sortSessions(sessions: Session[], board: SessionBoard, sort: Sort[]): Session[] {
  if (!sort.length) return sessions;
  const byId = pagesById(board.pages);
  const statusOrder = new Map(board.statuses.map((status, i) => [status.key, i]));
  const projects = new Map(board.projects.map((project) => [project.id, project.name]));
  const value = (s: Session, key: SortKey): string | number | null => {
    switch (key) {
      case "priority": return tagPriority(sessionTagKeys(s, byId));
      case "title": return s.title.toLowerCase();
      case "status": return statusOrder.get(s.status) ?? -1;
      case "location": {
        const project = projects.get(projectOf(s, byId) ?? "") ?? "";
        return `${project} ${storyOf(s, byId)?.title ?? ""}`.toLowerCase();
      }
      case "branch": return (s.branch ?? "").toLowerCase();
      case "touched": return s.last_touched;
    }
  };
  const ranked = sessions.map((session) => ({ session, values: sort.map(({ key }) => value(session, key)) }));
  ranked.sort((a, b) => {
    for (let i = 0; i < sort.length; i++) {
      const av = a.values[i], bv = b.values[i];
      if (av === bv) continue;
      if (av === null) return 1;
      if (bv === null) return -1;
      return (av < bv ? -1 : 1) * sort[i].dir;
    }
    return 0;
  });
  return ranked.map(({ session }) => session);
}

// the tag lanes' order and each tag's label and colour
export type TagLanes = { order: string[]; tags: Map<string, { label: string; color: string }> };

export function lanesFor(board: SessionBoard, sessions: Session[], group: Group, tagLanes?: TagLanes) {
  if (group === "none") return [{ id: "all", title: null, color: null, glyph: "◇", sessions }];
  const byId = pagesById(board.pages);
  if (group === "tag") {
    const order = tagLanes?.order ?? [];
    const byTag = new Map<string | null, Session[]>();
    for (const session of sessions) {
      const key = sectionOf(sessionTagKeys(session, byId), order);
      byTag.set(key, [...(byTag.get(key) ?? []), session]);
    }
    return sortSections([...byTag], ([key]) => key, order).map(([key, list]) => {
      const tag = key ? tagLanes?.tags.get(key) : undefined;
      return key
        ? { id: `tag:${key}`, title: tag?.label ?? key, color: tag?.color ?? "#6b7280", glyph: "●", sessions: list }
        : { id: "none", title: "— No tag", color: "#6b7280", glyph: "●", sessions: list };
    });
  }
  const names = group === "project"
    ? board.projects.map((p) => ({ id: p.id, title: p.name, color: p.color, glyph: "◎" }))
    : board.stories.map((s) => ({ id: s.id, title: s.status === "archived" ? `${s.title} (archived)` : s.title, color: null, glyph: s.mark_role === "ticket" ? "ticket" : "◇" }));
  const unassigned = { id: "none", title: group === "project" ? "— No project" : "— No story", color: null, glyph: group === "project" ? "◎" : "◇" };
  const lanes = new Map([...names, unassigned].map((item) => [item.id, { ...item, sessions: [] as Session[] }]));
  for (const session of sessions) {
    const id = group === "project" ? projectOf(session, byId) : storyOf(session, byId)?.id;
    const lane = (id && lanes.get(id)) || lanes.get(unassigned.id);
    lane?.sessions.push(session);
  }
  return [...lanes.values()].filter((lane) => lane.sessions.length);
}

const HOUR = 3_600_000;
export const DAY = 24 * HOUR;
export const daysSince = (iso: string) => (Date.now() - Date.parse(iso)) / DAY;

export function shortAge(days: number): string {
  if (!Number.isFinite(days)) return "";
  if (days * 24 < 1) return "now";
  if (days < 1) return `${Math.floor(days * 24)}h`;
  if (days < 14) return `${Math.floor(days)}d`;
  return `${Math.floor(days / 7)}w`;
}

export function sessionAge(iso: string, now: number) {
  const touched = Date.parse(iso);
  const elapsed = now - touched;
  const days = elapsed / DAY;
  if (!Number.isFinite(days)) return { touched, days, label: "", next: Infinity };
  if (elapsed < HOUR) return { touched, days, label: "now", next: touched + HOUR };
  const [unit, suffix] = days < 1 ? [HOUR, "h"] : days < 14 ? [DAY, "d"] : [7 * DAY, "w"];
  const count = Math.floor(elapsed / unit);
  return { touched, days, label: `${count}${suffix}`, next: touched + (count + 1) * unit };
}

export type SessionAge = ReturnType<typeof sessionAge>;
