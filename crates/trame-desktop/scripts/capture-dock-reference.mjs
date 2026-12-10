import { createRequire } from "node:module";
import { resolve } from "node:path";

// The v0.38 web Agents view on the same backend: the view, its follow-ups window, the agent menu, a worker's hover card,
// the left-over menu, the grouping menu and a split, in the order capture-dock.py takes them.
const [webRoot, origin, termId, outDir, colorScheme = "light"] = process.argv.slice(2);
const backend = new URL(origin);
if (backend.origin !== origin || backend.protocol !== "http:" || backend.hostname !== "127.0.0.1" ||
    !backend.port || ["5181", "8787"].includes(backend.port)) throw new Error("Expected isolated backend");

const { chromium } = createRequire(resolve(webRoot, "package.json"))("playwright");
const browser = await chromium.launch();
const shot = (page, name) => page.screenshot({ path: `${outDir}/${name}.png`, animations: "disabled" });
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme });
  await page.route("**/*", (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.goto(origin + "/?view=terminals&term=" + encodeURIComponent("term:" + termId));
  const nav = page.locator('nav[aria-label="Running agents"]');
  await nav.getByText("invoice-export").first().waitFor({ state: "visible" });
  await nav.getByText("worker").first().waitFor({ state: "visible" });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(1500);
  await shot(page, "agents");
  await page.getByRole("button", { name: "the follow-ups", exact: true }).click();
  await page.waitForTimeout(400);
  await shot(page, "followups");
  await nav.getByText("invoice-export").first().click({ button: "right" });
  await page.waitForTimeout(300);
  await shot(page, "menu");
  await page.keyboard.press("Escape");
  await page.mouse.click(700, 450);
  await nav.getByText("worker").first().hover();
  await page.waitForTimeout(800);
  await shot(page, "hover");
  await page.mouse.move(700, 450);
  await page.waitForTimeout(400);
  await shot(page, "leftover");
  const older = nav.getByRole("button", { name: /older/ }).first();
  await older.hover();
  await page.waitForTimeout(500);
  await shot(page, "older-hover");
  await older.click();
  await page.mouse.move(700, 450);
  await page.waitForTimeout(800);
  await shot(page, "older-open");
  await older.click();
  await page.waitForTimeout(400);
  await nav.getByRole("button", { name: "Grouping" }).first().click();
  await page.waitForTimeout(500);
  await shot(page, "groupmenu");
  await page.keyboard.press("Escape");
  await page.waitForTimeout(400);
  await nav.getByText("invoice-export").first().click();
  await page.waitForTimeout(600);
  await page.getByRole("button", { name: "Split right" }).first().click();
  await page.locator('[role="separator"]').first().waitFor({ state: "visible" });
  await page.waitForTimeout(1500);
  await page.locator('[role="separator"]').first().hover();
  await page.waitForTimeout(500);
  await shot(page, "split");
  console.log(outDir);
} finally {
  await browser.close();
}
