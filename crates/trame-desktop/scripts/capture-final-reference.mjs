import { createRequire } from "node:module";
import { resolve } from "node:path";

// The v0.38 web app on the same backend, for capture-final.py: palette shells, tree markers, caret completion.
const [webRoot, origin, outDir, colorScheme = "light", query] = process.argv.slice(2);
const backend = new URL(origin);
if (backend.origin !== origin || backend.protocol !== "http:" || backend.hostname !== "127.0.0.1" ||
    !backend.port || ["5181", "8787"].includes(backend.port)) throw new Error("Expected isolated backend");

const { chromium } = createRequire(resolve(webRoot, "package.json"))("playwright");
const browser = await chromium.launch();
const shot = (page, name) => page.screenshot({ path: `${outDir}/${name}.png`, animations: "disabled" });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme });
  await page.route("**/*", (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  const fresh = async () => {
    await page.goto(origin);
    await page.locator('nav[aria-label="Views"]').waitFor({ state: "visible", timeout: 15000 });
    await page.evaluate(() => document.fonts.ready);
    await page.waitForTimeout(1500);
  };
  await fresh();
  await page.keyboard.press("Control+p");
  await page.keyboard.type("landing", { delay: 30 });
  await page.waitForTimeout(1000);
  await page.mouse.move(1437, 897);
  await shot(page, "palette-terminal");
  await page.keyboard.press("Escape");
  await fresh();
  await shot(page, "sidebar-live");
  const box = page.getByPlaceholder(/^status:blocked/);
  await box.click();
  await page.keyboard.type(query, { delay: 30 });
  for (let i = 0; i < " tag:p1".length; i++) await page.keyboard.press("ArrowLeft");
  await page.waitForTimeout(800);
  await shot(page, "caret-suggest");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(800);
  console.log(`web query after completion: ${await box.inputValue()}`);
  await shot(page, "caret-done");
  await page.goto(origin + "/?view=list");
  await page.locator('nav[aria-label="Views"]').waitFor({ state: "visible", timeout: 15000 });
  await page.waitForTimeout(1200);
  await page.getByRole("checkbox").nth(1).click();
  await page.waitForTimeout(500);
  await page.mouse.move(1437, 897);
  await shot(page, "list-selection");
} finally {
  await browser.close();
}
