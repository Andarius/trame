import { useEffect, useRef, useState, type KeyboardEvent, type Ref } from "react";
import { EditorPopup } from "../editor/EditorControls";
import { tokenizeCode, type CodeToken } from "../md/code-tokens";
import type { HostRef } from "../reconciler";
import type { EditorEvent, EditorKeyEvent, EditorSpan } from "../reconciler/jsx-runtime";
import { EMPTY_QUERY, findMatches, replaceAll, replaceOne, stepMatch, type SearchQuery } from "./code-search";
import {
  addCaretVertical, collapse, deleteAt, mainSel, moveCarets, normalize, pasteText, selectAllOccurrences, selectedText,
  selectNextOccurrence, typeText, withSel, type CaretKey, type Carets, type Edited, type Sel,
} from "./multi-caret";
import {
  copyLine, deleteLine, extendSelection, foldRanges, indentLines, insertBlankLine, joinLines, mapRanges, matchBrace,
  matchBracket, moveLine, selectLine, toggleCase, toggleLineComment, type CodeRange, type CodeState,
} from "./code-commands";

export type { CodeRange, CodeState } from "./code-commands";
export type CodeMark = { from: number; to: number; severity: string; message?: string };
export type CodeOption = { label: string; type?: string; detail?: string };
/** Completions for the word at `pos`: replace [from, to) with an option's label. */
export type CodeCompletion = (context: { value: string; pos: number; explicit: boolean }) =>
  Promise<{ from: number; to?: number; options: CodeOption[] } | null>;
/** A keymap entry: a built-in command's name, or an edit of the current state (true: handled, no edit). */
export type CodeCommand = keyof typeof COMMANDS | ((state: CodeState) => CodeState | boolean | null | void);

// the cell palette of Trame's CodeMirror theme
const TOKEN_COLORS: Partial<Record<CodeToken["kind"], string>> = {
  keyword: "var(--color-chart-7)", string: "var(--color-chart-3)", number: "var(--color-chart-4)", comment: "var(--color-ink-muted)",
};
const MARK_COLORS: Record<string, string> = {
  error: "var(--color-blocked)", warning: "var(--color-paused)", weak: "var(--color-paused)", info: "var(--color-active)",
};

const CONSTANTS = new Set(["True", "False", "None", "true", "false", "null", "undefined"]);

