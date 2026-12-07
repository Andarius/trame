import { expect, test } from "bun:test";
import { claudeFork } from "./shell-quote.ts";

test.each([
  ["default account, no prompt", undefined, undefined, "claude --resume 0f3a --fork-session"],
  ["other account, quoted prompt", "/home/u/.claude-work", "Check the user's export", "CLAUDE_CONFIG_DIR=/home/u/.claude-work claude --resume 0f3a --fork-session 'Check the user'\\''s export'"],
])("claudeFork: %s", (_, account, prompt, want) => {
  expect(claudeFork("0f3a", account, prompt)).toBe(want);
});
