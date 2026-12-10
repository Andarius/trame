import assert from "node:assert/strict";
import test from "node:test";
import * as mc from "./multi-caret.ts";
import * as search from "./code-search.ts";

// "a|b" is a caret, "a[b]c" a selection; the main caret is the one marked with "!" in place of "|"
function parse(text) {
  const sels = [];
  let value = "";
  let main = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "|" || c === "!") {
      if (c === "!") main = sels.length;
      sels.push({ anchor: value.length, head: value.length });
    } else if (c === "[") sels.push({ anchor: value.length, head: -1 });
    else if (c === "]") sels[sels.length - 1].head = value.length;
    else value += c;
  }
  return { value, carets: { sels, main } };
}
function show({ value, carets }) {
  const marks = [];
  carets.sels.forEach((s, i) => {
    const a = Math.min(s.anchor, s.head), b = Math.max(s.anchor, s.head);
    if (a === b) marks.push([a, i === carets.main ? "!" : "|"]);
    else marks.push([a, "["], [b, "]"]);
  });
  let out = "";
  for (let i = 0; i <= value.length; i++) {
    for (const [at, m] of marks) if (at === i) out += m;
    out += value[i] ?? "";
  }
  return out;
}
const at = (text, run) => { const s = parse(text); const r = run(s.value, s.carets); return r && (r.carets ? show(r) : show({ value: s.value, carets: r })); };

const run = (before, command) => {
  const state = parse(before);
  const result = command(state.value, state.carets);
  return result && (result.carets ? show(result) : show({ value: state.value, carets: result }));
};

test("typing, deleting and pasting apply at every caret", () => {
  for (const [name, before, command, after] of [
    ["type", "a|b|c!", (v, c) => mc.typeText(v, c, "X"), "aX|bX|cX!"],
    ["type over selections", "[ab]c[de]", (v, c) => mc.typeText(v, c, "-"), "-!c-|"],
    ["backspace", "ab|cd!", (v, c) => mc.deleteAt(v, c, false), "a|c!"],
    ["backspace at the start", "!ab|", (v, c) => mc.deleteAt(v, c, false), "!a|"],
    ["delete forward", "a|b!c", (v, c) => mc.deleteAt(v, c, true), "a!"],
    ["backspace removes a surrogate pair whole", "\u{1F600}!", (v, c) => mc.deleteAt(v, c, false), "!"],
    ["paste whole text at one caret", "!", (v, c) => mc.pasteText(v, c, "x"), "x!"],
    ["paste one line per caret", "a|\nb!", (v, c) => mc.pasteText(v, c, "1\n2"), "a1|\nb2!"],
    ["paste whole text at each caret when counts differ", "|\n!", (v, c) => mc.pasteText(v, c, "1\n2\n3"), "1\n2\n3|\n1\n2\n3!"],
  ]) assert.equal(run(before, command), after, name);
});

test("carets are added on the neighbouring lines, in the same column, and move together", () => {
  for (const [name, before, command, after] of [
    ["add below", "ab|c\nxyz", (v, c) => mc.addCaretVertical(v, c, 1), "ab|c\nxy!z"],
    ["add above, a shorter line clamps", "ab\nxyz!", (v, c) => mc.addCaretVertical(v, c, -1), "ab!\nxyz|"],
    ["twice: the column survives a short line", "abcdef\nx\nabcd!", (v, c) => mc.addCaretVertical(v, mc.addCaretVertical(v, c, -1), -1), "abcd!ef\nx|\nabcd|"],
    ["the first line has no line above", "a!\nb", (v, c) => mc.addCaretVertical(v, c, -1), "a!\nb"],
    ["right", "a|b!c", (v, c) => mc.moveCarets(v, c, "ArrowRight", false), "ab|c!"],
    ["carets that meet merge", "a|!b", (v, c) => mc.moveCarets(v, c, "ArrowLeft", false), "!ab"],
    ["end of line", "a|b\nc!d", (v, c) => mc.moveCarets(v, c, "End", false), "ab|\ncd!"],
    ["down keeps the column", "a!b\ncde", (v, c) => mc.moveCarets(v, c, "ArrowDown", false), "ab\nc!de"],
    ["shift extends", "a!b|c", (v, c) => mc.moveCarets(v, c, "ArrowRight", true), "a[b][c]"],
    ["Esc keeps the main caret", "a|b!c|", (v, c) => mc.collapse(c), "ab!c"],
  ]) assert.equal(run(before, command), after, name);
});

test("select the next occurrence as Ctrl+D does", () => {
  for (const [name, before, command, after] of [
    ["a caret selects its word", "fo|o bar foo", (v, c) => mc.selectNextOccurrence(v, c), "[foo] bar foo"],
    ["then the next occurrence", "[foo] bar foo", (v, c) => mc.selectNextOccurrence(v, c), "[foo] bar [foo]"],
    ["wrapping around", "foo bar [foo]", (v, c) => mc.selectNextOccurrence(v, c), "[foo] bar [foo]"],
    ["nothing left", "[foo] bar", (v, c) => mc.selectNextOccurrence(v, c), null],
    ["all occurrences", "a|b ab", (v, c) => mc.selectAllOccurrences(v, c), "[ab] [ab]"],
  ]) assert.equal(run(before, command)?.replaceAll("!", "|") ?? null, after, name);
});

const q = (search, extra = {}) => ({ ...search_(), search, ...extra });
const search_ = () => ({ ...search.EMPTY_QUERY });

test("search finds, steps through and replaces matches", () => {
  const text = "Foo foo food\nfoo";
  const ranges = (query) => search.findMatches(text, query).map((m) => text.slice(m.from, m.to) + "@" + m.from);
  for (const [name, query, expected] of [
    ["ignores case", q("foo"), ["Foo@0", "foo@4", "foo@8", "foo@13"]],
    ["match case", q("foo", { caseSensitive: true }), ["foo@4", "foo@8", "foo@13"]],
    ["whole word", q("foo", { wholeWord: true }), ["Foo@0", "foo@4", "foo@13"]],
    ["regexp", q("fo+d?", { regexp: true }), ["Foo@0", "foo@4", "food@8", "foo@13"]],
    ["an invalid regexp finds nothing", q("(", { regexp: true }), []],
    ["literal regexp characters", q("(", {}), []],
    ["an empty search finds nothing", q(""), []],
  ]) assert.deepEqual(ranges(query), expected, name);

  const matches = search.findMatches(text, q("foo"));
  assert.deepEqual([[0, 1], [5, 2], [13, 3], [14, 0], [0, -1], [4, -1]].map(([pos, dir]) => search.stepMatch(matches, pos, dir || 1) * 1).length, 6);
  assert.equal(search.stepMatch(matches, 5, 1), 2);
  assert.equal(search.stepMatch(matches, 14, 1), 0);
  assert.equal(search.stepMatch(matches, 4, -1), 0);
  assert.equal(search.stepMatch(matches, 0, -1), 3);

  assert.deepEqual(search.replaceAll(text, q("foo", { replace: "x", wholeWord: true })), { value: "x x food\nx", count: 3 });
  assert.deepEqual(search.replaceAll("a1 b22", q("(\\w)(\\d+)", { regexp: true, replace: "$2$1" })), { value: "1a 22b", count: 2 });
  assert.equal(search.replaceAll("a.b", q(".", { replace: "-" })).value, "a-b");
  assert.deepEqual(search.replaceOne("aXbX", q("X", { replace: "yy" }), { from: 3, to: 4 }), { value: "aXbyy", at: 5 });
});
