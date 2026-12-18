// Adapted from Trame app/web/src/term/*_test.ts at v0.38.0 (licenses/trame-MIT.txt).
import test from "node:test";
import assert from "node:assert/strict";
import { keptOnClose, ownWorkers } from "./attention.ts";
import { projectFor, shellProject } from "./project-for.ts";
import { boardRepos, searchRepos } from "./repo-search.ts";
import { forkCommand, handoffCommand, withPrompt } from "./shell-quote.ts";
import { trameScheme } from "./trame-links.ts";

const session = (term, busy) => ({ term, agent: "claude", id: `c-${term}`, name: null, named: false, busy, waiting: null, started_at: null, updated_at: null, done: false });

test("closing a tab keeps the shells an agent runs in", () => {
  for (const [ids, sessions, want] of [
    [["t1", "t2"], [session("t1", false)], ["t1"]],
    [["t2"], [session("t1", true)], []],
  ]) assert.deepEqual([...keptOnClose(ids, sessions)], want);
});

test("boardRepos keeps each folder once: listed repos, then cards by recency, then scanned", () => {
  const card = (repo_path, client_id, last_touched) => ({ repo_path, client_id, last_touched });
  const board = {
    projects: [{ id: "p0", repos: [{ path: "/src/main/" }, { path: null }] }],
    sessions: [card("/src/a/", "p1", "2026-11-01"), card("/src/b", "p2", "2026-11-03"), card("/src/a", "p3", "2026-11-02"), card(null, "p4", "2026-11-04"), card("/src/main", "p5", "2026-11-05")],
  };
  assert.deepEqual([...boardRepos(board, ["/src/b", "/src/old/"])], [["/src/main", "p0"], ["/src/b", "p2"], ["/src/a", "p3"], ["/src/old", null]]);
});

test("searchRepos puts the exact name first, then main checkouts, then worktrees", () => {
  for (const [query, want] of [["web", ["/w/web", "/w/web-api", "/w/web-wt"]], ["web-", ["/w/web-api", "/w/web-wt"]]]) {
    assert.deepEqual(searchRepos(["/w/web-wt", "/w/web-api", "/w/web", "/w/other"], query, new Set(["/w/web-wt"])), want);
  }
});

test("a folder's project: a listed repo first, else the card working in it", () => {
  const card = (repo_path, client_id, last_touched) => ({ repo_path, client_id, last_touched });
  const board = {
    projects: [{ id: "trame" }, { id: "side" }, { id: "docs", repos: [{ path: "/Users/j/docs/" }, { path: null }] }],
    sessions: [card("/Users/j/trame", "side", "2026-10-01"), card("/Users/j/trame", "trame", "2026-10-10")],
  };
  for (const [cwd, want] of [["/Users/j/trame/app", "trame"], ["/Users/j/docs/site", "docs"], ["/Users/j/docs-other", null], [null, null]]) {
    assert.equal(projectFor(board, cwd)?.id ?? null, want, String(cwd));
  }
});

test("a shell's project: its card's, else the one it was opened for, else its folder's", () => {
  const board = {
    projects: [{ id: "trame" }, { id: "docs", repos: [{ path: "/Users/j/docs" }] }],
    sessions: [{ id: "c1", client_id: "trame", repo_path: null, last_touched: "2026-10-01" }, { id: "c2", client_id: "gone", repo_path: null, last_touched: "2026-10-01" }],
  };
  for (const [shell, want] of [
    [{ card: "c1", project: "docs", cwd: "/Users/j/docs" }, "trame"],
    [{ card: null, project: "docs", cwd: null }, "docs"],
    // an agent started outside Trame: no card, no project, only its folder
    [{ card: null, project: null, cwd: "/Users/j/docs/site" }, "docs"],
    [{ card: "c2", project: "gone", cwd: "/Users/j/docs" }, "docs"],
    [{ card: null, project: null, cwd: "/tmp" }, null],
  ]) assert.equal(shellProject(board, shell), want, JSON.stringify(shell));
});

