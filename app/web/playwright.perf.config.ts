import { defineConfig } from "@playwright/test";
import { resolve } from "node:path";
import base from "./playwright.config";

// the UI recorder's JSONL, same format as `just perf-live` writes from real use
process.env.TRAME_PERF_DIR ??= resolve("test-results/perf-log");

// Perf suite: same isolated backend as e2e, but a release build over a large seeded workspace.
export default defineConfig({
  ...base,
  testDir: "./e2e-perf",
  testMatch: /.*\.perf\.ts/,
  projects: [
    { name: "chromium", use: { browserName: "chromium" } },
    // the desktop app's engine (WebKitGTK, WKWebView): the tour, timed by the recorder alone
    { name: "webkit", testMatch: /tour\.perf\.ts/, use: { browserName: "webkit" } },
  ],
  outputDir: "test-results/perf",
  globalSetup: "./e2e-perf/seed.ts",
  globalTeardown: "./e2e-perf/report.ts",
  timeout: 120_000,
  retries: 0,
  use: {
    ...base.use,
    // every page runs the in-app perf recorder (Settings › Diagnostics)
    storageState: { cookies: [], origins: [{ origin: base.use!.baseURL!, localStorage: [{ name: "trame:perf", value: "1" }] }] },
  },
  webServer: {
    ...base.webServer,
    command: process.env.TRAME_E2E_BIN ?? resolve("../../target/release/trame-local"),
    env: { ...(base.webServer as { env: Record<string, string> }).env, TRAME_PERF_DIR: process.env.TRAME_PERF_DIR },
  } as typeof base.webServer,
});
