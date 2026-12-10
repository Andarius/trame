// Adapted from CodeMirror's @codemirror/commands and @codemirror/language (MIT): the edits a code cell's keymap runs.

/** A document and its selection; a command returns the next one, or null when it does not apply. */
export type CodeState = { value: string; from: number; to: number };
export type CodeRange = { from: number; to: number };

const lineStart = (value: string, at: number) => value.lastIndexOf("\n", at - 1) + 1;
const lineEnd = (value: string, at: number) => {
  const end = value.indexOf("\n", at);
  return end < 0 ? value.length : end;
};
const indentOf = (line: string) => /^[ \t]*/.exec(line)![0];

/** The whole lines the selection touches: [start of the first, end of the last). */
function lines({ value, from, to }: CodeState) {
  const start = lineStart(value, from);
  const end = lineEnd(value, to > from && value[to - 1] === "\n" ? to - 1 : to);
  return { start, end, text: value.slice(start, end).split("\n") };
}

// the selected lines replaced; the caret keeps its column on the first line, a selection covers the new lines
function replaceLines(state: CodeState, next: string[]): CodeState {
  const { start, end, text } = lines(state);
  const joined = next.join("\n");
  const value = state.value.slice(0, start) + joined + state.value.slice(end);
  if (state.from !== state.to) return { value, from: start, to: start + joined.length };
  const caret = Math.max(start, state.from + next[0].length - text[0].length);
  return { value, from: caret, to: caret };
}

export function toggleLineComment(state: CodeState, token = "#"): CodeState {
  const { text } = lines(state);
  const filled = text.filter((l) => l.trim());
  const commented = filled.length > 0 && filled.every((l) => l.trimStart().startsWith(token));
  const indent = Math.min(...filled.map((l) => indentOf(l).length));
  return replaceLines(state, text.map((l) => {
    if (!l.trim()) return l;
    if (!commented) return l.slice(0, indent) + token + " " + l.slice(indent);
    const at = l.indexOf(token);
    return l.slice(0, at) + l.slice(at + token.length + (l[at + token.length] === " " ? 1 : 0));
  }));
}

export function copyLine(state: CodeState, dir: 1 | -1): CodeState {
  const { start, end } = lines(state);
  const block = state.value.slice(start, end);
  const value = state.value.slice(0, end) + "\n" + block + state.value.slice(end);
  const shift = dir > 0 ? block.length + 1 : 0;
  return { value, from: state.from + shift, to: state.to + shift };
}

export function deleteLine(state: CodeState): CodeState {
  const { start, end } = lines(state);
  const cut = end < state.value.length ? [start, end + 1] : [Math.max(0, start - 1), end];
  const value = state.value.slice(0, cut[0]) + state.value.slice(cut[1]);
  const at = Math.min(cut[0], value.length);
  return { value, from: at, to: at };
}

export function moveLine(state: CodeState, dir: 1 | -1): CodeState | null {
  const { start, end } = lines(state);
  const { value } = state;
  if (dir < 0 && start === 0) return null;
  if (dir > 0 && end >= value.length) return null;
  const block = value.slice(start, end);
  if (dir < 0) {
    const prev = lineStart(value, start - 1);
    const above = value.slice(prev, start - 1);
    const shift = -(above.length + 1);
    return { value: value.slice(0, prev) + block + "\n" + above + value.slice(end), from: state.from + shift, to: state.to + shift };
  }
  const next = lineEnd(value, end + 1);
  const below = value.slice(end + 1, next);
  const shift = below.length + 1;
  return { value: value.slice(0, start) + below + "\n" + block + value.slice(next), from: state.from + shift, to: state.to + shift };
}

export function indentLines(state: CodeState, unit: string, dir: 1 | -1): CodeState {
  return replaceLines(state, lines(state).text.map((l) =>
    dir > 0 ? (l.trim() ? unit + l : l) : l.slice(Math.min(indentOf(l).length, unit.length))));
}

export function insertBlankLine(state: CodeState): CodeState {
  const end = lineEnd(state.value, state.to);
  const indent = indentOf(state.value.slice(lineStart(state.value, state.from), end));
  const value = state.value.slice(0, end) + "\n" + indent + state.value.slice(end);
  const at = end + 1 + indent.length;
  return { value, from: at, to: at };
}

export function joinLines(state: CodeState): CodeState | null {
  const end = lineEnd(state.value, state.to);
  if (end >= state.value.length) return null;
  const lead = indentOf(state.value.slice(end + 1)).length;
  const value = state.value.slice(0, end) + " " + state.value.slice(end + 1 + lead);
  return { value, from: end, to: end };
}

