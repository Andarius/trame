import { createRequire } from "node:module";
import { resolve } from "node:path";

const [webRoot, origin, shots] = process.argv.slice(2);
const url = new URL(origin);
if (url.origin !== origin || url.protocol !== "http:" || url.hostname !== "127.0.0.1" ||
    !url.port || ["8787", "5181"].includes(url.port)) throw new Error("Expected an isolated backend");
const { chromium } = createRequire(resolve(webRoot, "package.json"))("playwright");
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: "light" });
  await page.route("**/*", (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  for (const [query, name, label] of [
    ["view=settings&section=plugins", "plugins", "2 of 2 enabled"],
    ["view=plugin&plugin=deployments", "external", "Deploy 2.4.0 — checkout revamp"],
  ]) {
    await page.goto(origin + "/?" + query);
    await page.getByText(label, { exact: true }).first().waitFor();
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: resolve(shots, "ref-m8-" + name + ".png"), animations: "disabled" });
  }
} finally {
  await browser.close();
}
