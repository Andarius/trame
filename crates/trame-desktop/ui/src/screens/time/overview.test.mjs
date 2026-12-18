import test from "node:test";
import assert from "node:assert/strict";
import { dialHour, splitTreemap, wrapText } from "./overview-lib.ts";

const area = (r) => r.width * r.height;

test("split treemap tiles the box in proportion and skips empty values", () => {
  const box = { x: 0, y: 0, width: 400, height: 200 };
  const rects = splitTreemap([5, 3, 0, 1, 1], box);
  assert.equal(rects[2], null);
  const tiles = rects.filter(Boolean);
  assert.equal(Math.round(tiles.reduce((n, r) => n + area(r), 0)), 400 * 200);
  assert.ok(Math.abs(area(rects[0]) / (400 * 200) - 0.5) < 1e-9);
  // the first cut is vertical (wide box) at half the total
  assert.deepEqual(rects[0], { x: 0, y: 0, width: 200, height: 200 });
});

for (const [name, x, y, want] of [
  ["midnight at the top", 100, 10, 0],
  ["06:00 on the right", 190, 100, 6],
  ["23:00 just left of the top", 100 - 90 * Math.sin(Math.PI / 12), 100 - 90 * Math.cos(Math.PI / 12), 23],
  ["the hole", 100, 100, null],
]) test(`dial hour: ${name}`, () => assert.equal(dialHour(100, 100, x, y, 40, 95), want));

test("wrap text keeps whole words and cuts the last line", () => {
  assert.deepEqual(wrapText("Review apps", 20, 2), ["Review apps"]);
  assert.deepEqual(wrapText("Hour-sheet orders reach Coupa with their sheet lines", 12, 2), ["Hour-sheet", "orders reac…"]);
});
