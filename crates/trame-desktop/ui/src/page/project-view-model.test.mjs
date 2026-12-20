import test from "node:test";
import assert from "node:assert/strict";
import {
  buildProjectWorkItems,
  parseProjectViewJson,
  PRESET_SLOTS,
  projectTagBreakdown,
  resolveProjectView,
  sliceProjectStats,
  toggleWidget,
  uuidV7TimestampMs,
} from "./project-view-model.ts";

test("resolveProjectView merges defaults, strips invalid widgets, and clamps stalledDays", () => {
  const settings = {
    default: {
      shell: "mission",
      range: "30",
      stalledDays: 7,
      triageCollapsed: true,
      slots: { top: ["triage"] },
    },
    overrides: {
      "proj-a": { stalledDays: 999 },
      "proj-b": { range: "7", slots: { top: ["kpis", "not-a-widget"] } },
    },
  };

  const a = resolveProjectView(settings, "proj-a");
  assert.equal(a.shell, "mission");
  assert.equal(a.stalledDays, 90);
  assert.equal(a.hasOverride, true);
  assert.deepEqual(a.slots.top, ["triage"]);
  assert.deepEqual(a.slots.deck, PRESET_SLOTS.mission.deck);

  const b = resolveProjectView(settings, "proj-b");
  assert.equal(b.shell, "mission");
  assert.equal(b.range, "7");
  assert.deepEqual(b.slots.top, ["kpis"]);

  const c = resolveProjectView(settings, "proj-unknown");
  assert.equal(c.hasOverride, false);
  assert.deepEqual(c.slots.top, ["triage"]);
});

test("toggleWidget removes an enabled widget across slots and restores it into its natural slot", () => {
  const resolved = resolveProjectView(undefined, "p1");
  const off = toggleWidget(resolved, "kpis");
  assert.equal(off.slots.top.includes("kpis"), false);
  const back = toggleWidget(resolveProjectView({ default: off, overrides: {} }, "p1"), "kpis");
  assert.equal(back.slots.top.includes("kpis"), true);
});

test("parseProjectViewJson validates shell, range, stalledDays, and widget IDs", () => {
  const ok = parseProjectViewJson(JSON.stringify({
    shell: "mission",
    range: "90",
    stalledDays: 14,
    triageCollapsed: false,
    slots: { top: ["triage", "kpis", "triage"] },
  }));
  assert.equal(ok.ok, true);
  assert.deepEqual(ok.value.slots.top, ["triage", "kpis"]);

  for (const bad of [
    "{not json",
    "[]",
    JSON.stringify({ shell: "unknown" }),
    JSON.stringify({ shell: "mission", range: "12" }),
    JSON.stringify({ shell: "mission", stalledDays: 0 }),
    JSON.stringify({ shell: "mission", slots: { top: ["invalid"] } }),
  ]) {
    const res = parseProjectViewJson(bad);
    assert.equal(res.ok, false, `expected failure for ${bad}`);
  }
});

test("uuidV7TimestampMs decodes v7 timestamps and returns null for v4 IDs", () => {
  const ms = uuidV7TimestampMs("01a28f23-4a15-7de4-ae79-486535be4253");
  assert.equal(new Date(ms).toISOString(), "2026-12-19T16:29:44.341Z");
  assert.equal(uuidV7TimestampMs("550e8400-e29b-41d4-a716-446655440000"), null);
});

