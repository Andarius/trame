import assert from "node:assert/strict";
import test from "node:test";
import { groupSections, parseMarkdown, splitTables, toggleMarkdownTodo, chooseMarkdownDecision } from "./md-blocks.ts";
import { parseDecision } from "./decision.ts";
import { linkHref, parseInline } from "./inline-tokens.ts";

test("paragraphs, nested tasks, and doubly quoted items retain their document line numbers", () => {
  const text = [
    "# A heading", "First line", "Second line", "- [ ] open", "  4. [X] done", "\t  - detail",
    "> > + [ ] quoted", "", "---", "```text", "- [ ] source only", "```",
  ].join("\r\n");
  const blocks = parseMarkdown(text);
  assert.deepEqual(blocks.map(block => block.kind), ["heading", "paragraph", "list", "quote", "rule", "fence"]);
  assert.deepEqual(blocks[1].text, ["First line", "Second line"]);
  assert.deepEqual(blocks[2].items.map(({ line, indent, ordinal, done }) => [line, indent, ordinal, done]), [
    [3, 0, undefined, false], [4, 1, "4.", true], [5, 2, undefined, undefined],
  ]);
  assert.equal(blocks[3].blocks[0].blocks[0].items[0].line, 6);
  assert.equal(toggleMarkdownTodo(text, 4), text.replace("[X] done", "[ ] done"));
  assert.equal(toggleMarkdownTodo(text, 6), text.replace("[ ] quoted", "[x] quoted"));
  assert.equal(toggleMarkdownTodo(text, 10), text);
});

test("escaped table pipes, alignment and widths survive neighboring blocks", () => {
  const text = ["Intro", "| Name | Status |", "| :---: | ------: |", "| one \\| two | {{green:done}} |", "| three |", "# Next | chapter"].join("\n");
  const blocks = parseMarkdown(text);
  assert.deepEqual(blocks.map(block => block.kind), ["paragraph", "table", "heading"]);
  assert.deepEqual(blocks[1].table, {
    header: ["Name", "Status"],
    columns: [{ align: "center", width: null }, { align: "right", width: 48 }],
    rows: [["one | two", "{{green:done}}"], ["three", ""]],
    rowAnchors: ["one \\  two   {{green:done}}", "three"],
  });
});

const TABLE = "| | A |\n| --- | --- |\n| b | `c` |";
const indent = (text) => text.replace(/^/gm, "    ");
const quoted = (text) => text.replace(/^/gm, "> ");
for (const [name, text, parts] of [
  ["a table between prose", `Before:\n\n${TABLE}\n\n  after\n\nend`, ["Before:", [TABLE], "  after\n\nend"]],
  ["a table alone", TABLE, [[TABLE]]],
  ["two tables", `${TABLE}\n\n${TABLE}\n`, [[TABLE], [TABLE]]],
  ["pipes that are no table", "a | b\n\n```\n| A |\n| --- |\n```\n", ["a | b\n\n```\n| A |\n| --- |\n```\n"]],
  ["a table still being written", "Rows:\n| A | B |\n| --- | --- |\n| half", ["Rows:", ["| A | B |\n| --- | --- |\n| half"]]],
  ["a separator still being written", "| A | B |\n| -", ["| A | B |\n| -"]],
  ["a pipeline over a rule", "build | test\n---\ncat log | head\n", ["build | test\n---\ncat log | head\n"]],
  ["a table in a tilde fence", `~~~\n${TABLE}\n\`\`\`\n${TABLE}\n~~~\n\n${TABLE}`, [`~~~\n${TABLE}\n\`\`\`\n${TABLE}\n~~~`, [TABLE]]],
  ["a table in indented code", `Say:\n\n${indent(TABLE)}`, [`Say:\n\n${indent(TABLE)}`]],
  ["a table in a list item", `1. Say:\n\n${indent(TABLE)}\n\nend`, ["1. Say:", [indent(TABLE)], "end"]],
  ["a quoted table", `Before:\n\n${quoted(`Say:\n\n${TABLE}`)}\n\nend`, ["Before:", [quoted(`Say:\n\n${TABLE}`)], "end"]],
  ["a quote without a table", "> a | b\n\nend", ["> a | b\n\nend"]],
]) {
  test(`a text is cut around its tables: ${name}`, () =>
    assert.deepEqual(splitTables(text).map(part => part.table ? [part.text] : part.text), parts));
}