test("trame://agent links name a run by its 32-hex id", () => {
  const run = "9bf1c19c1c78492594b50187b6724d54";
  for (const [uri, want] of [[`trame://agent/${run}`, { kind: "agent", run }], [`trame://agent/${run}?x=1`, null], ["trame://agent/9bf1c19c-1c78", null]]) {
    assert.deepEqual(trameScheme(uri), want);
  }
});

test("trame://window links name one of the app's own windows", () => {
  for (const [uri, want] of [
    ["trame://window/agents", { kind: "window", name: "agents" }],
    ["trame://window/bots/", { kind: "window", name: "bots" }],
    ["trame://window/settings", null],
    ["trame://window/agents?x=1", null],
  ]) assert.deepEqual(trameScheme(uri), want, uri);
});

test("Claude resumes the conversation as a fork, on its account, with a quoted prompt", () => {
  for (const [account, prompt, want] of [
    [undefined, undefined, "claude --resume 0f3a --fork-session"],
    ["/home/u/.claude-work", "Check the user's export", "CLAUDE_CONFIG_DIR=/home/u/.claude-work claude --resume 0f3a --fork-session 'Check the user'\\''s export'"],
  ]) assert.equal(forkCommand({ agent: "claude", id: "0f3a", account, term: "t1" }, prompt), want);
});

test("Codex forks only saved conversations and passes a follow-up as one positional prompt", () => {
  const id = "019ec628-759e-7000-a630-818b24e182d0";
  const x = { agent: "codex", id, term: "t1" };
  assert.equal(forkCommand(x), `codex fork ${id}`);
  assert.equal(forkCommand(x, "--help; echo $USER"), `codex fork ${id} -- '--help; echo $USER'`);
  assert.equal(forkCommand({ ...x, id: "codex-91" }), undefined);
  assert.equal(forkCommand({ ...x, term: id }), undefined);
  assert.equal(forkCommand({ ...x, agent: "agy" }), undefined);
  assert.equal(forkCommand({ ...x, agent: "pi" }), undefined);
});

test("withPrompt starts an agent CLI on a quoted first prompt, as that CLI takes it", () => {
  for (const [command, want] of [
    ["codex", "codex 'Resume the work'"],
    ["CLAUDE_CONFIG_DIR=/home/u/.claude-work claude", "CLAUDE_CONFIG_DIR=/home/u/.claude-work claude 'Resume the work'"],
    ["agy", "agy -i 'Resume the work'"],
  ]) assert.equal(withPrompt(command, "Resume the work"), want);
});

test("a handoff target starts on the document: Vibe trusts the folder and the document's folder", () => {
  for (const [command, file, want] of [
    ["codex", "/tmp/trame-handoffs/trame-handoff-0f3a.md", "codex 'Resume the work'"],
    ["agy", "/tmp/trame-handoffs/trame-handoff-0f3a.md", "agy -i 'Resume the work'"],
    ["vibe", "/tmp/trame-handoffs/trame-handoff-0f3a.md", "vibe --trust --add-dir /tmp/trame-handoffs 'Resume the work'"],
    ["vibe", "/tmp/my docs/trame-handoff-0f3a.md", "vibe --trust --add-dir '/tmp/my docs' 'Resume the work'"],
    ["vibe", undefined, "vibe --trust 'Resume the work'"],
  ]) assert.equal(handoffCommand(command, "Resume the work", file), want);
});

test("an /advices run's advisors are not listed again as workers", () => {
  const worker = (pid, flags) => ({ pid, agent: "codex", model: null, cwd: null, effort: null, sandbox: null, flags, prompt: null });
  const x = { ...session("t1", true), workers: [worker(1, ["-o /runs/r1/answers/codex.md"]), worker(2, ["-s read-only"]), worker(3, ["--output-last-message /runs/r10/answers/codex.md"])] };
  for (const [advices, want] of [[[], [1, 2, 3]], [[{ dir: "/runs/r1" }], [2, 3]], [[{ dir: "/runs/r1/" }, { dir: "/runs/r10" }], [2]]]) {
    assert.deepEqual(ownWorkers(x, advices).map((w) => w.pid), want);
  }
});
