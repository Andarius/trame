// Adapted from Trame app/web/src/term/*_test.ts at v0.38.0 (licenses/trame-MIT.txt).
import test from "node:test";
import assert from "node:assert/strict";
import { keptOnClose, nextUnseen, ownWorkers } from "./attention.ts";
import { activity, agentResults, inInbox, runSession } from "./agent-inbox.ts";
import { projectFor, shellProject } from "./project-for.ts";
import { termFontSize, zoomBy } from "./font-size.ts";
import { boardRepos, searchRepos } from "./repo-search.ts";
import { forkCommand, handoffCommand, withPrompt } from "./shell-quote.ts";
import { trameScheme } from "./trame-links.ts";
import { firstProject, projectBadge } from "./window-badge.ts";
import { groupPrStacks, partitionPrs, prRepo } from "./pr-stacks.ts";

const session = (term, busy) => ({ term, agent: "claude", id: `c-${term}`, name: null, named: false, busy, waiting: null, started_at: null, updated_at: null, done: false });

test("the inbox prioritizes requests by wait time, then failures and new replies", () => {
  const ready = session("reply", false);
  const unseen = nextUnseen([session("reply", true)], [ready], new Set());
  const run = { id: "1", cwd: "/work/trame", provider: "codex" };
  const entries = [
    activity(ready, undefined, unseen.has("reply")),
    activity(runSession({ ...run, status: "failed" }), undefined, false),
    activity(runSession({ ...run, status: "busy", waiting: { kind: "plan", since: 15 } }), undefined, false),
    activity(runSession({ ...run, status: "busy" }), undefined, false),
    activity({ ...session("new", true), waiting: "Allow edit?", updated_at: 20 }, undefined, false),
    activity(ready, { state: "waiting", a: { question: "Which folder?", since: 10 } }, true),
    activity({ ...session("remote", false), waiting: "Continue?" }, undefined, false),
    activity(ready, { state: "working", a: { step: "Testing" } }, true),
    activity({ ...ready, asleep: true }, undefined, true),
    activity(ready, undefined, false),
  ];
  assert.deepEqual(agentResults(entries.filter(inInbox), "").map((a) => a.detail ?? a.state),
    ["Which folder?", "Plan to review", "Allow edit?", "Continue?", "failed", "finished"]);
  assert.equal(nextUnseen([ready], [session("reply", true)], unseen).size, 0);
});

test("search combines words across the agent, location, model, story and pending question", () => {
  const agent = { title: "Invoice rounding", harness: "agy", location: "Acme / billing", model: "neon",
    state: "waiting", detail: "Allow editing totals?", keywords: ["Tax reports"] };
  for (const [q, count] of [["NEON  totals", 1], ["acme tax invoice", 1], ["gemini billing", 1], ["billing claude", 0]]) {
    assert.equal(agentResults([agent], q).length, count, q);
  }
});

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

test("a window's icon shows the first project of its shells, by name", () => {
  const project = (id, name, icon = null) => ({ id, name, icon, color: "#7a9ee7", repos: [] });
  const logo = "data:image/png;base64,AA";
  const board = { projects: [project("p1", "Shop", logo), project("p2", "atlas", "🗺️")], sessions: [{ id: "c1", client_id: "p2" }], pages: [] };
  for (const [shells, want] of [
    [[{ project: "p1" }, { card: "c1", project: "p1" }], { id: "p2", name: "atlas", image: null, color: "#7a9ee7", single: false }],
    [[{ cwd: "/tmp" }, { project: "p1" }], { id: "p1", name: "Shop", image: logo, color: "#7a9ee7", single: false }],
    [[{ cwd: "/tmp" }], undefined],
    [[], undefined],
  ]) assert.deepEqual(projectBadge(firstProject(board, shells)), want);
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
});

