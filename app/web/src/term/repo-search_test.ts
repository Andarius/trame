import { expect, test } from "bun:test";
import type { BoardData } from "../api";
import { boardRepos, matches, searchRepos } from "./repo-search.ts";

test.each<[string, string, boolean]>([
  ["one word", "acme", true],
  ["every word, any order", "web acme", true],
  ["case-insensitive", "ACME-WEB", true],
  ["a word that is missing", "acme api", false],
])("matches /src/acme-web: %s", (_, query, want) => {
  expect(matches("/src/acme-web", query)).toBe(want);
});

test("boardRepos keeps each folder once: listed repos, then cards by recency with their latest project, then scanned", () => {
  const card = (repo_path: string | null, client_id: string, last_touched: string) => ({ repo_path, client_id, last_touched });
  const board = {
    projects: [{ id: "p0", repos: [{ path: "/src/main/" }, { path: null }] }],
    sessions: [card("/src/a/", "p1", "2026-11-01"), card("/src/b", "p2", "2026-11-03"), card("/src/a", "p3", "2026-11-02"), card(null, "p4", "2026-11-04"), card("/src/main", "p5", "2026-11-05")],
  } as unknown as BoardData;
  expect([...boardRepos(board, ["/src/b", "/src/old/"])]).toEqual([["/src/main", "p0"], ["/src/b", "p2"], ["/src/a", "p3"], ["/src/old", null]]);
});

test.each<[string, string, string[]]>([
  ["the exact folder name before longer matches and worktrees", "web", ["/w/web", "/w/web-api", "/w/web-wt"]],
  ["main checkouts before worktrees, recency kept", "web-", ["/w/web-api", "/w/web-wt"]],
])("searchRepos: %s", (_, query, want) => {
  expect(searchRepos(["/w/web-wt", "/w/web-api", "/w/web", "/w/other"], query, new Set(["/w/web-wt"]))).toEqual(want);
});
