// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import { test } from "node:test";
import { moveSection, sectionOf, sectionOrder, sortSections, TAG_SECTIONS_CODEC } from "./tag-sections.ts";

const vocab = [{ key: "p1" }, { key: "release-2-4" }, { key: "release-2-5" }];

test("a card sits in one section: a kept one first, then the vocabulary's order", () => {
  const order = sectionOrder(["release-2-5", "p1"], vocab);
  assert.deepEqual(order, ["release-2-5", "p1", "release-2-4"]);
  for (const [id, tags, want] of [
    ["kept section wins over an earlier tag", ["release-2-4", "release-2-5"], "release-2-5"],
    ["vocabulary order without a kept one", ["release-2-4", "zz"], "release-2-4"],
    ["a tag the vocabulary does not know yet", ["zz", "aa"], "zz"],
    ["no tag", [], null],
  ]) assert.equal(sectionOf(tags, order), want, id);
});

test("moving a card between sections swaps one tag and keeps the others", () => {
  for (const [id, own, from, to, want] of [
    ["to another section", ["p1", "release-2-4"], "release-2-4", "release-2-5", ["p1", "release-2-5"]],
    ["from no tag", ["p1"], null, "release-2-4", ["p1", "release-2-4"]],
    ["to no tag", ["p1", "release-2-4"], "release-2-4", null, ["p1"]],
    ["a tag it already has is not doubled", ["release-2-5", "release-2-4"], "release-2-4", "release-2-5", ["release-2-5"]],
    ["a tag inherited from its story stays there", ["p1"], "story-tag", "release-2-4", ["p1", "release-2-4"]],
  ]) assert.deepEqual(moveSection(own, from, to), want, id);
});

test("sections follow the order, unknown tags after, no tag last", () => {
  const order = ["release-2-5", "p1"];
  assert.deepEqual(sortSections([null, "zz", "p1", "aa", "release-2-5"], (key) => key, order), ["release-2-5", "p1", "aa", "zz", null]);
});

test("a corrupt kept list reads as its strings only", () => {
  assert.deepEqual(TAG_SECTIONS_CODEC.parse('["a",3,null,"b"]'), ["a", "b"]);
  assert.deepEqual(TAG_SECTIONS_CODEC.parse('{"a":1}'), []);
});
