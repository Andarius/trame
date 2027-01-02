import test from "node:test";
import assert from "node:assert/strict";
import { parseHosts, toolsChip, toolState } from "./bot-tools.ts";

for (const [id, fields, hosts, ok] of [
  ["valid, empty field ignored", ["api.github.com", ""], ["api.github.com"], true],
  ["upper case normalised", [" API.Linear.App "], ["api.linear.app"], true],
  ["wildcard", ["*.example.com"], ["*.example.com"], false],
  ["port", ["example.com:443"], ["example.com:443"], false],
  ["scheme", ["https://example.com"], ["https://example.com"], false],
  ["no dot", ["localhost"], ["localhost"], false],
  ["duplicate", ["a.com", "A.com"], ["a.com", "a.com"], false],
]) {
  test(`parseHosts: ${id}`, () => {
    const parsed = parseHosts(fields, false);
    assert.deepEqual([parsed.hosts, parsed.error === null], [hosts, ok]);
  });
}

const set = { name: "gh", hosts: ["github.com"], token: true };

for (const [id, tool, sandboxed, state, label, waiting] of [
  ["ready", set, true, "set", "Tools · 1", false],
  ["no token", { ...set, token: false }, true, "token", "Tools · 1", true],
  ["no host", { ...set, hosts: [] }, true, "hosts", "Tools · 1", true],
  ["missing program", { ...set, problem: "Missing gh program" }, true, "setup", "Tools · 1", true],
  ["not sandboxed", { ...set, token: false }, false, "unused", "Tools · not in use", false],
]) {
  test(`tool state and chip: ${id}`, () => {
    assert.equal(toolState(tool, sandboxed), state);
    assert.deepEqual(toolsChip([tool], sandboxed), { label, waiting });
  });
}
