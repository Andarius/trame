import test from "node:test";
import assert from "node:assert/strict";
import { kindOf, timeModel } from "./model.ts";

const H = 3600;
const at = (day, hour, min = 0) => new Date(`2026-05-${day}T${String(hour).padStart(2, "0")}:${String(min).padStart(2, "0")}:00`).getTime() / 1000;
const cards = new Map([
  ["f", { title: "Feature card", story: "S1", storyTitle: "Feature", kind: "focus" }],
  ["f2", { title: "Feature card 2", story: "S1", storyTitle: "Feature", kind: "focus" }],
  ["d", { title: "Ask", story: "S2", storyTitle: "Asks", kind: "demand" }],
  ["u", { title: "Chore", story: "S3", storyTitle: "Chores", kind: "untagged" }],
]);
const model = (sittings, opts = {}) => timeModel({ sittings, cards, tokens: new Map([["f", 1000]]), from: "2026-05-04", through: "2026-05-10", ...opts });
const h = (ms) => ms / 3_600_000;

test("union, summed and per-kind time", () => {
  // Mon 10-12 feature, 11-13 demand overlapping one hour
  const m = model([{ s: "f", a: at("04", 10), b: at("04", 12) }, { s: "d", a: at("04", 11), b: at("04", 13) }]);
  assert.equal(h(m.all.total), 3);
  assert.equal(h(m.summed), 4);
  assert.equal(h(m.all.focus), 2);
  assert.equal(h(m.all.demand), 2);
  assert.equal(m.main.id, "S1");
  assert.equal(h(m.all.gen), 2);
  assert.equal(h(m.all.both), 1);
  assert.equal(h(m.all.genSolo), 1);
  assert.equal(h(m.overlap), 1);
  assert.equal(m.stories.find((s) => s.id === "S2").interrupt.overlap, 1);
  assert.equal(h(m.days[0].sky.interrupt), 2);
  assert.equal(m.days[0].switches, 1);
  assert.equal(m.main.tok, 1000);
});

test("cards of one story count once in the story's union", () => {
  const m = model([{ s: "f", a: at("04", 10), b: at("04", 12) }, { s: "f2", a: at("04", 11), b: at("04", 12) }]);
  assert.equal(h(m.main.total), 2);
  assert.equal(h(m.main.summed), 3);
  assert.equal(h(m.all.solo), 2);
  assert.deepEqual(m.runs.map((r) => h(r.b - r.a)), [2]);
});

test("stretches tolerate a 15 min idle gap, runs do not", () => {
  const m = model([{ s: "f", a: at("04", 10), b: at("04", 11) }, { s: "f", a: at("04", 11, 10), b: at("04", 12) }]);
  assert.equal(m.runs.length, 2);
  assert.equal(m.stretches.length, 1);
  assert.equal(h(m.stretches[0].active), 110 / 60);
});

test("a block over midnight is cut in two days, with off-hours on the weekend", () => {
  const m = model([{ s: "u", a: at("09", 23), b: at("10", 1) }]);
  assert.deepEqual(m.days.filter((d) => d.t.total).map((d) => [d.d, h(d.t.total)]), [["2026-05-09", 1], ["2026-05-10", 1]]);
  assert.equal(h(m.off.weekend), 2);
  assert.equal(m.segments.length, 2);
});

test("blocks outside the period or on unknown cards are left out", () => {
  const m = model([{ s: "f", a: at("01", 10), b: at("01", 11) }, { s: "zz", a: at("04", 10), b: at("04", 11) }]);
  assert.equal(m.all.total, 0);
  assert.equal(m.main, null);
});

for (const [id, tags, expected] of [
  ["focus wins", ["demand", "focus"], "focus"],
  ["src tag is a demand", ["src-slack"], "demand"],
  ["nothing", ["infra"], "untagged"],
]) test(`kindOf: ${id}`, () => assert.equal(kindOf(tags).kind, expected));
