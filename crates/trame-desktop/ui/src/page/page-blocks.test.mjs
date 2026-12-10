import test from "node:test";
import assert from "node:assert/strict";
import { sectionMeta, todoNumbers, toggleTodo } from "./page-blocks.ts";
import { currentBlockIndex, ensureIds } from "./page-ids.ts";
import { blocksToMarkdown } from "./page-serialize.ts";
import { trameScheme } from "./page-links.ts";

const todo = (id, extra = {}) => ({type: "todo", id, text: id, ...extra});
const heading = (text) => ({type: "heading", text});

test("checking a parent moves all nested blocks and stamps only that todo", () => {
  const nested = {type: "text", indent: 1, text: "child"};
  const end = heading("Next");
  const blocks = [todo("alpha"), nested, todo("beta"), todo("finished", {done:true}), end];
  const moved = toggleTodo(blocks, 0, "2026-06-10");
  assert.deepEqual(moved, [blocks[2], blocks[3], todo("alpha", {done:true, text:"alpha {{trame:completed_at=2026-06-10}}"}), nested, end]);
  const reopened = toggleTodo(moved, 2, "2026-06-11");
  assert.deepEqual(reopened, [blocks[2], todo("alpha", {done:false, text:"alpha {{trame:updated_at=2026-06-11}}"}), nested, blocks[3], end]);
});

test("numbered todo runs retain positions and serialize with nested numbering", () => {
  const blocks = [todo("a", {numbered:true}), todo("child", {indent:1, numbered:true}), todo("b", {numbered:true})];
  const checked = toggleTodo(blocks, 0, "2026-06-11");
  assert.deepEqual(checked.map(b => b.id), ["a","child","b"]);
  assert.deepEqual(todoNumbers(checked), [1,1,2]);
  assert.equal(blocksToMarkdown("Checklist", checked), "# Checklist\n\n1. [x] a {{trame:completed_at=2026-06-11}}\n  1. [ ] child\n2. [ ] b\n");
});

test("stored marked headings share tab strips until a fold starts a separate section", () => {
  const blocks = [heading("Top"), heading("One {{tab}}"), heading("Ordinary"), heading("Two {{tab}}"),
    todo("inside"), heading("Later {{fold}}"), todo("hidden"), heading("Last {{tab}}")];
  const {of, heads} = sectionMeta(blocks);
  assert.deepEqual([...heads], [[1, [{i:1,title:"One"}, {i:3,title:"Two"}]], [7,[{i:7,title:"Last"}]]]);
  assert.equal(of.has(0), false);
  assert.deepEqual(of.get(2), {kind:"tab",group:1,tab:0});
  assert.deepEqual(of.get(4), {kind:"tab",group:1,tab:1});
  assert.deepEqual(of.get(6), {kind:"fold",group:5,tab:0});
});

test("legacy ids are unique and stable after a write", () => {
  const existing = todo("existing");
  const database = {type:"database",db_id:"db"};
  const blocks = ensureIds([existing, heading("Same"), heading("Same"), database]);
  assert.equal(blocks[0], existing);
  assert.equal(blocks[3], database);
  assert.match(blocks[1].id, /^[0-9a-f]{8}$/);
  assert.notEqual(blocks[1].id, blocks[2].id);
  assert.deepEqual(ensureIds(blocks), blocks);
});

test("writes follow a moved block, preserve unrelated edits and reject stale targets", () => {
  const old = [todo("a"), todo("b")];
  const moved = [{text: "b", id: "b", type: "todo"}, todo("a", {done: true})];
  assert.equal(currentBlockIndex(old, moved, 1), 0);
  assert.equal(currentBlockIndex(old, moved, 0), -1);
  assert.equal(currentBlockIndex(old, [todo("a")], 1), -1);
  const legacy = [heading("Same"), heading("Same")];
  assert.equal(currentBlockIndex(legacy, [{text: "Same", type: "heading"}, legacy[1]], 0), 0);
  assert.equal(currentBlockIndex(legacy, [heading("New"), ...legacy], 1), -1);
});

test("Trame links route by kind and validate the complete entity id", () => {
  const id = "12345678-aaaa-bbbb-cccc-123456789abc";
  assert.deepEqual(trameScheme(`trame://session/${id}/?x=1`), {kind:"card",id});
  assert.deepEqual(trameScheme(`trame://page/${id}#block`), {kind:"page",id});
  assert.deepEqual(trameScheme("trame://board?q=status%3Aactive"), {kind:"board",q:"status:active"});
  assert.deepEqual(trameScheme("trame://view/My%20view"), {kind:"view",name:"My view"});
  assert.equal(trameScheme(`trame://page/${id}/bad`), null);
});
