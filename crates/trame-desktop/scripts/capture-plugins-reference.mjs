import { createRequire } from "node:module";
import { resolve } from "node:path";

// The v0.38 web app built with the same composed plugins, on the same isolated backend, one screenshot per scene.
const [webRoot, origin, theme, out, plan, routes = "{}"] = process.argv.slice(2);
// the network responses the native run read from its cache
const remote = JSON.parse(routes);
const url = new URL(origin);
if (url.origin !== origin || url.protocol !== "http:" || url.hostname !== "127.0.0.1" ||
    !url.port || ["8787", "5181"].includes(url.port)) throw new Error("Expected an isolated backend");
const { chromium } = createRequire(resolve(webRoot, "package.json"))("playwright");
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: theme });
  await page.route("**/*", (route) => {
    const url = route.request().url();
    if (remote[url]) return route.fulfill({ path: remote[url] });
    return new URL(url).origin === origin ? route.continue() : route.abort();
  });
  for (const [name, query, ready, clicks] of JSON.parse(plan)) {
    await page.goto(`${origin}/?${query}`);
    await page.getByText(ready).first().waitFor({ timeout: 20000 });
    for (const text of clicks) {
      const target = text.startsWith("title:") ? page.locator(`[title="${text.slice(6)}"]`) : page.getByText(text, { exact: true });
      await target.first().click();
    }
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(clicks.length ? 3000 : 1200);
    await page.mouse.move(5, 5);
    await page.screenshot({ path: resolve(out, `${name}-${theme}-ref.png`), animations: "disabled" });
    console.log(name);
  }
} finally {
  await browser.close();
}