test("pi forks only saved sessions, with a follow-up after --", () => {
  const id = "01a2296f-858c-7310-9664-9024ec2c2812";
  const x = { agent: "pi", id, term: "t1" };
  assert.equal(forkCommand(x), `pi --fork ${id}`);
  assert.equal(forkCommand(x, "--help; echo $USER"), `pi --fork ${id} -- '--help; echo $USER'`);
  assert.equal(forkCommand({ ...x, id: "pi-91" }), undefined);
  assert.equal(forkCommand({ ...x, agent: "vibe" }), undefined);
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

const mkPr = (number, head, base, { repo = "org/track-backend", state = "OPEN", draft = false } = {}) => ({
  number,
  title: `PR ${number}`,
  url: `https://github.com/${repo}/pull/${number}`,
  state,
  draft,
  head,
  base,
  additions: 10,
  deletions: 2,
  checks: [],
});

test("prRepo extracts host/repo key and short name for GitHub and GitLab", () => {
  for (const [url, want] of [
    ["https://github.com/Acme/Track-Backend/pull/4832", { key: "github.com/acme/track-backend", name: "Track-Backend" }],
    ["https://gitlab.example.com/grp/sub/api/-/merge_requests/19", { key: "gitlab.example.com/grp/sub/api", name: "api" }],
    ["https://example.com/not-a-pr", null],
  ]) assert.deepEqual(prRepo(url), want, url);
});

test("groupPrStacks builds base-to-tip ladders with fork steps, keeps repos separate, and breaks cycles", () => {
  const prs = [
    mkPr(4832, "feat/attach", "feat/hold"),
    mkPr(4835, "fix/client", "feat/attach"),
    mkPr(4834, "fix/billing", "fix/receipt"),
    mkPr(4833, "fix/receipt", "feat/attach"),
    mkPr(4717, "feat/hold", "feat/v2"),
    mkPr(42, "feat/other", "feat/hold", { repo: "org/trame" }), // same base branch name, different repo
  ];
  const entries = groupPrStacks(prs);
  assert.equal(entries.length, 2);
  assert.equal(entries[0].kind, "stack");
  assert.equal(entries[0].repo, "track-backend");
  assert.equal(entries[0].base, "feat/v2");
  assert.deepEqual(
    entries[0].rungs.map((r) => [r.step, r.pr.number, r.fork]),
    [["1", 4717, false], ["2", 4832, false], ["3a", 4833, false], ["4", 4834, false], ["3b", 4835, true]],
  );
  assert.equal(entries[1].kind, "single");
  assert.equal(entries[1].pr.number, 42);

  // cycle between two PRs terminates deterministically without looping
  const cyclic = groupPrStacks([mkPr(10, "a", "b"), mkPr(11, "b", "a")]);
  assert.equal(cyclic.length, 1);
  assert.deepEqual(cyclic[0].rungs.map((r) => r.pr.number), [10, 11]);
});

test("groupPrStacks notes a filtered-out parent PR and prefers open PRs on reused branch names", () => {
  const merged = mkPr(4717, "feat/hold", "main", { state: "MERGED" });
  const child1 = mkPr(4832, "feat/attach", "feat/hold");
  const child2 = mkPr(4833, "fix/receipt", "feat/attach");
  const filtered = groupPrStacks([child1, child2], [merged, child1, child2]);
  assert.equal(filtered[0].kind, "stack");
  assert.deepEqual(filtered[0].basePr, { number: 4717, state: "merged" });

  // reused head branch: child links to the open PR, not an older merged PR
  const oldMerged = mkPr(100, "feat/shared", "main", { state: "MERGED" });
  const liveBase = mkPr(200, "feat/shared", "main", { state: "OPEN" });
  const tip = mkPr(201, "feat/tip", "feat/shared");
  const reused = groupPrStacks([oldMerged, liveBase, tip]);
  const stack = reused.find((e) => e.kind === "stack");
  assert.deepEqual(stack.rungs.map((r) => r.pr.number), [200, 201]);
});

test("partitionPrs keeps a branch PR's stack intact at the top and flags multi-repo lists", () => {
  const root = mkPr(4717, "feat/hold", "main");
  const mid = mkPr(4832, "feat/attach", "feat/hold");
  const standalone = mkPr(4824, "docs/dec", "main", { state: "MERGED" });
  const other = mkPr(42, "perf/charts", "main", { repo: "org/trame", state: "MERGED" });

  // standalone branch PR stays on top; session holds the stack + other repo
  const a = partitionPrs(standalone, [mid, root, other], () => true);
  assert.deepEqual(a.top.map((e) => e.kind), ["single"]);
  assert.deepEqual(a.session.map((e) => e.kind), ["stack", "single"]);
  assert.equal(a.multiRepo, true);

  // branch PR inside the stack pulls the whole stack to top without splitting it
  const b = partitionPrs(mid, [root, standalone, other], () => true);
  assert.equal(b.top.length, 1);
  assert.equal(b.top[0].kind, "stack");
  assert.deepEqual(b.top[0].rungs.map((r) => r.pr.number), [4717, 4832]);
  assert.deepEqual(b.session.map((e) => e.pr.number), [4824, 42]);
});

test("a window's zoom adds to the Settings size, and the keys answer at once past a limit", () => {
  for (const [size, zoom, by, want] of [
    [16, 0, 1, 17], [16, 3, -1, 18], [16, 3, 0, 16], [16, 16, 1, 32], [16, 16, -1, 31],
    // Settings made every window bigger since: the first press down is one down from the 32 shown
    [30, 8, -1, 31], [30, 8, 0, 30],
  ]) assert.equal(termFontSize(size + zoomBy(size, zoom, by)), want, `${size}+${zoom} by ${by}`);
});
