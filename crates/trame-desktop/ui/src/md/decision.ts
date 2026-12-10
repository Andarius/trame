// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/md/decision.ts.
import { readMarks, stripMarks, todayMark } from "../page/todo-marks.ts";

export type DecisionOption = { label: string; recommended: boolean };
export type Decision = {
  question: string;
  options: DecisionOption[];
  marks: Record<string, string>; // ask, due, pick, answer, answered_by, completed_at, …
  multi: boolean; // {{trame:pick=many}}: several options, committed together
  answers: string[]; // the answer mark split back; a free-text answer is one entry too
};

const ANSWER_SEP = " ; ";

const MARK_LINE = /^\s*(\{\{trame:[a-z_][a-z0-9_]*=[^{}\n]*\}\}\s*)+$/;

export function parseDecision(text: string): Decision {
  const lines = text.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("//"));
  const marks = readMarks(text);
  const content = lines.filter((l) => !MARK_LINE.test(l)).map((l) => stripMarks(l).trim());
  const [question = "", ...rest] = content;
  const options = rest.map((l) => {
    const parts = l.split("|").map((x) => x.trim());
    const recommended = parts.length > 1 && parts[parts.length - 1].toLowerCase() === "recommended";
    if (recommended) parts.pop();
    return { label: parts.join(" | "), recommended };
  });
  const multi = marks.pick === "many";
  const answers = marks.answer ? (multi ? marks.answer.split(ANSWER_SEP) : [marks.answer]).map((a) => a.trim()).filter(Boolean) : [];
  return { question, options, marks, multi, answers };
}

// a mark value cannot hold braces or a newline; a free-text answer is cleaned the same way
export const cleanAnswer = (text: string): string => text.replace(/[{}\n]+/g, " ").replace(/\s+/g, " ").trim();

// Store the new answer on the marks line while preserving the decision's text.
export function answerDecision(text: string, option: string | string[], by: string, day = todayMark()): string {
  const answer = (Array.isArray(option) ? option : [option]).map(cleanAnswer).filter(Boolean).join(ANSWER_SEP);
  const lines = text.split("\n");
  const kept = lines.filter((l) => !MARK_LINE.test(l.trim()));
  const marks = readMarks(text);
  delete marks.answer;
  delete marks.answered_by;
  delete marks.completed_at;
  const next = { ...marks, answer, answered_by: cleanAnswer(by), completed_at: day };
  const markLine = Object.entries(next).map(([k, v]) => `{{trame:${k}=${v}}}`).join(" ");
  while (kept.length && !kept[kept.length - 1].trim()) kept.pop();
  return [...kept, markLine].join("\n");
}
