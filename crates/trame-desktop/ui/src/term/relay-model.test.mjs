import test from "node:test";
import assert from "node:assert/strict";
import { agentLabel, dismissMessage, otherAgents, peerLines, relayLinks, unreadFor } from "./relay-model.ts";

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

test("a message to an ended process is lost, not waited on; a Claude session's waits for its resume", () => {
  const peer = (name, online) => ({ name, client: null, cwd: null, online, term: null, session: null });
  const to = "codex:3360183:4798";
  for (const [recipient, online, want] of [
    [to, false, { lost: true, unread: false, waiting: false }],
    [to, true, { lost: false, unread: true, waiting: true }],
    ["claude:da9c0309-1111", false, { lost: false, unread: true, waiting: true }],
    ["codex-review", false, { lost: false, unread: true, waiting: true }],
  ]) {
    const [{ lost, unread, waiting }] = relayLinks({ agents: [peer(recipient, online)], messages: [msg("ack", "agy", recipient, 1, false)] });
    assert.deepEqual({ lost, unread, waiting }, want, `${recipient} ${online}`);
  }
  assert.equal(agentLabel(to), "codex");
  assert.equal(agentLabel("claude:da9c0309-1111"), "claude:da9c0309-1111");
});

test("a dismissed question raises no alert, until a newer one", () => {
  const ids = dismissMessage(dismissMessage([], "ask"), "ask");
  assert.deepEqual(ids, ["ask"]);
  const link = (g) => relayLinks(g, ids).find((l) => l.key === "auth|tests");
  assert.deepEqual([link(graph).dismissed, link(graph).unread, link(graph).waiting], [true, false, false]);
  assert.equal(peerLines([link(graph)], "tests", 103 * MIN, 30 * MIN)[0].state, "dismissed");
  assert.equal(unreadFor(graph, "auth", ids).count, 0);
  const again = { ...graph, messages: [...graph.messages, msg("ask2", "tests", "auth", 103 * MIN, false)] };
  assert.deepEqual([link(again).dismissed, link(again).waiting], [false, true]);
  assert.equal(unreadFor(again, "auth", ids).count, 1);
});

test("a question goes to another running agent, only while its sender runs", () => {
  const peer = (name, online, term = null) => ({ name, client: null, cwd: null, online, term, session: null });
  const ask = graph.messages.find((m) => m.id === "ask");
  const names = (agents) => otherAgents({ agents, messages: [] }, ask).map((a) => a.name);
  const rest = [peer("auth", true), peer("docs", false, "t1"), peer("web", true), peer("old", false)];
  assert.deepEqual(names([peer("tests", true), ...rest]), ["docs", "web"]);
  assert.deepEqual(names([peer("tests", false), ...rest]), []);
});
