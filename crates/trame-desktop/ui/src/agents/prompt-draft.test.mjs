// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate as settled } from "node:timers/promises";
import { PromptDraft } from "./prompt-draft.ts";

const PNG = "\x89PNG\r\n\x1a\n\0\0\0\rIHDR\0\0\0\x10\0\0\0\x10";
const file = (name, head = PNG) => new File([Uint8Array.from(head, (c) => c.charCodeAt(0))], name, { type: "image/png" });
const run = (change) => ({ status: "ready", writer: true, connected: true, epoch: "1", canResume: true, ...change });
const small = (name) => ({ name, width: 16, height: 16, thumb: "data:image/png;base64,eA==" });
const LEFT = "Not sent: the conversation was closed before the message went out.";
const TAKEN = "Not sent: this window no longer drives this run.";

/** A draft shown by `view`, whose uploads and answers wait for the test; `sent` is what the run got. */
function setup(now = run()) {
  const sent = [], uploads = [], answers = [];
  const draft = new PromptDraft({
    resize: async (_image, { type }) => new Blob(["x"], { type }),
    painted: async () => {},
    upload: (image, signal) => new Promise((done, fail) => {
      signal.addEventListener("abort", () => fail(signal.reason));
      uploads.push({ done, fail, signal });
    }),
  });
  const open = (now) => {
    const view = {
      run: now,
      restart: async () => {},
      send: (message) => (sent.push(message), new Promise((answer) => answers.push(answer))),
    };
    draft.join(view);
    return view;
  };
  const become = async (view, now) => {
    view.run = now;
    draft.follow(view);
    await settled();
  };
  const state = () => ({ text: draft.state.text, images: draft.state.images.map((i) => i.name), sending: draft.state.sending, notice: draft.state.notice });
  return { draft, view: open(now), open, become, sent, uploads, answers, state };
}

test("Enter before a paste is read sends the message after it, if nothing else changed", async () => {
  for (const [name, meanwhile, sent, notice] of [
    ["an image", ({ paste }) => paste.done([file("a.png")]), { text: "look", images: ["id"], pictures: [small("a.png")] }, null],
    ["text after all", ({ draft, paste }) => (draft.setText("look: cells"), paste.done([])), { text: "look: cells" }, null],
    ["typed on", ({ draft, paste }) => (draft.setText("look at"), paste.done([file("a.png")])), null, null],
    ["typed on, and text after all", ({ draft, paste }) => (draft.setText("look at"), draft.setText("look at cells"), paste.done([])), null, null],
    ["one more image", ({ draft, paste }) => (paste.done([file("a.png")]), draft.add([file("b.png")])), null, null],
    ["an image removed", ({ draft, paste }) => (draft.remove(0), paste.done([file("a.png")])), null, null],
    ["a refused file", ({ paste }) => paste.done([file("a.png"), file("a.pdf", "%PDF")]), null, "a.pdf is not a PNG, JPEG, WebP or GIF image."],
    ["a failed read", ({ paste }) => paste.fail(new Error("The clipboard's image could not be read.")), null, "The clipboard's image could not be read."],
    ["no image", ({ paste }) => paste.done([]), null, "Nothing was pasted: no copied file is an image."],
    ["Esc", ({ draft, paste }) => (assert.equal(draft.stop(), true), paste.done([file("a.png")])), null, null],
    ["another writer", ({ view, paste }) => ((view.run = run({ writer: false })), paste.done([file("a.png")])), null, TAKEN],
    ["the view closed", ({ draft, view, paste }) => (draft.leave(view), paste.done([file("a.png")])), null, LEFT],
  ]) {
    const t = setup();
    if (name === "an image removed") await t.draft.add([file("0.png")]);
    t.draft.setText("look");
    const paste = {};
    void t.draft.add(new Promise((done, fail) => Object.assign(paste, { done, fail })));
    void t.draft.submit(t.view);
    assert.equal(t.state().sending, false, name);
    void meanwhile({ ...t, paste });
    await settled();
    t.uploads.forEach((u) => u.done("id"));
    await settled();
    assert.deepEqual([t.sent, t.state().notice], [sent ? [sent] : [], notice], name);
    assert.equal(!!t.state().sending, !!sent, name);
  }
});

test("a message to a stopped run goes out when it is ready, or unlocks for good with a reason", async () => {
  for (const [name, now, sent, notice] of [
    ["starting", { status: "starting", epoch: "2" }, false, undefined],
    ["the stopped run, again", { status: "stopped" }, false, undefined],
    ["reconnecting", { epoch: "2", connected: false, writer: false }, false, undefined],
    ["ready", { epoch: "2" }, true, undefined],
    ["stopped again", { status: "failed", epoch: "2" }, false, "Not sent: the agent stopped before it was ready."],
    ["another writer", { epoch: "2", writer: false }, false, TAKEN],
    ["already at work", { status: "busy", epoch: "2" }, false, "Not sent: the agent is no longer ready for a message."],
  ]) {
    const t = setup(run({ status: "stopped" }));
    t.draft.setText("go on");
    void t.draft.submit(t.view);
    await t.become(t.view, run(now));
    assert.deepEqual(t.sent, sent ? [{ text: "go on" }] : [], name);
    assert.deepEqual([!!t.state().sending, t.state().notice], [notice === undefined, notice ?? null], name);
    if (!notice) continue;
    await t.become(t.view, run({ epoch: "3" }));
    assert.deepEqual([t.sent, t.state().text], [[], "go on"], `${name}: never sent later`);
  }
});

