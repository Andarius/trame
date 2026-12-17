import { expect, test } from "vitest";
import { forkCommand } from "./shell-quote.ts";

test.each([
  ["default account, no prompt", undefined, undefined, "claude --resume 0f3a --fork-session"],
  ["other account, quoted prompt", "/home/u/.claude-work", "Check the user's export", "CLAUDE_CONFIG_DIR=/home/u/.claude-work claude --resume 0f3a --fork-session 'Check the user'\\''s export'"],
])("Claude fork: %s", (_, account, prompt, want) => {
  expect(forkCommand({ agent: "claude", id: "0f3a", account, term: "t1" }, prompt)).toBe(want);
});

const id = "019ec628-759e-7000-a630-818b24e182d0";
test.each([
  ["codex", id, undefined, `codex fork ${id}`],
  ["codex", id, "--help; echo $USER", `codex fork ${id} -- '--help; echo $USER'`],
  ["codex", "codex-123", undefined, undefined],
  ["codex", "--last", undefined, undefined],
  ["agy", id, undefined, undefined],
  ["pi", id, undefined, undefined],
] as const)("forking %s session %s with %s", (agent, session, prompt, want) => {
  expect(forkCommand({ agent, id: session, term: "t1" }, prompt)).toBe(want);
});
