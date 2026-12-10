// Multiple carets and selections for the native code editor, after CodeMirror's allowMultipleSelections.

/** A selection: `head` is the caret, `anchor` the end that stays put. */
export type Sel = { anchor: number; head: number; goal?: number };
/** Every selection in document order, and which one the native input holds. */
export type Carets = { sels: Sel[]; main: number };
export type Edited = { value: string; carets: Carets };

const from = (s: Sel) => Math.min(s.anchor, s.head);
const to = (s: Sel) => Math.max(s.anchor, s.head);

export const single = (head: number, anchor = head): Carets => ({ sels: [{ anchor, head }], main: 0 });
export const mainSel = (c: Carets) => c.sels[c.main];

/** Sorted, with overlapping selections and carets on the same spot merged; the main one survives a merge. */
export function normalize(c: Carets): Carets {
  const order = c.sels.map((sel, i) => ({ sel, i })).sort((a, b) => from(a.sel) - from(b.sel) || to(a.sel) - to(b.sel));
  const out: { sel: Sel; main: boolean }[] = [];
  for (const { sel, i } of order) {
    const last = out[out.length - 1];
    const isMain = i === c.main;
    if (last && (from(sel) < to(last.sel) || (from(sel) === to(last.sel) && (from(sel) === to(sel) || from(last.sel) === to(last.sel))))) {
      if (from(sel) === to(sel) && from(last.sel) === to(last.sel) && from(sel) === from(last.sel)) {
        // the same caret twice: the one that remembers a column stays
        last.sel = last.sel.goal !== undefined ? last.sel : sel;
        last.main ||= isMain;
        continue;
      }
      const a = Math.min(from(last.sel), from(sel));
      const b = Math.max(to(last.sel), to(sel));
      const keep = isMain ? sel : last.sel;
      last.sel = keep.head >= keep.anchor ? { anchor: a, head: b } : { anchor: b, head: a };
      last.main ||= isMain;
    } else out.push({ sel: { ...sel }, main: isMain });
  }
  return { sels: out.map((o) => o.sel), main: Math.max(0, out.findIndex((o) => o.main)) };
}

/** The same selections with `sel` added and made the main one. */
export function withSel(c: Carets, sel: Sel): Carets {
  return normalize({ sels: [...c.sels, sel], main: c.sels.length });
}

export const collapse = (c: Carets): Carets => ({ sels: [{ ...mainSel(c) }], main: 0 });

type Change = { from: number; to: number; text: string };

/** Every selection replaced by what `change` returns for it (in document order, not overlapping); each ends as a caret after its text. */
export function edit(value: string, c: Carets, change: (sel: Sel, index: number) => Change): Edited {
  let out = "";
  let at = 0;
  let shift = 0;
  const sels: Sel[] = [];
  c.sels.forEach((sel, i) => {
    const next = change(sel, i);
    out += value.slice(at, next.from) + next.text;
    at = next.to;
    const head = next.from + shift + next.text.length;
    sels.push({ anchor: head, head });
    shift += next.text.length - (next.to - next.from);
  });
  return { value: out + value.slice(at), carets: normalize({ sels, main: c.main }) };
}

/** Typed text at every caret, replacing what each selects. */
export function typeText(value: string, c: Carets, text: string | ((sel: Sel) => string)): Edited {
  return edit(value, c, (sel) => ({ from: from(sel), to: to(sel), text: typeof text === "string" ? text : text(sel) }));
}

/** Backspace or Delete at every caret: a selection goes whole, a caret takes the character before or after it. */
export function deleteAt(value: string, c: Carets, forward: boolean): Edited {
  const high = (i: number) => value.charCodeAt(i) >= 0xd800 && value.charCodeAt(i) < 0xdc00;
  const low = (i: number) => value.charCodeAt(i) >= 0xdc00 && value.charCodeAt(i) < 0xe000;
  return edit(value, c, (sel) => {
    const at = sel.head;
    if (from(sel) !== to(sel)) return { from: from(sel), to: to(sel), text: "" };
    if (forward) return { from: at, to: Math.min(value.length, at + (high(at) && low(at + 1) ? 2 : 1)), text: "" };
    return { from: Math.max(0, at - (at >= 2 && low(at - 1) && high(at - 2) ? 2 : 1)), to: at, text: "" };
  });
}

const lineStart = (value: string, at: number) => value.lastIndexOf("\n", at - 1) + 1;
const lineEnd = (value: string, at: number) => {
  const end = value.indexOf("\n", at);
  return end < 0 ? value.length : end;
};

