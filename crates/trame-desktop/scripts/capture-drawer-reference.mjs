import { createRequire } from "node:module";
import { resolve } from "node:path";

// The v0.38 web session drawer on the same backend, in the order capture-drawer.py takes them.
const [webRoot, origin, termId, cardTitle, outDir, colorScheme = "light"] = process.argv.slice(2);
const backend = new URL(origin);
if (backend.origin !== origin || backend.protocol !== "http:" || backend.hostname !== "127.0.0.1" ||
    !backend.port || ["5181", "8787"].includes(backend.port)) throw new Error("Expected isolated backend");

const { chromium } = createRequire(resolve(webRoot, "package.json"))("playwright");
const browser = await chromium.launch();
const shot = (page, name) => page.screenshot({ path: `${outDir}/${name}.png`, animations: "disabled" });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme });
  await page.route("**/*", (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.goto(origin);
  await page.getByText(cardTitle, { exact: true }).first().click();
  await page.getByText("auto-saves · esc to close").waitFor({ state: "visible" });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(1500);
  await shot(page, "board");
  await page.getByTitle("open the session").click();
  await page.waitForTimeout(1000);
  await shot(page, "expanded");
  await page.goto(origin);
  await page.getByText(cardTitle, { exact: true }).first().click();
  await page.getByText("auto-saves · esc to close").waitFor({ state: "visible" });
  await page.getByLabel("Open in agent").click();
  await page.waitForTimeout(400);
  await shot(page, "menu");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await page.goto(origin + "/?view=terminals&term=" + encodeURIComponent("term:" + termId));
  const nav = page.locator('nav[aria-label="Running agents"]');
  await nav.getByText("invoice-export").first().waitFor({ state: "visible" });
  await page.waitForTimeout(1500);
  const footer = page.getByText("auto-saves · esc to close");
  if (!await footer.isVisible()) await page.getByRole("button", { name: "the card's details", exact: true }).click();
  await page.getByText("auto-saves · esc to close").waitFor({ state: "visible" });
  await page.waitForTimeout(1000);
  await shot(page, "dock");
  console.log(outDir);
} finally {
  await browser.close();
}
