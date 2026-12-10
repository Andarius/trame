import { createRequire } from "node:module";
import { resolve } from "node:path";

// Usage: node capture-charts-reference.mjs WEB_ROOT ORIGIN OUT_DIR THEME X Y SPOTS_JSON
// Logs the sessions graph's zoom transform as it settles, then hides the sidebar under a still pointer (see capture-charts.py).
const [webRoot, origin, out, theme, x, y, spots] = process.argv.slice(2);
const url = new URL(origin);
if (url.origin !== origin || url.hostname !== "127.0.0.1" || !url.port || ["8787", "5181"].includes(url.port)) {
  throw new Error("Expected an isolated backend");
}
const { chromium } = createRequire(resolve(webRoot, "package.json"))("playwright");
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: theme });
  await page.route("**/*", (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  // every transform the graph's zoom sets, from the first build on
  await page.addInitScript(() => {
    window.__transforms = [];
    new MutationObserver((records) => {
      for (const r of records) {
        if (r.attributeName === "transform" && r.target.parentElement?.tagName === "svg") {
          window.__transforms.push(r.target.getAttribute("transform"));
        }
      }
    }).observe(document, { subtree: true, attributes: true, attributeFilter: ["transform"] });
  });
  await page.goto(`${origin}/?view=graph`);
  const svg = 'svg[aria-label="Graph of projects, repos and open cards"]';
  await page.locator(`${svg} circle[r="14"]`).first().waitFor();
  for (const at of [0, 300, 1000, 2500]) {
    await page.waitForTimeout(at);
    const state = await page.evaluate((sel) => {
      const el = document.querySelector(sel);
      const box = el.getBoundingClientRect();
      return { transform: el.querySelector("g").getAttribute("transform"), width: box.width, height: box.height };
    }, svg);
    console.log(`graph ${JSON.stringify(state)}`);
  }
  console.log(`graph transforms ${JSON.stringify(await page.evaluate(() => [...new Set(window.__transforms)]))}`);
  await page.screenshot({ path: resolve(out, `graph-${theme}-ref.png`), animations: "disabled" });
  await page.goto(origin);
  await page.locator('nav[aria-label="Views"]').waitFor({ state: "visible" });
  await page.waitForTimeout(1000);
  await page.mouse.move(Number(x), Number(y));
  await page.waitForTimeout(600);
  await page.screenshot({ path: resolve(out, `hover-before-${theme}-ref.png`), animations: "disabled" });
  await page.keyboard.press("Control+Backslash");
  await page.waitForTimeout(800);
  await page.screenshot({ path: resolve(out, `hover-after-${theme}-ref.png`), animations: "disabled" });
  await page.keyboard.press("Control+Backslash");
  for (const [key, spot] of Object.entries(JSON.parse(spots))) {
    await page.goto(`${origin}/?db=${spot.db}`);
    await page.locator('nav[aria-label="Views"]').waitFor({ state: "visible" });
    await page.waitForTimeout(1200);
    if (spot.tab) await page.getByRole("button", { name: new RegExp(`^${spot.tab}$`) }).first().click();
    await page.mouse.move(1437, 897);
    await page.waitForTimeout(600);
    await page.screenshot({ path: resolve(out, `table-${key}-${theme}-ref.png`), animations: "disabled" });
    for (const name of ["row", "head"]) {
      await page.mouse.move(...spot[name]);
      await page.waitForTimeout(600);
      await page.screenshot({ path: resolve(out, `table-${key}-${name}-${theme}-ref.png`), animations: "disabled" });
    }
  }
} finally {
  await browser.close();
}