/** The word around the caret, or the selection. */
export function wordAt(value: string, at: number): CodeRange {
  let from = at;
  let to = at;
  while (from > 0 && /\w/.test(value[from - 1])) from--;
  while (to < value.length && /\w/.test(value[to])) to++;
  return { from, to };
}

export function toggleCase(state: CodeState): CodeState {
  const range = state.from === state.to ? wordAt(state.value, state.from) : state;
  const text = state.value.slice(range.from, range.to);
  const next = text === text.toUpperCase() ? text.toLowerCase() : text.toUpperCase();
  return { value: state.value.slice(0, range.from) + next + state.value.slice(range.to), from: range.from, to: range.to };
}

export function selectLine(state: CodeState): CodeState {
  const { start, end } = lines(state);
  return { value: state.value, from: start, to: Math.min(state.value.length, end + 1) };
}

/** A word, then its dotted name, then the line, then everything: PyCharm's Extend Selection without a syntax tree. */
export function extendSelection(state: CodeState): CodeState {
  const { value, from, to } = state;
  const word = wordAt(value, from);
  if (from === to || (from > word.from || to < word.to)) return { value, ...word };
  let a = from;
  let b = to;
  while (a > 0 && /[\w.]/.test(value[a - 1])) a--;
  while (b < value.length && /[\w.]/.test(value[b])) b++;
  if (a < from || b > to) return { value, from: a, to: b };
  const line = { from: lineStart(value, from), to: lineEnd(value, to) };
  if (line.from < from || line.to > to) return { value, ...line };
  return { value, from: 0, to: value.length };
}

const PAIRS: Record<string, string> = { "(": ")", "[": "]", "{": "}" };
const CLOSERS: Record<string, string> = { ")": "(", "]": "[", "}": "{" };

/** The bracket matching the one at or before `at`, with its own position; null when none matches. */
export function matchBracket(value: string, at: number): { at: number; match: number } | null {
  for (const pos of [at, at - 1]) {
    const c = value[pos];
    if (PAIRS[c] || CLOSERS[c]) {
      const dir = PAIRS[c] ? 1 : -1;
      const open = PAIRS[c] ? c : CLOSERS[c];
      const close = PAIRS[open];
      let depth = 0;
      for (let i = pos; i >= 0 && i < value.length; i += dir) {
        if (value[i] === open) depth += dir;
        else if (value[i] === close) depth -= dir;
        if (depth === 0) return { at: pos, match: i };
      }
      return null;
    }
  }
  return null;
}

export function matchBrace(state: CodeState): CodeState | null {
  const found = matchBracket(state.value, state.to);
  if (!found) return null;
  const at = found.match + (found.match > found.at ? 1 : 0);
  return { value: state.value, from: at, to: at };
}

/** Python-style folds: a line ending in `:` or an open bracket, over the more indented lines after it. */
export function foldRanges(value: string): CodeRange[] {
  const text = value.split("\n");
  const starts: number[] = [];
  let at = 0;
  for (const line of text) {
    starts.push(at);
    at += line.length + 1;
  }
  const ranges: CodeRange[] = [];
  for (let i = 0; i < text.length; i++) {
    const line = text[i].replace(/\s+#.*$/, "");
    if (!/[:([{]\s*$/.test(line) || !line.trim()) continue;
    const indent = indentOf(text[i]).length;
    let last = -1;
    for (let j = i + 1; j < text.length; j++) {
      if (!text[j].trim()) continue;
      if (indentOf(text[j]).length <= indent && !/^\s*[)\]}]/.test(text[j])) break;
      last = j;
    }
    if (last > i) ranges.push({ from: starts[i] + text[i].length, to: starts[last] + text[last].length });
  }
  return ranges;
}

/** `ranges` after `prev` became `next`: shifted past the edit, dropped where the edit touched them. */
export function mapRanges(prev: string, next: string, ranges: readonly CodeRange[]): CodeRange[] {
  let start = 0;
  while (start < prev.length && start < next.length && prev[start] === next[start]) start++;
  let end = 0;
  while (end < prev.length - start && end < next.length - start && prev[prev.length - 1 - end] === next[next.length - 1 - end]) end++;
  const oldEnd = prev.length - end;
  const delta = next.length - prev.length;
  return ranges.flatMap((r) => r.to <= start ? [r] : r.from >= oldEnd ? [{ from: r.from + delta, to: r.to + delta }] : []);
}
