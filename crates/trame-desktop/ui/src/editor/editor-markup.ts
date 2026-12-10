// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

const RUN = /\\[\\`*~\[\]#!{}()]|(`+)(?!`)(.+?)\1(?!`)|(\*{1,3}|~~)(?=\S)(.+?\S|\S)\3(?!\*)|\[([^\]\n]+)\]\(([^)\s]+)\)|\{\{([^{}\n]+)\}\}/g;

export function inlineRuns(text: string) {
  return text.matchAll(RUN);
}

type Mark = { start: number; end: number; before: string; after: string };

function enclosingMarks(text: string, position: number, offset: number): Mark[] {
  for (const match of inlineRuns(text)) {
    const [raw, ticks, code, marker, styled, label, href] = match;
    const before = ticks || marker || (label ? "[" : "");
    const after = ticks || marker || (href ? `](${href})` : "");
    if (!before) continue;
    const start = offset + match.index + before.length;
    const end = offset + match.index + raw.length - after.length;
    if (position < start || position > end) continue;
    const child = code ? [] : enclosingMarks(styled || label || "", position, start);
    return [{ start, end, before, after }, ...child];
  }
  return [];
}

export function splitMarkup(text: string, start: number, end: number): [string, string] {
  let before = text.slice(0, start);
  let after = text.slice(end);
  for (const mark of enclosingMarks(text, start, 0).reverse()) {
    if (mark.start === start && before.endsWith(mark.before)) before = before.slice(0, -mark.before.length);
    else {
      const space = /[ \t]+$/.exec(before)?.[0] ?? "";
      before = before.slice(0, before.length - space.length) + mark.after + space;
    }
  }
  for (const mark of enclosingMarks(text, end, 0).reverse()) {
    if (mark.end === end && after.startsWith(mark.after)) after = after.slice(mark.after.length);
    else {
      const space = /^[ \t]+/.exec(after)?.[0] ?? "";
      after = space + mark.before + after.slice(space.length);
    }
  }
  return [before, after];
}
