import { expect, type Page, test } from "@playwright/test";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

const BUDGETS: Record<string, number> = JSON.parse(readFileSync(resolve(import.meta.dirname, "budgets.json"), "utf8"));
const SCALE = Number(process.env.TRAME_PERF_SCALE ?? "1");
export const RESULTS = resolve(import.meta.dirname, "../test-results/perf-results.jsonl");

export type Sample = { metric: string; median: number; samples: number[]; budget: number };

const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

/** Records a metric's samples and soft-fails when the median exceeds its scaled budget. */
export function report(metric: string, samples: number[]) {
  // a family default ("tour.*") covers generated metric names
  const budget = BUDGETS[metric] ?? BUDGETS[`${metric.split(".")[0]}.*`];
  if (budget === undefined) throw new Error(`no budget for ${metric} in budgets.json`);
  const row: Sample = { metric, median: Math.round(median(samples)), samples: samples.map(Math.round), budget: budget * SCALE };
  mkdirSync(dirname(RESULTS), { recursive: true });
  appendFileSync(RESULTS, `${JSON.stringify(row)}\n`);
  test.info().annotations.push({ type: "perf", description: `${metric}: ${row.median}ms (budget ${row.budget}ms)` });
  expect.soft(row.median, `${metric} median ${row.median}ms, samples ${row.samples.join("/")}`)
    .toBeLessThanOrEqual(row.budget);
}

/** Wall time of `fn`, which must resolve once the user-visible result is on screen. */
export async function time(fn: () => Promise<unknown>): Promise<number> {
  const t0 = performance.now();
  await fn();
  return performance.now() - t0;
}

/** Runs `fn` `runs` times (each returning one sample) and reports the median. */
export async function measure(metric: string, runs: number, fn: (run: number) => Promise<number>) {
  const samples: number[] = [];
  for (let run = 0; run < runs; run++) samples.push(await fn(run));
  report(metric, samples);
}

/**
 * Input-to-next-paint per interaction (Event Timing API) while `act` runs `interactions` inputs;
 * interactions under Chromium's 16ms reporting floor count as 0.
 */
export async function inputLatency(page: Page, interactions: number, act: () => Promise<void>): Promise<number[]> {
  await page.evaluate(() => {
    const w = window as unknown as { __perfLat: Map<number, number>; __perfObs?: PerformanceObserver };
    w.__perfObs?.disconnect();
    w.__perfLat = new Map();
    w.__perfObs = new PerformanceObserver((list) => {
      for (const e of list.getEntries() as PerformanceEventTiming[]) {
        if (e.interactionId) w.__perfLat.set(e.interactionId, Math.max(w.__perfLat.get(e.interactionId) ?? 0, e.duration));
      }
    });
    w.__perfObs.observe({ type: "event", durationThreshold: 16 } as PerformanceObserverInit);
  });
  await act();
  // let the last paint land and the observer flush
  await page.waitForTimeout(300);
  const seen = await page.evaluate(() => {
    const w = window as unknown as { __perfLat: Map<number, number>; __perfObs?: PerformanceObserver };
    w.__perfObs?.disconnect();
    return [...w.__perfLat.values()];
  });
  return [...seen, ...Array(Math.max(0, interactions - seen.length)).fill(0)];
}

export const p95 = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(xs.length * 0.95))];

/** Main-thread blocking (sum of long-task time over 50ms) from `act` until `settleMs` after it resolves. */
export async function blockingTime(page: Page, act: () => Promise<void>, settleMs = 2000): Promise<number> {
  await page.evaluate(() => {
    const w = window as unknown as { __perfTbt: number; __perfLto?: PerformanceObserver };
    w.__perfLto?.disconnect();
    w.__perfTbt = 0;
    w.__perfLto = new PerformanceObserver((list) => {
      for (const e of list.getEntries()) w.__perfTbt += Math.max(0, e.duration - 50);
    });
    w.__perfLto.observe({ type: "longtask" });
  });
  await act();
  await page.waitForTimeout(settleMs);
  return page.evaluate(() => {
    const w = window as unknown as { __perfTbt: number; __perfLto?: PerformanceObserver };
    w.__perfLto?.disconnect();
    return w.__perfTbt;
  });
}
