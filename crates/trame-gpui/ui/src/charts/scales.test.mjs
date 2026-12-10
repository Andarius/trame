import assert from "node:assert/strict";
import { test } from "node:test";
import { chartExtent, linearScale, niceTicks } from "./scales.ts";

test("stacked charts give positive and negative values independent baselines", () => {
  const rows = [[-3, 5, -4, 2], [8, null, -2, Infinity]];
  assert.deepEqual(chartExtent(rows), [-4, 8]);
  assert.deepEqual(chartExtent(rows, true), [-7, 8]);
});

// expected values are recharts 3.11's getNiceTickValues(extent, 5, true, "adaptive")
for (const [name, extent, ticks] of [
  ["steps by 3 past a max of 10", [0, 10], [0, 3, 6, 9, 12]],
  ["keeps zero inside a mixed domain", [-7, 8], [-8, -4, 0, 4, 8]],
  ["spreads an empty domain over unit steps", chartExtent([]), [0, 1, 2, 3, 4]],
  ["rounds a fractional step to a twentieth of its magnitude", [0, 0.0033], [0, 0.00085, 0.0017, 0.00255, 0.0034]],
  ["honours float noise in the data as decimal arithmetic does", [0, 0.010000000000000002], [0, 0.003, 0.006, 0.009, 0.012]],
  ["widens the step when a positive domain needs more ticks", [1e-7, 0.00004009999999999999], [0, 0.000015, 0.00003, 0.000045, 0.00006]],
]) {
  test(`nice ticks ${name}`, () => assert.deepEqual(niceTicks(extent), ticks));
}

test("the scale's domain reaches its outer ticks, in a reversed pixel range too", () => {
  const scale = linearScale([-7, 8], 100, 0);
  assert.deepEqual([-8, 0, 8].map(scale.position), [100, 50, 0]);
});

test("scale retains finite ticks for extreme valid number cells", () => {
  const max = Number.MAX_VALUE;
  const range = chartExtent([[max, max, -max, -max]], true);
  assert.deepEqual(range, [-max, max]);
  const scale = linearScale(range, 0, 100);
  assert.ok(scale.ticks.every(Number.isFinite));
  assert.deepEqual([-max, 0, max].map(scale.position), [0, 50, 100]);
  const tiny = linearScale([0, Number.MIN_VALUE], 0, 100);
  assert.ok(tiny.ticks.length > 1 && tiny.ticks.every(Number.isFinite));
  assert.ok(tiny.position(Number.MIN_VALUE) > 0);
});
