import test from "node:test";
import assert from "node:assert/strict";
import { folderLabel, remoteFolders, worktreeOf } from "./remote-start.ts";

const web = { path: "/home/me/code/web", remote: "github.com/acme/web" };
const fix = { path: "/home/me/code/web-fix", remote: "github.com/acme/web", main: web.path };
const api = { path: "/home/me/code/api", remote: "github.com/acme/api" };
const notes = { path: "/home/me/notes", remote: null };
const all = [api, notes, web, fix];

test("a project shows its own repos there, a search every folder", () => {
  for (const [remotes, query, want] of [
    [[web.remote], "", [web, fix]],
    // a project with no checkout there, or none chosen: everything
    [["github.com/acme/other"], "", all],
    [[], "", all],
    [[web.remote], "me api", [api]],
    [[], "nowhere", []],
  ]) assert.deepEqual(remoteFolders(all, remotes, query), want, `${remotes} ${query}`);
});

test("a folder is named after its repo, a worktree after itself", () => {
  const names = new Map([[web.remote, "Web"]]);
  assert.deepEqual([web, fix, api].map((f) => folderLabel(f, names)), ["Web", "web-fix", "code/api"]);
  assert.deepEqual([web, fix].map(worktreeOf), [null, "web"]);
});
