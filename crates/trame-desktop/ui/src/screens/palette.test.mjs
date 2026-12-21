import test from "node:test";
import assert from "node:assert/strict";
import { matchingCommands, matchTerms, nextScope, splitHighlight } from "./palette-match.ts";

test("palette preserves recent search until asked for commands", () => {
  assert.deepEqual(matchingCommands("  "), []);
  assert.ok(matchingCommands(">").length > 5);
  assert.ok(matchingCommands("", true).length > 5);
});

test("palette matches all words regardless of order and case", () => {
  assert.deepEqual(
    matchingCommands("> gra   SESS").map(([route]) => route),
    ["graph"],
  );
  assert.deepEqual(matchingCommands("sessions nonexistent"), []);
});

test("matchTerms ranks title prefix ahead of substring matches", () => {
  const hits = matchTerms(
    [
      { id: "1", title: "Tramecli Bot Configuration And Import", sub: "~/Projects/trame", agent: "agy" },
      { id: "2", title: "Polarsen Web Documentation Section", sub: "~/Projects/Polarsen/polarsen", agent: "agy" },
    ],
    "po",
  );
  assert.deepEqual(hits.map((h) => h.id), ["2", "1"]);
});

test("splitHighlight marks case-insensitive matches and merges adjacent runs", () => {
  assert.deepEqual(splitHighlight("Polarsen export", "po"), [
    { text: "Po", hit: true },
    { text: "larsen ex", hit: false },
    { text: "po", hit: true },
    { text: "rt", hit: false },
  ]);
  assert.deepEqual(splitHighlight("plain", ""), [{ text: "plain", hit: false }]);
});

test("nextScope wraps forward and backward across scope pills", () => {
  assert.equal(nextScope("all", 1), "term");
  assert.equal(nextScope("all", -1), "command");
  assert.equal(nextScope("command", 1), "all");
});