test("marked headings create a tab strip and independent folds, including unmarked headings in each panel", () => {
  const headings = ["# Intro", "## {{tab}} Alpha", "### Details", "## Beta {{tab}}", "## More {{FOLD}}", "Folded text", "## Gamma {{tab}}"];
  const sections = groupSections(parseMarkdown(headings.join("\n")));
  assert.deepEqual(sections.map(section => section.kind), ["heading", "tabs", "fold", "tabs"]);
  assert.deepEqual(sections[1].tabs.map(({ title, blocks }) => [title, blocks.map(block => block.kind)]), [
    ["Alpha", ["heading"]], ["Beta", []],
  ]);
  assert.equal(sections[2].title, "More");
  assert.deepEqual(sections[2].blocks[0].text, ["Folded text"]);
});

test("decision writes preserve surrounding bytes, original quote prefixes and selected option identity", () => {
  const text = "Before\r\n> > ````decision\r\n>  >   Question\n>> Alpha\r\n> > Beta | recommended\r\n> > {{trame:ask=@julien}}\r\n> > ````\r\nAfter";
  const next = chooseMarkdownDecision(text, 1, 1, "Julien");
  assert.match(next, /\{\{trame:answer=Beta\}\} \{\{trame:answered_by=Julien\}\} \{\{trame:completed_at=\d{4}-\d{2}-\d{2}\}\}/);
  assert.equal(next.replace(/ \{\{trame:answer=[^}]*\}\} \{\{trame:answered_by=[^}]*\}\} \{\{trame:completed_at=[^}]*\}\}/, ""), text);
  assert.equal(chooseMarkdownDecision(next, 1, 0, "Julien"), next);
  assert.equal(chooseMarkdownDecision(text, 0, 0, "Julien"), text);
  assert.equal(chooseMarkdownDecision(text, 1, 200, "Julien"), text);
});

test("unterminated quoted decisions get a matching closer before the next unquoted block", () => {
  const source = ">  ````decision\n> Question\n> Alpha\nUnquoted!";
  const result = chooseMarkdownDecision(source, 0, 0, "Julien");
  assert.match(result, /^>  ````decision\n> Question\n> Alpha\n> \{\{trame:answer=Alpha\}\}[^\n]*\n>  ````\nUnquoted!$/);
  assert.match(chooseMarkdownDecision("```decision\nQuestion\nAlpha\n", 0, 0, "Julien"), /\n```\n$/);
});

test("free and multi-select decision answers persist as marks on the existing fence", () => {
  const free = "```decision\nWhere should we meet?\n```";
  const multi = "```decision\nWhich regions?\nEU | recommended\nAsia\n{{trame:pick=many}}\n```";
  const read = (text) => parseDecision(parseMarkdown(text)[0].source).answers;
  assert.deepEqual(read(chooseMarkdownDecision(free, 0, "  At the {office}  ", "Julien")), ["At the office"]);
  assert.deepEqual(read(chooseMarkdownDecision(multi, 0, [0, 1, "North America"], "Julien")), ["EU", "Asia", "North America"]);
  assert.equal(chooseMarkdownDecision(free, 0, ["home", "office"], "Julien"), free);
  assert.equal(chooseMarkdownDecision(multi, 0, [0, 99], "Julien"), multi);
  assert.equal(chooseMarkdownDecision(multi, 0, [], "Julien"), multi);
});

test("inline markup becomes typed tokens and executable link schemes stay literal", () => {
  const text = "snake_case **one** *two* ~~three~~ `#4` {{green:done}} {{trame:due=2026-12-01}} #126 [bad](javascript:alert)";
  assert.deepEqual(parseInline(text).filter(token => token.kind !== "text").map(token => token.kind), [
    "strong", "emphasis", "strike", "code", "pill", "mark", "issue",
  ]);
  assert.equal(parseInline(text).at(-1).text, " [bad](javascript:alert)");
  assert.equal(linkHref("//elsewhere.example/"), undefined);
  assert.equal(linkHref("/\\elsewhere.example/"), undefined);
  assert.equal(linkHref("data:text/html,hello"), undefined);
  assert.equal(linkHref(" file:///tmp/readme%20notes.md "), "file:///tmp/readme%20notes.md");
});

test("bare and labeled Trame links keep hrefs and surrounding punctuation", () => {
  assert.deepEqual(parseInline("[page](trame://page/abc) and trame://session/def."), [
    { kind: "link", label: "page", href: "trame://page/abc" },
    { kind: "text", text: " and " },
    { kind: "link", href: "trame://session/def" },
    { kind: "text", text: "." },
  ]);
});

test("backtick runs preserve code with internal backticks and decorated words keep their styles", () => {
  assert.deepEqual(parseInline("`` a ` b `` ***strong italic***"), [
    { kind: "code", text: "a ` b" },
    { kind: "text", text: " " },
    { kind: "strong", children: [{ kind: "emphasis", children: [{ kind: "text", text: "strong italic" }] }] },
  ]);
});