test("a message outlives its view until the run takes it", async () => {
  const message = { text: "look", images: ["a.png"] };
  const upload = async (t) => (t.uploads[0].done("id"), await settled());
  for (const [name, steps, sent, left] of [
    ["uploaded after the view closed", async (t) => (t.draft.leave(t.view), await upload(t)), 0, { ...message, sending: false, notice: LEFT }],
    ["shown again, still uploading", async (t) => (t.draft.leave(t.view), t.open(run())), 0, { ...message, sending: "soon", notice: null }],
    ["shown again, then uploaded", async (t) => (t.draft.leave(t.view), t.open(run()), await upload(t)), 1, { ...message, sending: "out", notice: null }],
    ["uploaded before the new view is attached", async (t) => {
      t.draft.leave(t.view);
      const view = t.open(run({ status: undefined, connected: false }));
      await upload(t);
      assert.equal(t.sent.length, 0);
      await t.become(view, run());
    }, 1, { ...message, sending: "out", notice: null }],
    ["closed before the answer, taken", async (t) => (await upload(t), t.draft.leave(t.view), t.answers[0]({ accepted: true })), 1,
      { text: "", images: [], sending: false, notice: null }],
    ["closed before the answer, refused", async (t) => (await upload(t), t.draft.leave(t.view), t.answers[0]({ accepted: false, reason: "busy" })), 1,
      { ...message, sending: false, notice: "busy" }],
    ["an upload that fails", async (t) => t.uploads[0].fail(new Error("machine offline")), 0,
      { ...message, sending: false, notice: "Not sent: machine offline" }],
  ]) {
    const t = setup();
    t.draft.setText("look");
    await t.draft.add([file("a.png")]);
    void t.draft.submit(t.view);
    await settled();
    await steps(t);
    await settled();
    assert.deepEqual([t.sent.length, t.state()], [sent, left], name);
  }
});

test("Esc stops the uploads and keeps the message, until it is out", async () => {
  const t = setup();
  t.draft.setText("look");
  await t.draft.add([file("a.png"), file("b.png")]);
  assert.equal(t.draft.stop(), false);
  void t.draft.submit(t.view);
  await settled();
  assert.equal(t.draft.stop(), true);
  assert.deepEqual(t.uploads.map((u) => u.signal.aborted), [true, true]);
  await settled();
  assert.deepEqual([t.sent, t.state()], [[], { text: "look", images: ["a.png", "b.png"], sending: false, notice: null }]);
  void t.draft.submit(t.view);
  await settled();
  t.uploads.slice(2).forEach((u, i) => u.done(`id${i}`));
  await settled();
  assert.equal(t.draft.stop(), false);
  assert.deepEqual(t.sent, [{ text: "look", images: ["id0", "id1"], pictures: [small("a.png"), small("b.png")] }]);
});

test("an image removed takes its name out of the text, unless the message is on its way", async () => {
  const t = setup();
  await t.draft.add([file("a.png"), file("b.png"), file("c.png")]);
  const [, b, c] = t.draft.state.images;
  t.draft.setText("[image 2] like [image 3]");
  t.draft.remove(b.key);
  const left = { text: "like [image 2]", images: ["a.png", "c.png"], notice: null };
  assert.deepEqual(t.state(), { ...left, sending: false });
  t.draft.remove(b.key);
  void t.draft.submit(t.view);
  t.draft.remove(c.key);
  assert.deepEqual(t.state(), { ...left, sending: "soon" });
});

test("Up and Down go through the sent prompts and back to the draft, in whichever view", async () => {
  const { draft, view, open, state } = setup();
  const sent = ["first", "second"];
  const press = (back) => [draft.recall(sent, back), state().text];
  assert.deepEqual(press(false), [false, ""]);
  draft.setText("a draft");
  assert.deepEqual([press(true), press(true), press(true)], [[true, "second"], [true, "first"], [false, "first"]]);
  open(run());
  draft.leave(view);
  assert.deepEqual([press(false), press(false), press(false)], [[true, "second"], [true, "a draft"], [false, "a draft"]]);
  // an edited prompt is the new draft
  press(true);
  draft.setText("second too");
  assert.deepEqual([press(false), press(true), press(false)], [[false, "second too"], [true, "second"], [true, "second too"]]);
  // on its way, the message is locked
  void draft.submit(view);
  assert.deepEqual(press(true), [false, "second too"]);
});
