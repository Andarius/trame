import test from "node:test";
import assert from "node:assert/strict";
import { matchingCommands } from "./palette-match.ts";
test("palette preserves recent search until asked for commands", () => {
  assert.deepEqual(matchingCommands("  "), []);
  assert.ok(matchingCommands(">").length > 5);
});
test("palette matches all words regardless of order and case", () => {
  assert.deepEqual(
    matchingCommands("> gra   SESS").map(([route]) => route),
    ["graph"],
  );
  assert.deepEqual(matchingCommands("sessions nonexistent"), []);
});
