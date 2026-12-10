import { createRequire } from "node:module";
import { resolve } from "node:path";

// One web screen: {query, ready, click?, then?, storage}; `click` and `then` are texts to click before `then`'s screen.
const [webRoot, origin, output, colorScheme, specJson] = process.argv.slice(2);
const spec = JSON.parse(specJson);
const url = new URL(origin);
if (url.origin !== origin || url.protocol !== "http:" || url.hostname !== "127.0.0.1" ||
    !url.port || ["8787", "5181"].includes(url.port)) throw new Error("Expected an isolated backend");
const { chromium } = createRequire(resolve(webRoot, "package.json"))("playwright");
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme });
  await page.route("**/*", (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.addInitScript((storage) => {
    for (const [key, value] of Object.entries(storage)) localStorage.setItem(key, value);
  }, spec.storage ?? {});
  await page.goto(origin + "/?" + spec.query);
  // "=text" matches the whole text
  for (const text of spec.click ?? []) {
    const exact = text.startsWith("=");
    await page.getByText(exact ? text.slice(1) : text, { exact }).first().click();
  }
  await page.getByText(spec.ready, { exact: false }).first().waitFor({ state: "visible", timeout: 15000 })
    .catch(async (e) => {
      await page.screenshot({ path: output.replace(/\.png$/, "-failed.png") });
      throw e;
    });
  if (spec.press) await page.keyboard.press(spec.press);
  await page.evaluate(() => document.fonts.ready);
  await page.mouse.move(1400, 880);
  await page.waitForTimeout(600);
  await page.screenshot({ path: output, animations: "disabled" });
  console.log(output);
} finally {
  await browser.close();
}
