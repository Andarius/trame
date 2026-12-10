import test from "node:test";
import assert from "node:assert/strict";
import { PageDocument } from "./page-autosave.ts";
import { blocksToMarkdown } from "./page-serialize.ts";

const content = (text) => [{ type: "text", id: "intro", text }];
const page = { title: "Runbook", content: content("Before") };

test("a focused editor or a locally edited draft wins over a late poll", async () => {
  let load = () => Promise.resolve(page);
  let focused = false;
  const doc = new PageDocument(() => load(), async () => {}, () => focused);
  await doc.refresh();
  let finish;
  load = () => new Promise(resolve => { finish = resolve; });
  const poll = doc.refresh(true);
  focused = true;
  finish({ ...page, title: "Stale" });
  await poll;
  assert.equal(doc.read().page.title, "Runbook");
  focused = false;
  const second = doc.refresh(true);
  doc.changeBlocks(content("Draft"));
  await doc.flush();
  finish(page);
  await second;
  assert.equal(doc.read().page.content[0].text, "Draft");
});

test("unmount flushes pending changes in order behind an in-flight save", async () => {
  const saves = [];
  let finish;
  const doc = new PageDocument(async () => page, patch => {
    saves.push(patch);
    return new Promise(resolve => { finish = resolve; });
  }, () => false);
  await doc.refresh();
  doc.changeBlocks(content("First edit"));
  const saving = doc.flush();
  doc.changeBlocks(content("Second edit"));
  const leaving = doc.flush();
  assert.equal(saves.length, 1);
  finish();
  await saving;
  assert.deepEqual(saves[1], { content: content("Second edit") });
  finish();
  await leaving;
  assert.equal(doc.read().saving, false);
});

test("retry retains the latest unsaved edit and round trips its Markdown", async () => {
  let stored = page;
  let offline = true;
  const doc = new PageDocument(async () => structuredClone(stored), async (patch) => {
    if (offline) throw new Error("offline");
    stored = { ...stored, ...structuredClone(patch) };
  }, () => false);
  await doc.refresh();
  doc.changeBlocks(content("A **bold** [link](https://example.org)."));
  await doc.flush();
  assert.match(doc.read().error, /offline/);
  await doc.refresh(true);
  offline = false;
  await doc.retry();
  const opened = new PageDocument(async () => structuredClone(stored), async () => {}, () => false);
  await opened.refresh();
  const saved = opened.read().page;
  assert.equal(blocksToMarkdown(saved.title, saved.content), "# Runbook\n\nA **bold** [link](https://example.org).\n");
});

test("metadata refresh preserves locally keyed blocks after JSONB reorders fields", async () => {
  const jsonb = { title: "Rename", content: [{ id: "intro", text: "Before", type: "text" }] };
  let remote = page;
  const doc = new PageDocument(async () => structuredClone(remote), async () => {}, () => false);
  await doc.refresh();
  const before = doc.read().page.content;
  remote = jsonb;
  await doc.refresh(true);
  assert.equal(doc.read().page.title, "Rename");
  assert.equal(doc.read().page.content, before);
});

test("only repeated local typing carries the editor origin; peers see every draft", async () => {
  const doc = new PageDocument(async () => page, async () => {}, () => false);
  await doc.refresh();
  const origin = Symbol();
  const seen = [];
  doc.subscribe(source => seen.push([source, doc.read().page.content[0].text, doc.read().saving]));
  doc.changeBlocks(content("F"), origin);
  doc.changeBlocks(content("Fi"), origin);
  await doc.flush();
  assert.deepEqual(seen, [[undefined, "F", true], [origin, "Fi", true], [undefined, "Fi", false]]);
});
