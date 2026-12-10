import { createRequire } from "node:module";
import { resolve } from "node:path";
const [root, origin, id, rowTitle, out] = process.argv.slice(2);
const base = new URL(origin);
if (
  base.protocol !== "http:" ||
  base.hostname !== "127.0.0.1" ||
  !base.port ||
  ["8787", "5181"].includes(base.port)
) {
  throw new Error("Expected the private demo origin");
}
const { chromium } = createRequire(resolve(root, "package.json"))("playwright");
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: "light" });
  await page.route("**/*", (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
  );
  for (const [name, query, ready] of [
    ["db-table", "db=" + id, rowTitle],
    ["insights", "view=insights", "day streak"],
    ["settings", "view=settings", "Theme"],
  ]) {
    await page.goto(origin + "/?" + query, { waitUntil: "domcontentloaded" });
    if (name === "db-table") {
      await page.waitForFunction(
        (value) => [...document.querySelectorAll("input")].some((input) => input.value === value),
        ready,
      );
    } else {
      await page.getByText(ready, { exact: false }).first().waitFor({ state: "visible", timeout: 12000 });
    }
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: resolve(out, "ref-" + name + ".png"), animations: "disabled" });
  }
} finally {
  await browser.close();
}