/** A caret on the line above or below each selection, in the same column (kept through shorter lines): Ctrl+Alt+Up/Down. */
export function addCaretVertical(value: string, c: Carets, dir: 1 | -1): Carets {
  const added: Sel[] = [];
  for (const sel of c.sels) {
    const start = lineStart(value, sel.head);
    const column = sel.goal ?? sel.head - start;
    let target: number;
    if (dir < 0) {
      if (start === 0) continue;
      const prev = lineStart(value, start - 1);
      target = prev + Math.min(column, start - 1 - prev);
    } else {
      const end = lineEnd(value, sel.head);
      if (end >= value.length) continue;
      const next = end + 1;
      target = next + Math.min(column, lineEnd(value, next) - next);
    }
    added.push({ anchor: target, head: target, goal: column });
  }
  if (!added.length) return c;
  const mainAdded = added.length - 1;
  return normalize({ sels: [...c.sels, ...added], main: c.sels.length + (dir < 0 ? 0 : mainAdded) });
}

const word = /[\w]/;

/** The word around `at`, or null when `at` touches none. */
export function wordAround(value: string, at: number): Sel | null {
  let a = at;
  let b = at;
  while (a > 0 && word.test(value[a - 1])) a--;
  while (b < value.length && word.test(value[b])) b++;
  return a === b ? null : { anchor: a, head: b };
}

/**
 * Ctrl+D: carets become the words around them; selections add the next occurrence of the main one's text,
 * wrapping past the end and skipping what is already selected. Null when there is nothing more to select.
 */
export function selectNextOccurrence(value: string, c: Carets): Carets | null {
  if (c.sels.some((s) => s.anchor === s.head)) {
    const grown = c.sels.map((s) => (s.anchor === s.head ? wordAround(value, s.head) ?? s : s));
    const same = grown.every((s, i) => s.anchor === c.sels[i].anchor && s.head === c.sels[i].head);
    return same ? null : { sels: grown, main: c.main };
  }
  const main = mainSel(c);
  const text = value.slice(from(main), to(main));
  const taken = new Set(c.sels.map((s) => from(s)));
  for (const origin of [to(main), 0]) {
    for (let at = value.indexOf(text, origin); at >= 0; at = value.indexOf(text, at + text.length)) {
      if (!taken.has(at)) return withSel(c, { anchor: at, head: at + text.length });
    }
  }
  return null;
}

/** Alt+Ctrl+Shift+J style: a selection on every occurrence of the main selection's text (or word). */
export function selectAllOccurrences(value: string, c: Carets): Carets | null {
  let main = mainSel(c);
  if (main.anchor === main.head) main = wordAround(value, main.head) ?? main;
  const text = value.slice(from(main), to(main));
  if (!text) return null;
  const sels: Sel[] = [];
  for (let at = value.indexOf(text); at >= 0; at = value.indexOf(text, at + text.length)) sels.push({ anchor: at, head: at + text.length });
  return normalize({ sels, main: Math.max(0, sels.findIndex((s) => s.anchor === from(main))) });
}

export type CaretKey = "ArrowLeft" | "ArrowRight" | "ArrowUp" | "ArrowDown" | "Home" | "End";

/** Arrow keys, Home and End at every caret; Shift extends each selection. */
export function moveCarets(value: string, c: Carets, key: CaretKey, extend: boolean): Carets {
  return normalize({
    main: c.main,
    sels: c.sels.map((sel) => {
      const lo = from(sel);
      const hi = to(sel);
      let head: number;
      if ((key === "ArrowLeft" || key === "ArrowRight") && !extend && lo !== hi) head = key === "ArrowLeft" ? lo : hi;
      else if (key === "ArrowLeft") head = Math.max(0, sel.head - 1);
      else if (key === "ArrowRight") head = Math.min(value.length, sel.head + 1);
      else if (key === "Home") head = lineStart(value, sel.head);
      else if (key === "End") head = lineEnd(value, sel.head);
      else {
        const start = lineStart(value, sel.head);
        const column = sel.head - start;
        if (key === "ArrowUp") head = start === 0 ? 0 : lineStart(value, start - 1) + Math.min(column, start - 1 - lineStart(value, start - 1));
        else {
          const end = lineEnd(value, sel.head);
          head = end >= value.length ? value.length : end + 1 + Math.min(column, lineEnd(value, end + 1) - end - 1);
        }
      }
      return extend ? { anchor: sel.anchor, head } : { anchor: head, head };
    }),
  });
}

/** What each selection holds, joined by newlines as a copy puts them on the clipboard. */
export const selectedText = (value: string, c: Carets) => c.sels.map((s) => value.slice(from(s), to(s))).join("\n");

/** A paste: one line per caret when the counts match, otherwise the whole text at each. */
export function pasteParts(text: string, count: number): string[] {
  const lines = text.split(/\r?\n/);
  return lines.length === count ? lines : Array.from({ length: count }, () => text);
}

export function pasteText(value: string, c: Carets, text: string): Edited {
  const parts = pasteParts(text, c.sels.length);
  return edit(value, c, (sel, i) => ({ from: from(sel), to: to(sel), text: parts[i] }));
}
