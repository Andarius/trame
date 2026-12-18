import test from "node:test";
import assert from "node:assert/strict";
import { bin, packLanes, pareto, squarify } from "./deep-calc.ts";

test("squarify fills the box without overlap", () => {
  const items = [6, 6, 4, 3, 2, 2, 1, 0].map((value, item) => ({ item, value }));
  const tiles = squarify(items, { x: 0, y: 0, w: 600, h: 400 });
  assert.equal(tiles.length, 7);
  const area = tiles.reduce((n, t) => n + t.w * t.h, 0);
  assert.ok(Math.abs(area - 600 * 400) < 1e-6);
  for (const t of tiles) {
    assert.ok(Math.abs(t.w * t.h - (items[t.item].value / 24) * 240_000) < 1e-6);
    assert.ok(t.x >= -1e-9 && t.y >= -1e-9 && t.x + t.w <= 600 + 1e-6 && t.y + t.h <= 400 + 1e-6);
  }
  for (const p of tiles) for (const q of tiles) {
    if (p === q) continue;
    const ox = Math.min(p.x + p.w, q.x + q.w) - Math.max(p.x, q.x), oy = Math.min(p.y + p.h, q.y + q.h) - Math.max(p.y, q.y);
    assert.ok(ox <= 1e-6 || oy <= 1e-6);
  }
});

test("lanes: first fit, capped", () => {
  const spans = [{ a: 0, b: 10 }, { a: 2, b: 5 }, { a: 5, b: 8 }, { a: 6, b: 9 }, { a: 7, b: 12 }];
  assert.deepEqual(packLanes(spans), { lane: [0, 1, 1, 2, 3], count: 4 });
  assert.deepEqual(packLanes(spans, 2).lane, [0, 1, 1, 1, 1]);
});

test("bins and pareto", () => {
  assert.deepEqual(bin([1, 5, 14, 60, 200], [0, 5, 15, 120]).map((b) => b.count), [1, 2, 1, 1]);
  const p = pareto([5, 3, 1, 1, 0]);
  assert.deepEqual([p.half, p.most, p.sorted.length], [1, 2, 4]);
});
