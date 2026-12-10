import { createRequire } from "node:module";
import { resolve } from "node:path";

// Usage: node capture-graph-reference.mjs WEB_ROOT ORIGIN OUT_DIR (STYLE=PAGE_ID=TITLE | view=NAME)...
const [webRoot, origin, out, ...pages] = process.argv.slice(2);
const url = new URL(origin);
if (url.origin !== origin || url.protocol !== "http:" || url.hostname !== "127.0.0.1" ||
    !url.port || ["8787", "5181"].includes(url.port)) throw new Error("Expected an isolated backend");
const { chromium } = createRequire(resolve(webRoot, "package.json"))("playwright");
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: "light" });
  await page.route("**/*", (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  for (const spec of pages) {
    const [style, id, title] = spec.split("=");
    if (style === "view") {
      await page.goto(`${origin}/?view=graph`);
      await page.locator('svg[aria-label="Graph of projects, repos and open cards"] circle[r="14"]').first().waitFor();
      await page.waitForTimeout(1500);
      await page.screenshot({ path: resolve(out, `ref-graph-${id}.png`), animations: "disabled" });
      continue;
    }
    await page.goto(`${origin}/?page=${id}`);
    await page.waitForFunction((expected) => [...document.querySelectorAll("input")].some((input) => input.value === expected), title);
    const figure = page.locator("figure").first();
    await figure.waitFor();
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(300);
    await page.screenshot({ path: resolve(out, `ref-graph-${style}.png`), animations: "disabled" });
    await figure.screenshot({ path: resolve(out, `ref-graph-${style}-crop.png`), animations: "disabled" });
    const steps = figure.locator("ol button");
    if (await steps.count() > 1) {
      await steps.nth(1).click();
      await page.waitForTimeout(200);
      await figure.screenshot({ path: resolve(out, `ref-graph-${style}-step2-crop.png`), animations: "disabled" });
    }
  }
} finally {
  await browser.close();
}
