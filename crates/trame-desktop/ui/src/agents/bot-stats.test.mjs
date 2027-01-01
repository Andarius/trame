import test from "node:test";
import assert from "node:assert/strict";
import { fmtSeconds, heatLevel, manifestOf, memberIds, runExtras, runLabel, startOptions, tokenApp } from "./bot-stats.ts";

const base = { live: false, needsYou: false, outcome: null, endedAt: null };
const claude = { agent: "claude", mode: "plan" };
const bot = { provider: "claude", cwd: null, workspace: "/data/bots/b1" };

for (const [id, run, expected] of [
  ["running", { ...base, live: true }, "working"],
  ["waits on a decision", { ...base, live: true, needsYou: true }, "needs you"],
  ["first turn done, run still open", { ...base, live: true, endedAt: "x", outcome: "success" }, "finished"],
  ["errored", { ...base, endedAt: "x", outcome: "error" }, "failed"],
  ["interrupted", { ...base, endedAt: "x", outcome: "interrupted" }, "stopped"],
  ["closed before its turn ended", base, "stopped"],
  ["claimed without a confirmed start", { ...base, unconfirmed: true }, "unconfirmed"],
  ["skipped scheduled occurrence", { ...base, skipped: true }, "skipped"],
]) test(`runLabel: ${id}`, () => assert.equal(runLabel(run), expected));

for (const [id, s, expected] of [
  ["seconds", 42, "42 s"],
  ["minutes", 360, "6 min"],
  ["hours", 3900, "1 h 05"],
  ["unknown", null, null],
  ["negative (clock skew)", -3, null],
]) test(`fmtSeconds: ${id}`, () => assert.equal(fmtSeconds(s), expected));

for (const [id, day, max, expected] of [
  ["no runs", { runs: 0, failed: 0 }, 9, 0],
  ["quiet day", { runs: 3, failed: 0 }, 9, 1],
  ["middle", { runs: 6, failed: 0 }, 9, 2],
  ["busiest", { runs: 9, failed: 0 }, 9, 3],
  ["a failure wins", { runs: 9, failed: 1 }, 9, "x"],
]) test(`heatLevel: ${id}`, () => assert.equal(heatLevel({ day: "2026-11-26", ...day }, max), expected));

for (const [id, defaults, pick, expected] of [
  ["the bot's defaults send nothing", claude, { agent: "claude", mode: "plan", cwd: null }, {}],
  ["another mode", claude, { agent: "claude", mode: "auto", cwd: null }, { mode: "auto" }],
  ["a chosen folder", claude, { agent: "claude", mode: "plan", cwd: "/w" }, { cwd: "/w" }],
  ["codex never sends a mode", claude, { agent: "codex", mode: "auto", cwd: null }, { agent: "codex" }],
  ["claude from a codex bot starts in auto", { agent: "codex", mode: "plan" }, { agent: "claude", mode: "auto", cwd: null }, { agent: "claude" }],
  ["claude from a codex bot, another mode", { agent: "codex", mode: "auto" }, { agent: "claude", mode: "plan", cwd: null }, { agent: "claude", mode: "plan" }],
]) test(`startOptions: ${id}`, () => assert.deepEqual(startOptions(defaults, pick), expected));

for (const [id, run, expected] of [
  ["as the bot is set", { agent: "claude", cwd: "/data/bots/b1" }, { agent: null, folder: null }],
  ["kept before agent and folder were", { agent: null, cwd: null }, { agent: null, folder: null }],
  ["another agent and folder", { agent: "codex", cwd: "/src/web/" }, { agent: "codex", folder: "web" }],
]) test(`runExtras: ${id}`, () => assert.deepEqual(runExtras(bot, run), expected));

for (const [id, text, expected] of [
  ["comma separated", "U1, U2", ["U1", "U2"]],
  ["spaces and repeats", " U1  U1\nW3 ", ["U1", "W3"]],
  ["empty", " , ", []],
]) test(`memberIds: ${id}`, () => assert.deepEqual(memberIds(text), expected));

for (const [id, token, expected] of [
  ["an app-level token", " xapp-1-A0AB12CD3-1234567890-9f8e7d ", "A0AB12CD3"],
  ["a bot token", "xoxb-1234-5678-abcdef", null],
  ["half typed", "xapp-1", null],
  ["empty", "", null],
]) test(`tokenApp: ${id}`, () => assert.equal(tokenApp(token), expected));

for (const [id, url, expected] of [
  ["the create link", "https://api.slack.com/apps?new_app=1&manifest_yaml=a%3A%20%22b%22%0A%23c", 'a: "b"\n#c'],
  ["no manifest", "https://api.slack.com/apps", ""],
]) test(`manifestOf: ${id}`, () => assert.equal(manifestOf(url), expected));