// identifiers in a plain run: calls, the name a def or class introduces, and punctuation
function plainSpans(text: string, start: number, defining: boolean, result: EditorSpan[]) {
  for (const match of text.matchAll(/[A-Za-z_]\w*|[^\w\s]+/g)) {
    const at = start + match.index;
    const word = match[0];
    if (!/^[A-Za-z_]/.test(word)) result.push({ start: at, end: at + word.length, color: "var(--color-ink-soft)" });
    else if (defining && match.index === text.search(/\S/)) result.push({ start: at, end: at + word.length, color: "var(--color-chart-2)" });
    else if (/^\s*\(/.test(text.slice(match.index + word.length))) result.push({ start: at, end: at + word.length, color: "var(--color-chart-1)" });
  }
}

function spans(
  value: string, language: string, marks: readonly CodeMark[], folded: readonly CodeRange[], brackets: number[],
  found: readonly CodeRange[] = [], active = -1,
): EditorSpan[] {
  const result: EditorSpan[] = [];
  let start = 0;
  let previous = "";
  for (const token of tokenizeCode(value, language)) {
    const end = start + token.text.length;
    if (token.kind === "keyword" && CONSTANTS.has(token.text)) result.push({ start, end, color: TOKEN_COLORS.number });
    else if (token.kind === "keyword" && token.text === "self") result.push({ start, end, color: "var(--color-chart-5)" });
    else if (token.kind === "keyword") result.push({ start, end, color: TOKEN_COLORS.keyword, bold: true });
    else if (token.kind === "plain") plainSpans(token.text, start, previous === "def" || previous === "class", result);
    else if (TOKEN_COLORS[token.kind]) result.push({ start, end, color: TOKEN_COLORS[token.kind], italic: token.kind === "comment" });
    if (token.kind !== "plain" || token.text.trim()) previous = token.text;
    start = end;
  }
  for (const mark of marks) {
    const end = Math.min(value.length, Math.max(mark.to, mark.from + 1));
    if (mark.from >= end) continue;
    result.push(mark.severity === "unused" ? { start: mark.from, end, color: "var(--color-ink-faint)" }
      : { start: mark.from, end, underline: true, color: MARK_COLORS[mark.severity] ?? "var(--color-ink-muted)" });
  }
  found.forEach((m, i) => result.push({ start: m.from, end: m.to, backgroundColor: i === active ? ACTIVE_MATCH_COLOR : MATCH_COLOR }));
  for (const at of brackets) result.push({ start: at, end: at + 1, backgroundColor: "#c98a6338" });
  // CodeMirror's fold placeholder, red when a diagnostic hides inside
  for (const fold of folded) {
    const worst = marks.some((m) => m.severity === "error" && m.from < fold.to && m.to > fold.from);
    result.push({ start: fold.from, end: fold.to, chip: " ... ", color: worst ? "var(--color-blocked)" : "var(--color-ink-muted)", backgroundColor: "#8b93a326" });
  }
  return result;
}

/** The line's indent, one level deeper after a block opener. */
function indentAfter(line: string, unit: string) {
  const indent = /^[ \t]*/.exec(line)?.[0] ?? "";
  return /[:([{]\s*(#.*)?$/.test(line) ? indent + unit : indent;
}

const MAC = /Mac/.test(globalThis.navigator?.userAgent ?? "");
const AUTO_PAIRS: Record<string, string> = { "(": ")", "[": "]", "{": "}", '"': '"', "'": "'" };

// CodeMirror's key names: "Ctrl-Shift-ArrowUp", "Mod-/" (Mod is Cmd on a Mac, Ctrl elsewhere)
function keyName(event: EditorKeyEvent) {
  const key = event.key === " " ? "Space" : event.key.length === 1 ? event.key.toLowerCase() : event.key;
  return [event.ctrlKey && "Ctrl", event.altKey && "Alt", event.shiftKey && "Shift", event.metaKey && "Meta", key].filter(Boolean).join("-");
}
const MODIFIERS = ["Ctrl", "Alt", "Shift", "Meta"];
// the binding as keyName spells it: Mod resolved, modifiers in Ctrl-Alt-Shift-Meta order
const normalizeKey = (binding: string) => {
  const parts = binding.split("-");
  // a trailing "-" is the key itself
  const key = parts.pop() || "-";
  const mods = new Set(parts.filter(Boolean).map((part) => part === "Mod" ? (MAC ? "Meta" : "Ctrl") : part));
  return [...MODIFIERS.filter((m) => mods.has(m)), key.length === 1 ? key.toLowerCase() : key].join("-");
};

/** The edits a cell's keymap can name, CodeMirror's defaults among them. */
export const COMMANDS = {
  toggleLineComment: (s: CodeState) => toggleLineComment(s),
  copyLineDown: (s: CodeState) => copyLine(s, 1),
  copyLineUp: (s: CodeState) => copyLine(s, -1),
  deleteLine,
  moveLineUp: (s: CodeState) => moveLine(s, -1),
  moveLineDown: (s: CodeState) => moveLine(s, 1),
  indentMore: (s: CodeState) => indentLines(s, "    ", 1),
  indentLess: (s: CodeState) => indentLines(s, "    ", -1),
  insertBlankLine,
  joinLines,
  toggleCase,
  selectLine,
  extendSelection,
  matchBrace,
  // these act on the editor rather than the text
  foldCode: () => true,
  unfoldCode: () => true,
  foldAll: () => true,
  unfoldAll: () => true,
  startCompletion: () => true,
  // multiple carets and the search panel
  selectNextOccurrence: () => true,
  selectAllOccurrences: () => true,
  addCaretAbove: () => true,
  addCaretBelow: () => true,
  openSearch: () => true,
  findNext: () => true,
  findPrevious: () => true,
} satisfies Record<string, (s: CodeState) => CodeState | boolean | null>;

const DEFAULT_KEYMAP: Record<string, CodeCommand> = {
  "Mod-/": "toggleLineComment",
  "Alt-ArrowUp": "moveLineUp",
  "Alt-ArrowDown": "moveLineDown",
  "Shift-Alt-ArrowUp": "copyLineUp",
  "Shift-Alt-ArrowDown": "copyLineDown",
  "Shift-Mod-k": "deleteLine",
  "Mod-]": "indentMore",
  "Mod-[": "indentLess",
  "Shift-Mod-\\": "matchBrace",
  "Mod-i": "extendSelection",
  "Ctrl-Shift-[": "foldCode",
  "Ctrl-Shift-]": "unfoldCode",
  "Ctrl-Alt-[": "foldAll",
  "Ctrl-Alt-]": "unfoldAll",
  "Ctrl-Space": "startCompletion",
  "Mod-d": "selectNextOccurrence",
  "Alt-j": "selectNextOccurrence",
  "Mod-Shift-l": "selectAllOccurrences",
  "Ctrl-Alt-Shift-j": "selectAllOccurrences",
  "Ctrl-Alt-ArrowUp": "addCaretAbove",
  "Ctrl-Alt-ArrowDown": "addCaretBelow",
  "Mod-f": "openSearch",
  "F3": "findNext",
  "Mod-g": "findNext",
  "Shift-F3": "findPrevious",
  "Mod-Shift-g": "findPrevious",
};
const MULTI = new Set(["selectNextOccurrence", "selectAllOccurrences", "addCaretAbove", "addCaretBelow", "openSearch", "findNext", "findPrevious"]);
const CARET_KEYS = new Set(["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"]);
const MATCH_COLOR = "#e5c07b33";
const ACTIVE_MATCH_COLOR = "#e5c07b88";

type Menu = { from: number; to: number; options: CodeOption[]; selected: number; x: number; y: number };

/** A native code editor for plugins whose browser one (CodeMirror) needs a DOM. */
export function CodeInput({
  value, onChange, language = "python", placeholder, lineNumbers = true, marks = [], indentUnit = "    ", className = "",
  onKeyDown, onFocus, onBlur, ref, autoFocus, id, folds = [], foldedAtStart = [], complete, keymap = {}, tip, onTip,
}: {
  value: string;
  onChange: (value: string) => void;
  language?: string;
  placeholder?: string;
  lineNumbers?: boolean;
  marks?: readonly CodeMark[];
  indentUnit?: string;
  className?: string;
  onKeyDown?: (event: EditorKeyEvent) => void;
  onFocus?: () => void;
  onBlur?: () => void;
  ref?: Ref<HostRef>;
  autoFocus?: boolean;
  id?: string;
  /** foldable ranges besides the indented blocks */
  folds?: readonly CodeRange[];
  foldedAtStart?: readonly CodeRange[];
  complete?: CodeCompletion;
  keymap?: Record<string, CodeCommand>;
  /** a note under the caret (quick doc, an error); `onTip(null)` dismisses it */
  tip?: string | null;
  onTip?: (tip: string | null) => void;
}) {
  const input = useRef<HostRef | null>(null);
  const selection = useRef({ from: value.length, to: value.length, x: 0, y: 0 });
  const [folded, setFolded] = useState<CodeRange[]>(() => [...foldedAtStart]);
  const [menu, setMenu] = useState<Menu | null>(null);
  const [caret, setCaret] = useState<number | null>(null);
  const query = useRef(0);
  const previous = useRef(value);
  // the carets besides the native one, and the text our own edits produced (any other change drops them)
  const [extras, setExtrasState] = useState<Sel[]>([]);
  const extra = useRef<Sel[]>([]);
  const produced = useRef<string | null>(null);
  const ours = useRef<string[]>([]);
  const goal = useRef<{ at: number; column: number } | null>(null);
  const altPress = useRef<{ id: number; origin: Sel; base: Sel[] } | null>(null);
  const latest = useRef(value);
  latest.current = value;
  const setExtras = (next: Sel[]) => {
    extra.current = next;
    setExtrasState(next);
  };
  // the search panel: null when closed
  const [search, setSearch] = useState<SearchQuery | null>(null);
  const [active, setActive] = useState(-1);
  const findInput = useRef<HostRef | null>(null);
  // edits from outside (another device, a reformat) move or drop the folds as the text moved
  if (previous.current !== value) {
    const prev = previous.current;
    previous.current = value;
    const next = mapRanges(prev, value, folded);
    if (next.length !== folded.length || next.some((r, i) => r.from !== folded[i].from)) setFolded(next);
    if (extra.current.length && value !== produced.current) setExtras([]);
  }
  useEffect(() => { if (foldedAtStart.length) setFolded((now) => now.length ? now : [...foldedAtStart]); }, [foldedAtStart.length]);

  const ranges = [...folds, ...foldRanges(value)];
  const foldAt = (line: number) => ranges.find((r) => value.lastIndexOf("\n", r.from - 1) + 1 === line);
  const lineOf = (at: number) => value.lastIndexOf("\n", at - 1) + 1;
  const apply = (next: CodeState) => {
    selection.current = { ...selection.current, from: next.from, to: next.to };
    // the select event our own setSelectionRange raises is no move of the user's
    ours.current = [...ours.current.slice(-3), `${next.from}:${next.to}`];
    if (next.value !== value) onChange(next.value);
    setTimeout(() => (input.current)?.setSelectionRange(next.from, next.to), 0);
  };
  // every caret at once: the main one goes to the native input, the rest are drawn from `extraSelections`
  const carets = (): Carets => normalize({
    sels: [...extra.current, { anchor: selection.current.from, head: selection.current.to, goal: goal.current?.at === selection.current.to ? goal.current.column : undefined }],
    main: extra.current.length,
  });
  const commit = (next: Edited | { value: string; carets: Carets }) => {
    const main = mainSel(next.carets);
    produced.current = next.value;
    goal.current = main.goal === undefined ? null : { at: Math.max(main.anchor, main.head), column: main.goal };
    setExtras(next.carets.sels.filter((_, i) => i !== next.carets.main));
    apply({ value: next.value, from: Math.min(main.anchor, main.head), to: Math.max(main.anchor, main.head) });
  };
  const select = (next: Carets) => commit({ value: latest.current, carets: next });

  // Search
  const matches = search ? findMatches(value, search) : [];
  const activeAt = Math.min(active, matches.length - 1);
  const goTo = (dir: 1 | -1, query = search) => {
    if (!query) return;
    const all = findMatches(latest.current, query);
    // from the end of a selected match going down, from its start going up
    const at = stepMatch(all, dir > 0 ? selection.current.to : selection.current.from, dir);
    setActive(at);
    if (at < 0) return;
    const m = all[at];
    selection.current = { ...selection.current, from: m.from, to: m.to };
    input.current?.setSelectionRange(m.from, m.to);
  };
  const openSearch = () => {
    const { from, to } = selection.current;
    const picked = from !== to && !value.slice(from, to).includes("\n") ? value.slice(from, to) : null;
    const next = { ...(search ?? EMPTY_QUERY), ...(picked ? { search: picked } : {}) };
    setSearch(next);
    setTimeout(() => findInput.current?.focus(), 0);
  };
  const closeSearch = () => {
    setSearch(null);
    setTimeout(() => input.current?.focus(), 0);
  };
  const edited = (replaced: { value: string; at: number }) => {
    onChange(replaced.value);
    latest.current = replaced.value;
    selection.current = { ...selection.current, from: replaced.at, to: replaced.at };
    setTimeout(() => input.current?.setSelectionRange(replaced.at, replaced.at), 0);
    setActive(-1);
  };
  const replaceCurrent = () => {
    if (!search) return;
    const all = findMatches(value, search);
    const { from, to } = selection.current;
    const here = all.find((m) => m.from === from && m.to === to);
    const target = here ?? all[stepMatch(all, to, 1)];
    if (!target) return;
    const next = replaceOne(value, search, target);
    edited(next);
    // on to the match after the replaced one
    setTimeout(() => {
      const after = findMatches(next.value, search);
      const at = after.findIndex((m) => m.from >= next.at);
      const m = after[at < 0 ? 0 : at];
      if (!m) return;
      selection.current = { ...selection.current, from: m.from, to: m.to };
      input.current?.setSelectionRange(m.from, m.to);
      setActive(at < 0 ? 0 : at);
    }, 0);
  };
  const replaceEvery = () => {
    if (!search) return;
    const result = replaceAll(value, search);
    if (result.count) edited({ value: result.value, at: selection.current.to });
  };
  const toggleFold = (line: number, fold?: boolean) => {
    const range = foldAt(line);
    if (!range) return false;
    const open = folded.some((f) => f.from === range.from);
    if (fold === !open || fold === undefined) setFolded(open ? folded.filter((f) => f.from !== range.from) : [...folded, range]);
    return true;
  };

  const ask = async (explicit: boolean, at: number, x: number, y: number) => {
    if (!complete) return;
    const ticket = ++query.current;
    const result = await complete({ value, pos: at, explicit }).catch(() => null);
    if (ticket !== query.current) return;
    setMenu(result && result.options.length ? { from: result.from, to: result.to ?? at, options: result.options, selected: 0, x, y } : null);
  };
  // the options still matching the word typed since the list opened
  const word = menu ? value.slice(menu.from, selection.current.to) : "";
  const shown = menu && /^\w*$/.test(word) ? menu.options.filter((o) => o.label.toLowerCase().startsWith(word.toLowerCase())) : [];
  const accept = (option: CodeOption) => {
    if (!menu) return;
    const to = Math.max(menu.to, selection.current.to);
    const at = menu.from + option.label.length;
    setMenu(null);
    apply({ value: value.slice(0, menu.from) + option.label + value.slice(to), from: at, to: at });
  };

  const run = (command: CodeCommand, event: EditorKeyEvent) => {
    const state = { value, from: selection.current.from, to: selection.current.to };
    const name = typeof command === "string" ? command : null;
    if (name === "foldCode" || name === "unfoldCode") return toggleFold(lineOf(state.from), name === "foldCode");
    if (name === "foldAll") return setFolded(ranges), true;
    if (name === "unfoldAll") return setFolded([]), true;
    if (name === "startCompletion") return void ask(true, state.to, event.x, event.y), true;
    if (name === "openSearch") return openSearch(), true;
    if (name === "findNext" || name === "findPrevious") return search ? (goTo(name === "findNext" ? 1 : -1), true) : (openSearch(), true);
    if (name === "addCaretAbove" || name === "addCaretBelow") {
      select(addCaretVertical(value, carets(), name === "addCaretAbove" ? -1 : 1));
      return true;
    }
    if (name === "selectNextOccurrence" || name === "selectAllOccurrences") {
      const next = (name === "selectNextOccurrence" ? selectNextOccurrence : selectAllOccurrences)(value, carets());
      if (next) select(next);
      return true;
    }
    // the other commands edit one selection
    if (extra.current.length) setExtras([]);
    const result = (typeof command === "string" ? COMMANDS[command] : command)(state);
    if (result && typeof result === "object") apply(result);
    return result !== null && result !== false;
  };
  const bindings = { ...DEFAULT_KEYMAP, ...keymap };
  const keys = Object.fromEntries(Object.entries(bindings).map(([key, command]) => [normalizeKey(key), command]));

  // typing, deleting, pasting and moving at every caret; false for keys left to the native input
  const multiKey = (event: EditorKeyEvent) => {
    const all = carets();
    const mod = event.ctrlKey || event.metaKey;
    if (mod && !event.altKey) {
      const key = event.key.toLowerCase();
      if (key === "v") {
        void navigator.clipboard.readText().then((text) => {
          if (text) commit(pasteText(latest.current, carets(), text));
        }).catch(() => {});
        return true;
      }
      if (key === "c" || key === "x") {
        const text = selectedText(value, all);
        if (all.sels.every((sel) => sel.anchor === sel.head)) return true;
        void navigator.clipboard.writeText(text).catch(() => {});
        if (key === "x") commit(typeText(value, all, ""));
        return true;
      }
      setExtras([]);
      return false;
    }
    if (event.altKey || event.ctrlKey || event.metaKey) return false;
    if (CARET_KEYS.has(event.key)) {
      select(moveCarets(value, all, event.key as CaretKey, event.shiftKey));
      return true;
    }
    if (event.key === "Backspace" || event.key === "Delete") commit(deleteAt(value, all, event.key === "Delete"));
    else if (event.key === "Enter") {
      commit(typeText(value, all, (sel) => "\n" + indentAfter(value.slice(lineOf(Math.min(sel.anchor, sel.head)), Math.min(sel.anchor, sel.head)), indentUnit)));
    } else if (event.key === "Tab") commit(typeText(value, all, indentUnit));
    else if (event.key.length === 1 || /^[\uD800-\uDBFF][\uDC00-\uDFFF]$/.test(event.key)) commit(typeText(value, all, event.key));
    else return false;
    return true;
  };
  const insert = (event: EditorKeyEvent, text: string, back = 0) => {
    event.preventDefault();
    const { selectionStart: start, selectionEnd: end } = event;
    const caretAt = start + text.length - back;
    apply({ value: value.slice(0, start) + text + value.slice(end), from: caretAt, to: caretAt });
  };
  const messageAt = (at: number | null) => at === null ? null : marks.find((m) => m.message && m.from <= at && at <= m.to)?.message ?? null;
  // a caret move renders again only when it changes the matched brackets or the note: typing stays one commit
  const track = (event: EditorEvent, key = false) => {
    const echo = ours.current.indexOf(`${event.selectionStart}:${event.selectionEnd}`);
    if (echo >= 0) ours.current.splice(echo, 1);
    // with several carets a key event's selection may predate our last edit: only the select events move the main one
    if (extra.current.length && (key || echo >= 0)) {
      selection.current = { ...selection.current, x: event.x, y: event.y };
      return;
    }
    const prior = selection.current;
    const moved = prior.from !== event.selectionStart || prior.to !== event.selectionEnd;
    selection.current = { from: event.selectionStart, to: event.selectionEnd, x: event.x, y: event.y };
    if (moved && event.altClick) {
      // Alt+click keeps the selection it replaced; a drag keeps the one the press began with
      if (altPress.current?.id !== event.altClick) {
        altPress.current = { id: event.altClick, origin: { anchor: prior.from, head: prior.to }, base: extra.current };
      }
      setExtras(normalize({ sels: [...altPress.current.base, altPress.current.origin], main: 0 }).sels);
    } else if (moved && extra.current.length) setExtras([]);
    const next = event.selectionStart === event.selectionEnd ? event.selectionStart : null;
    const text = event.value ?? value;
    const before = caret === null ? null : matchBracket(text, caret);
    const after = next === null ? null : matchBracket(text, next);
    if (before?.at !== after?.at || before?.match !== after?.match || messageAt(caret) !== messageAt(next)) setCaret(next);
  };
  const match = caret === null ? null : matchBracket(value, caret);
  const note = tip ?? messageAt(caret);

  // line numbers and fold markers for the lines a fold does not hide
  const starts = [0];
  for (let i = value.indexOf("\n"); i >= 0; i = value.indexOf("\n", i + 1)) starts.push(i + 1);
  const visible = starts.map((start, i) => ({ start, n: i + 1 })).filter(({ start }) => !folded.some((f) => f.from < start && start <= f.to));

  const flag = (name: "caseSensitive" | "regexp" | "wholeWord", label: string, title: string) => (
    <button type="button" tabIndex={-1} title={title} aria-pressed={search?.[name]}
      className={`rounded px-1.5 py-0.5 font-mono text-[10.5px] ${search?.[name] ? "bg-copper/30 text-ink" : "text-ink-muted hover:bg-hover"}`}
      onMouseDownCapture={(e) => (e as { preventDefault?: () => void }).preventDefault?.()}
      onClick={() => search && setSearch({ ...search, [name]: !search[name] })}>{label}</button>
  );
  const action = (label: string, title: string, run: () => void) => (
    <button type="button" tabIndex={-1} title={title}
      className="rounded px-1.5 py-0.5 text-[11px] text-ink-soft hover:bg-hover"
      onMouseDownCapture={(e) => (e as { preventDefault?: () => void }).preventDefault?.()}
      onClick={run}>{label}</button>
  );
  const fieldKeys = (enter: () => void, back: () => void) => (event: KeyboardEvent<HTMLInputElement>) => {
    event.stopPropagation();
    if (event.key === "Escape") {
      event.preventDefault();
      closeSearch();
    } else if (event.key === "Enter" || event.key === "F3") {
      event.preventDefault();
      (event.shiftKey ? back : enter)();
    }
  };

  return (
    <div className={`flex w-full flex-col font-mono text-[12px] leading-[1.625] ${className}`}>
      {search && (
        <div role="search" className="mt-1 flex flex-col gap-1 border-b border-chipline px-2 pb-1.5 font-sans text-[11.5px]">
          <div className="flex flex-row items-center gap-1">
            <input ref={(node: HostRef | null) => { findInput.current = node; }} autoFocus value={search.search} placeholder="Find" aria-label="Find"
              className="min-w-0 flex-1 rounded border border-chipline bg-transparent px-2 py-0.5 text-ink focus:border-copper/60"
              onChange={(e) => { setSearch({ ...search, search: e.target.value }); setActive(-1); }}
              onKeyDown={fieldKeys(() => goTo(1), () => goTo(-1))} />
            {action("↓", "Next match (Enter)", () => goTo(1))}
            {action("↑", "Previous match (Shift+Enter)", () => goTo(-1))}
            {flag("caseSensitive", "Aa", "Match case")}
            {flag("regexp", ".*", "Regular expression")}
            {flag("wholeWord", "ab", "Whole word")}
            <span className="w-[56px] text-right text-[10.5px] text-ink-faint">
              {search.search ? (matches.length ? `${activeAt >= 0 ? activeAt + 1 : "-"} / ${matches.length}` : "no match") : ""}
            </span>
            {action("×", "Close (Esc)", closeSearch)}
          </div>
          <div className="flex flex-row items-center gap-1">
            <input value={search.replace} placeholder="Replace" aria-label="Replace"
              className="min-w-0 flex-1 rounded border border-chipline bg-transparent px-2 py-0.5 text-ink focus:border-copper/60"
              onChange={(e) => setSearch({ ...search, replace: e.target.value })}
              onKeyDown={fieldKeys(replaceCurrent, replaceEvery)} />
            {action("Replace", "Replace the match (Enter)", replaceCurrent)}
            {action("Replace all", "Replace every match (Shift+Enter)", replaceEvery)}
          </div>
        </div>
      )}
      <div className="flex w-full flex-row py-1.5">
      {lineNumbers && (
        <div className="flex w-[48px] shrink-0 flex-col text-[10.5px] leading-[19.5px] text-ink-faint">
          {visible.map(({ start, n }) => {
            const range = foldAt(start);
            const closed = range && folded.some((f) => f.from === range.from);
            return (
              <div key={n} className="flex h-[19.5px] flex-row items-center">
                <span className="flex-1 pr-1 text-right opacity-70">{n}</span>
                <span title={range ? (closed ? "Unfold line" : "Fold line") : undefined}
                  className="w-[14px] text-center text-[10px] hover:text-ink" onMouseDown={(e) => {
                  if (!range) return;
                  (e as { preventDefault?: () => void }).preventDefault?.();
                  toggleFold(start);
                }}>{range ? (closed ? "›" : "⌄") : ""}</span>
              </div>
            );
          })}
        </div>
      )}
      <richtext id={id} value={value} placeholder={placeholder} spellCheck={false} autoFocus={autoFocus}
        spans={spans(value, language, marks, folded, match ? [match.at, match.match] : [], matches, activeAt)}
        extraSelections={extras.map((sel) => [sel.anchor, sel.head] as const)}
        ref={(node: HostRef | null) => {
          input.current = node;
          if (typeof ref === "function") ref(node);
          else if (ref) (ref as { current: HostRef | null }).current = node;
        }}
        className="min-w-0 flex-1 pl-1.5 pr-3 font-mono text-[12px] leading-[19.5px] text-ink"
        onChange={(event) => {
          track(event);
          const typed = event.value.length > value.length && event.selectionStart === event.selectionEnd
            ? event.value.slice(event.selectionStart - 1, event.selectionStart) : "";
          onChange(event.value);
          if (menu && !/\w/.test(typed)) setMenu(null);
          if (/[\w.]/.test(typed) && (!menu || typed === ".")) void ask(false, event.selectionStart, event.x, event.y);
        }}
        onSelect={track}
        onFocus={onFocus}
        onBlur={() => { setMenu(null); onTip?.(null); onBlur?.(); }}
        onKeyDown={(event) => {
          track(event, true);
          if (shown.length) {
            const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
            if (step) {
              event.preventDefault();
              return setMenu({ ...menu!, selected: (menu!.selected + step + shown.length) % shown.length });
            }
            if (event.key === "Enter" || event.key === "Tab") {
              event.preventDefault();
              return accept(shown[Math.min(menu!.selected, shown.length - 1)]);
            }
            if (event.key === "Escape") {
              event.preventDefault();
              return setMenu(null);
            }
          }
          if (event.key === "Escape" && note) {
            event.preventDefault();
            return onTip?.(null);
          }
          if (event.key === "Escape" && (search || extra.current.length)) {
            event.preventDefault();
            return search ? closeSearch() : setExtras([]);
          }
          onKeyDown?.(event);
          if ((event as { defaultPrevented?: boolean }).defaultPrevented || event.isComposing) return;
          const command = keys[keyName(event)];
          if (command && run(command, event)) return event.preventDefault();
          if (extra.current.length && multiKey(event)) return event.preventDefault();
          if (event.altKey || event.ctrlKey || event.metaKey) return;
          const { selectionStart: start, selectionEnd: end } = event;
          const next = value[start] ?? "";
          if (event.key === "Tab") {
            if (start !== end || event.shiftKey) {
              event.preventDefault();
              return apply(indentLines({ value, from: start, to: end }, indentUnit, event.shiftKey ? -1 : 1));
            }
            return insert(event, indentUnit);
          }
          if (event.key === "Enter" && !event.shiftKey) {
            const line = value.slice(lineOf(start), start);
            const between = AUTO_PAIRS[value[start - 1]] === next && /[([{]/.test(value[start - 1] ?? "");
            const indent = indentAfter(line, indentUnit);
            if (between) return insert(event, "\n" + indent + "\n" + /^[ \t]*/.exec(line)![0], 1 + /^[ \t]*/.exec(line)![0].length);
            return insert(event, "\n" + indent);
          }
          if (event.key === "Backspace" && start === end && start > 0) {
            const prev = value[start - 1];
            if (AUTO_PAIRS[prev] && AUTO_PAIRS[prev] === next) {
              event.preventDefault();
              return apply({ value: value.slice(0, start - 1) + value.slice(start + 1), from: start - 1, to: start - 1 });
            }
            const before = value.slice(lineOf(start), start);
            if (before && /^ +$/.test(before)) {
              event.preventDefault();
              const cut = before.length - ((before.length - 1) % indentUnit.length) - 1;
              return apply({ value: value.slice(0, start - before.length + cut) + value.slice(start), from: start - before.length + cut, to: start - before.length + cut });
            }
            return;
          }
          // closing brackets and quotes as CodeMirror's closeBrackets does
          if (start === end && (event.key === ")" || event.key === "]" || event.key === "}" || event.key === '"' || event.key === "'") && next === event.key) {
            event.preventDefault();
            return apply({ value, from: start + 1, to: start + 1 });
          }
          const close = AUTO_PAIRS[event.key];
          if (close && start === end && (!next || /[\s)\]},:;]/.test(next)) && !(close === event.key && /\w/.test(value[start - 1] ?? ""))) {
            return insert(event, event.key + close, 1);
          }
        }} />
      {shown.length > 0 && menu && (
        <EditorPopup left={menu.x} top={menu.y + 3}>
          <div className="flex max-h-[16em] min-w-[180px] flex-col overflow-y-auto font-mono text-[11.5px]" role="listbox">
            {shown.slice(0, 50).map((option, i) => (
              <button key={option.label} type="button" tabIndex={-1} role="option" aria-selected={i === menu.selected}
                className={`flex shrink-0 flex-row items-baseline gap-4 rounded px-2 py-0.5 text-left ${i === menu.selected ? "bg-copper/30 text-ink" : "text-ink-soft hover:bg-hover"}`}
                onMouseDownCapture={(e) => (e as { preventDefault?: () => void }).preventDefault?.()}
                onClick={() => accept(option)}>
                <span>{option.label}</span>
                {option.detail && <span className="min-w-0 truncate text-ink-faint">{option.detail}</span>}
              </button>
            ))}
          </div>
        </EditorPopup>
      )}
      {note && !shown.length && (
        <EditorPopup left={selection.current.x} top={selection.current.y + 3}>
          <div className="max-h-[280px] max-w-[640px] overflow-auto whitespace-pre-wrap px-1 font-mono text-[11px] text-ink">{note}</div>
        </EditorPopup>
      )}
      </div>
    </div>
  );
}