test("sliceProjectStats isolates a single project's rows, closed cycle time, and card costs", () => {
  const data = {
    today: "2026-12-19",
    from: "2026-01-01",
    rows: [
      { d: "2026-12-18", p: "proj-1", r: "obiapp", a: "claude", m: "claude-opus-5-5", prompts: 10, entries: 2, tokens: 1_000_000, done: 3, prs: 2, merged: 2, reopened: 1, out: 200_000, cached: 500_000, written: 0 },
      { d: "2026-12-18", p: "proj-2", r: "other", a: "claude", m: "claude-opus-5-5", prompts: 99, entries: 9, tokens: 9_000_000, done: 20, prs: 10, merged: 10, reopened: 0, out: 900_000, cached: 0, written: 0 },
    ],
    cards: [
      { s: "s-1", d: "2026-12-18", m: "claude-opus-5-5", tokens: 500_000, out: 100_000, cached: 0, written: 0, prompts: 5, sub: 0 },
      { s: "s-other", d: "2026-12-18", m: "claude-opus-5-5", tokens: 8_000_000, out: 1_000_000, cached: 0, written: 0, prompts: 50, sub: 0 },
    ],
    closed: [
      { s: "s-1", p: "proj-1", d: "2026-12-18", days: 2.5 },
      { s: "s-other", p: "proj-2", d: "2026-12-18", days: 30 },
    ],
    agent_time: [
      { d: "2026-12-18", p: "proj-1", a: "claude", ms: 3_600_000 },
      { d: "2026-12-18", p: "proj-2", a: "codex", ms: 9_000_000 },
    ],
    prs: { pending: false, fetched: true },
  };
  const slice = sliceProjectStats(data, "proj-1", new Set(["s-1"]), 30);
  assert.equal(slice.current.done, 3);
  assert.equal(slice.current.merged, 2);
  assert.equal(slice.current.prompts, 10);
  assert.equal(slice.current.cycle, 2.5);
  assert.equal(slice.current.agentMs, 3_600_000);
  assert.deepEqual(slice.current.byAgent, [["claude", 3_600_000]]);
  assert.equal(slice.topCards.length, 1);
  assert.equal(slice.topCards[0].id, "s-1");
});

test("projectTagBreakdown inherits story tags and isolates untagged cards", () => {
  const byId = new Map([
    ["story-1", { id: "story-1", parent_id: "proj-1", kind: "story", title: "Auth", icon: null, client_id: "proj-1", color: null, tags: ["backend"] }],
  ]);
  const sessions = [
    { id: "s1", page_id: "story-1", client_id: "proj-1", tags: ["p1"] },
    { id: "s2", page_id: "story-1", client_id: "proj-1", tags: [] },
    { id: "s3", page_id: null, client_id: "proj-1", tags: [] },
  ];
  const usage = new Map([
    ["s1", { cost: 10, tokens: 100, prompts: 2 }],
    ["s2", { cost: 5, tokens: 50, prompts: 1 }],
    ["s3", { cost: 3, tokens: 30, prompts: 1 }],
  ]);
  const res = projectTagBreakdown(sessions, byId, usage);
  assert.deepEqual(res.tags, [
    { key: "backend", count: 2, cost: 15 },
    { key: "p1", count: 1, cost: 10 },
  ]);
  assert.deepEqual(res.untagged, { count: 1, cost: 3 });
});

test("buildProjectWorkItems separates US from tickets and orders all items oldest-idle first", () => {
  const now = Date.parse("2026-12-19T12:00:00Z");
  const page = {
    id: "proj-1",
    children: [
      { id: "01a28f23-4a15-7de4-ae79-486535be4253", kind: "story", title: "OAuth v2", status: "open", tags: ["p1"], updated_at: "2026-12-17T12:00:00Z", todos: 5, todos_done: 3, mark_role: null },
      { id: "550e8400-e29b-41d4-a716-446655440000", kind: "story", title: "OBI-418 DST bug", status: "open", tags: [], updated_at: "2026-12-01T12:00:00Z", todos: 2, todos_done: 0, mark_role: "ticket" },
      { id: "doc-1", kind: "page", title: "Runbook", status: "open", tags: [], updated_at: "2026-12-01T12:00:00Z" },
    ],
  };
  const openSessions = [
    { id: "c-1", title: "obiapp — fix dst", status: "blocked", repo_id: null, repo_path: "/tmp/obiapp", branch: "fix/dst", next_step: "Need payload", tags: [], last_touched: "2026-12-09T12:00:00Z", summary: "", pr_url: null },
  ];
  const statuses = new Map([["blocked", { id: "1", key: "blocked", label: "Blocked", color: "#e06c75", terminal: false, sort_key: "a" }]]);
  const res = buildProjectWorkItems({
    page,
    openSessions,
    allSessions: openSessions,
    statuses,
    storyBySession: new Map(),
    now,
  });
  assert.equal(res.stories.length, 1);
  assert.equal(res.tickets.length, 1);
  assert.equal(res.cards.length, 1);
  assert.deepEqual(res.all.map((x) => x.kind), ["ticket", "card", "us"]);
  assert.equal(res.tickets[0].idleDays, 18);
  assert.equal(res.cards[0].repo, "obiapp");
});
