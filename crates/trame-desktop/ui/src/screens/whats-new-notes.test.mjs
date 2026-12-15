import test from "node:test";
import assert from "node:assert/strict";
import { newer, parseNotes } from "./whats-new-notes.ts";

const shot = "https://raw.githubusercontent.com/Andarius/trame/abc/docs/x.gif";

const NOTE = `Intro paragraph.

## Features

- **Share by link.** \`tramecli share\` prints a link. Anyone sees it (#641).

## Desktop app (built from source)

The desktop app is not a download yet.

- **Pin in section.** Right-click › **Pin in section** keeps it first (#637, #638).

![Pin in section](${shot})

- **Faster rebuilds.** Only what changed
  is rebuilt (#639).

## Other

- Dependency updates (#603).

## Upgrading

- No protocol change.`;

test("parseNotes: highlights, changes and dropped sections", () => {
  assert.deepEqual(parseNotes(NOTE), {
    highlights: [{ title: "Pin in section", text: "Right-click › Pin in section keeps it first.", src: shot, alt: "Pin in section" }],
    changes: [
      "## Features",
      "",
      "- **Share by link.** `tramecli share` prints a link. Anyone sees it (#641).",
      "",
      "## Desktop app",
      "",
      "- **Pin in section.** Right-click › **Pin in section** keeps it first (#637, #638).",
      "- **Faster rebuilds.** Only what changed",
      "  is rebuilt (#639).",
    ].join("\n"),
    count: 3,
  });
});

for (const [name, body, want] of [
  ["image with no bullet takes its alt", `## A\n\n![Alt](${shot} "t")`, [{ title: "Alt", text: "", src: shot, alt: "Alt" }]],
  ["inline or http image is no highlight", `- **a.** see ![a](${shot})\n![b](http://x/y.png)`, []],
]) {
  test(`parseNotes: ${name}`, () => assert.deepEqual(parseNotes(body).highlights, want));
}

for (const [a, b, want] of [
  ["0.43.0", "0.41.2", true],
  ["0.43.0", "0.43.0", false],
  ["0.9.0", "0.10.0", false],
]) {
  test(`newer(${a}, ${b})`, () => assert.equal(newer(a, b), want));
}
