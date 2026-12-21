import test from "node:test";
import assert from "node:assert/strict";
import { peerLines, relayLinks, unreadFor } from "./relay-model.ts";

const MIN = 60_000;
const msg = (id, from, to, at, read) => ({ id, from, to, at, read, body: id });
const graph = {
  agents: [],
  messages: [
    msg("q", "renderer", "hub", 100 * MIN, true),
    msg("r", "hub", "renderer", 101 * MIN, false),
    msg("ask", "tests", "auth", 102 * MIN, false),
    msg("old", "deploy", "docs", 0, true),
  ],
};

test("links pair both directions, waiting ones first", () => {
  const links = relayLinks(graph);
  assert.deepEqual(links.map((l) => [l.key, l.messages.length, l.waiting]), [
    ["auth|tests", 1, true],
    ["hub|renderer", 2, false],
    ["deploy|docs", 1, false],
  ]);
});

test("an agent's lines tell an unread answer from waiting on one, and drop old read links", () => {
  const links = relayLinks(graph);
  const now = 103 * MIN;
  const view = (name) => peerLines(links, name, now, 30 * MIN).map((l) => `${l.peer}:${l.dir}:${l.state}`);
  for (const [name, want] of [
    ["renderer", ["hub:in:unread"]],
    ["hub", ["renderer:out:sent"]],
    ["tests", ["auth:out:waiting"]],
    ["auth", ["tests:in:unread"]],
    ["docs", []],
  ]) assert.deepEqual(view(name), want, name);
});

test("mail waiting for an agent counts only its unread messages, oldest first", () => {
  const g = { agents: [], messages: [...graph.messages, msg("again", "tests", "auth", 90 * MIN, false), msg("own", "auth", "tests", 95 * MIN, false)] };
  assert.deepEqual(unreadFor(g, "auth"), { count: 2, senders: ["tests"], since: 90 * MIN });
  assert.deepEqual(unreadFor(g, "docs"), { count: 0, senders: [], since: null });
});
