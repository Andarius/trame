// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

export type QuestionDisplay =
  | { type: "annotated"; target: string; rows: string[][] }
  | { type: "table"; columns: string[]; rows: string[][] }
  | { type: "diff"; before: string; after: string };

type Interaction = { type: "choice" | "text" | "rank" } | { type: "zones"; zones: string[] };
type Layout = { version: 1; display?: QuestionDisplay; interaction?: Interaction };
type Option = { label: string; description?: string };
export type Question = {
  question: string;
  header?: string;
  multiSelect: boolean;
  options: Option[];
  layout?: Layout;
};

// Both providers preserve descriptions. The question string itself is the answer key.
const MARKER = "\ntrame-question:";
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);
const only = (v: Record<string, unknown>, ...keys: string[]) => Object.keys(v).every((k) => keys.includes(k));
const label = (v: unknown): v is string => typeof v === "string" && v.length <= 96 && !!v.trim() && !/[\r\n]/.test(v);
const labels = (v: unknown, max: number): v is string[] =>
  Array.isArray(v) && v.length >= 2 && v.length <= max && v.every(label) && new Set(v.map((s) => s.trim())).size === v.length;
const rows = (v: unknown, width: number) =>
  Array.isArray(v) && v.length > 0 && v.length <= 8 && v.every((row) =>
    Array.isArray(row) && row.length === width && row.every((cell) => typeof cell === "string" && cell.length <= 160 && !/[\r\n]/.test(cell))
  );

function validDisplay(d: unknown): d is QuestionDisplay {
  if (!object(d)) return false;
  switch (d.type) {
    case "annotated": return only(d, "type", "target", "rows") && label(d.target) && rows(d.rows, 2);
    case "table": return only(d, "type", "columns", "rows") && labels(d.columns, 5) && rows(d.rows, d.columns.length);
    case "diff": return only(d, "type", "before", "after") &&
      [d.before, d.after].every((s) => typeof s === "string" && s.length <= 800 && s.split("\n").length <= 8);
    default: return false;
  }
}

function validInteraction(i: unknown): i is Interaction {
  if (!object(i)) return false;
  if (i.type === "zones") return only(i, "type", "zones") && labels(i.zones, 4);
  return only(i, "type") && (i.type === "choice" || i.type === "text" || i.type === "rank");
}

function parseLayout(json: string, options: Option[]): Layout | undefined {
  if (json.length > 4096 || !labels(options.map((o) => o.label), 8)) return;
  let v: unknown;
  try {
    v = JSON.parse(json);
  } catch {
    return;
  }
  if (!object(v) || v.version !== 1 || !only(v, "version", "display", "interaction")) return;
  const { display, interaction } = v;
  if (display === undefined && interaction === undefined) return;
  if (display !== undefined && !validDisplay(display)) return;
  if (interaction !== undefined && !validInteraction(interaction)) return;
  return { version: 1, display, interaction };
}

export function questionsFrom(input: Record<string, unknown>): Question[] {
  if (!Array.isArray(input.questions)) return [];
  const questions: Question[] = [];
  for (const q of input.questions) {
    if (!object(q) || typeof q.question !== "string" || !q.question.trim()) return [];
    const options: Option[] = [];
    for (const o of Array.isArray(q.options) ? q.options : []) {
      if (!object(o) || typeof o.label !== "string") continue;
      options.push({ label: o.label, description: typeof o.description === "string" ? o.description : undefined });
    }
    const first = options[0]?.description ?? "";
    const at = first.indexOf(MARKER);
    let layout: Layout | undefined;
    if (at >= 0) {
      options[0].description = first.slice(0, at).trimEnd();
      layout = parseLayout(first.slice(at + MARKER.length), options);
    }
    questions.push({
      question: q.question, header: typeof q.header === "string" ? q.header : undefined,
      multiSelect: q.multiSelect === true, options, layout,
    });
  }
  return questions;
}

export type Draft = { picked: number[]; placements: Record<number, string | undefined>; note: string };
export const emptyDraft: Draft = { picked: [], placements: {}, note: "" };

export function pick(q: Question, draft: Draft, index: number): Draft {
  const { picked } = draft;
  const multiple = q.multiSelect || q.layout?.interaction?.type === "rank";
  const next = (multiple || q.layout) && picked.includes(index) ? picked.filter((i) => i !== index) : multiple ? [...picked, index] : [index];
  return { ...draft, picked: next };
}

function answer(q: Question, { picked, placements, note }: Draft): string {
  const selected = picked.map((i) => q.options[i].label);
  const text = note.trim();
  if (!q.layout) return [...selected, text].filter(Boolean).join(", ");
  const type = q.layout.interaction?.type ?? "choice";
  const extra = text ? { note: text } : {};
  if (type === "text") return text;
  if (type === "zones") {
    const items = q.options.map(({ label }, i) => ({ label, zone: placements[i] }));
    if (!items.some((item) => item.zone)) return text;
    return items.every((item) => item.zone) ? JSON.stringify({ type, items, ...extra }) : "";
  }
  if (!selected.length) return text;
  if (type === "rank" && selected.length !== q.options.length) return "";
  return JSON.stringify({ type, selected, ...extra });
}

export function answersFor(questions: Question[], drafts: Draft[]): Record<string, string> | undefined {
  if (!questions.length) return;
  const entries = questions.map((q, i) => [q.question, answer(q, drafts[i] ?? emptyDraft)]);
  if (entries.some(([, value]) => !value)) return;
  const answers = Object.fromEntries(entries);
  if (Object.keys(answers).length === entries.length) return answers;
}
