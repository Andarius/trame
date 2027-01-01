// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT
import assert from "node:assert/strict";
import { test } from "node:test";
import { openAgentLink } from "./agent-links.ts";
import { subscribeDesktopLinks } from "../term/trame-links.ts";
import { parseInline } from "../md/inline-tokens.ts";

for (const [name, text, url] of [
  ["a file", "[report](/tmp/report.md)", "file:///tmp/report.md"],
  ["a file at a line", "[data.ts:12](/src/data.ts:12)", "file:///src/data.ts"],
  ["a file at a line and column", "[data.ts](/src/data.ts:12:4)", "file:///src/data.ts"],
  ["a range of lines", "[data.ts](/src/data.ts#L12-L20)", "file:///src/data.ts"],
  ["a file URL at a line", "[data.ts](file:///src/data.ts:12)", "file:///src/data.ts"],
  ["a name to encode", "[été](/tmp/été#1.md)", "file:///tmp/%C3%A9t%C3%A9%231.md"],
  ["a name already encoded", "[a b](/tmp/a%20b.md)", "file:///tmp/a%20b.md"],
  ["a bare percent", "[100%](/tmp/100%.md)", "file:///tmp/100%25.md"],
  ["a web page with a port", "[local](http://localhost:8080)", "http://localhost:8080"],
  ["a Trame card", "trame://card/0b2f4a8e-1111-4222-8333-944455556666", "trame://card/0b2f4a8e-1111-4222-8333-944455556666"],
]) {
  test(`a link in an agent's message opens ${name}`, () => {
    const opened = [];
    const stop = subscribeDesktopLinks((link) => opened.push(link));
    const link = parseInline(text).find((token) => token.kind === "link");
    openAgentLink(link.href);
    stop();
    assert.deepEqual(opened, [url]);
  });
}
