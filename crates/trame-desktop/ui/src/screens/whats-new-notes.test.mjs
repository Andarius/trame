import test from "node:test";
import assert from "node:assert/strict";
import { splitNotes } from "./whats-new-notes.ts";

const shot = "https://raw.githubusercontent.com/Andarius/trame/abc/docs/x.gif";

for (const [name, body, want] of [
  ["text only", "Intro\n\n- a", [{ kind: "text", text: "Intro\n\n- a" }]],
  [
    "image between text",
    `## Features\n\n![Pins](${shot})\n\n- b`,
    [
      { kind: "text", text: "## Features\n" },
      { kind: "image", src: shot, alt: "Pins" },
      { kind: "text", text: "\n- b" },
    ],
  ],
  ["image with a title", `![a](${shot} "t")`, [{ kind: "image", src: shot, alt: "a" }]],
  ["inline or http image stays text", `see ![a](${shot})\n![b](http://x/y.png)`, [
    { kind: "text", text: `see ![a](${shot})\n![b](http://x/y.png)` },
  ]],
]) {
  test(`splitNotes: ${name}`, () => assert.deepEqual(splitNotes(body), want));
}
