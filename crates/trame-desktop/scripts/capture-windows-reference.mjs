import { createRequire } from "node:module";
import { resolve } from "node:path";

// The v0.38 web windows of their own on the same backend, in the order capture-windows.py takes them: the selection
// bubble, a project's agents window (an agent shown, its pane split), the main window beside it and after it closed,
// then every agent's window.
const [webRoot, origin, termId, project, outDir, colorScheme = "light"] = process.argv.slice(2);
const backend = new URL(origin);
if (backend.origin !== origin || backend.protocol !== "http:" || backend.hostname !== "127.0.0.1" ||
    !backend.port || ["5181", "8787"].includes(backend.port)) throw new Error("Expected isolated backend");

const { chromium } = createRequire(resolve(webRoot, "package.json"))("playwright");
const browser = await chromium.launch();
const shot = (page, name, clip) => page.screenshot({ path: `${outDir}/${name}.png`, animations: "disabled", clip });
try {
  const board = await (await fetch(origin + "/api/board")).json();
  const name = board.projects.find((p) => p.id === project).name;
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme });
  await context.addInitScript(() => localStorage.setItem("trame:termSelectionBubble", "1"));
  await context.route("**/*", (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  const page = await context.newPage();
  await page.goto(origin + "/?view=terminals&term=" + encodeURIComponent("term:" + termId));
  const nav = page.locator('nav[aria-label="Running agents"]');
  await nav.getByText("invoice-export").first().waitFor({ state: "visible" });
  const xterm = page.locator(".xterm:visible").first();
  await xterm.waitFor({ state: "visible" });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(2500);

  const root = await xterm.locator("xpath=../..").boundingBox();
  await page.mouse.move(root.x + 12, root.y + 14);
  await page.mouse.down();
  for (let i = 1; i <= 12; i++) await page.mouse.move(root.x + 12 + (248 * i) / 12, root.y + 14);
  await page.mouse.up();
  await page.waitForTimeout(500);
  await shot(page, "bubble", { x: root.x, y: root.y, width: 520, height: 120 });
  await page.getByRole("button", { name: "Copy", exact: true }).click();

  const head = nav.locator(`[aria-label="Open ${name.toUpperCase()} in its own window"]`);
  await head.locator("xpath=..").hover();
  const [popup] = await Promise.all([page.waitForEvent("popup"), head.click()]);
  await popup.setViewportSize({ width: 900, height: 560 });
  const agents = popup.locator('nav[aria-label="Agents"]');
  await agents.getByText("landing-copy").first().waitFor({ state: "visible" });
  await popup.waitForTimeout(1500);
  await agents.getByText("landing-copy").first().click();
  await popup.waitForTimeout(600);
  await popup.getByRole("button", { name: "Split right" }).first().click();
  await popup.waitForTimeout(2500);
  await shot(popup, "group-window");
  await shot(page, "group-main");
  await popup.close();
  await page.waitForTimeout(1500);
  await shot(page, "group-closed");

  const all = await context.newPage();
  await all.setViewportSize({ width: 900, height: 560 });
  await all.goto(origin + "/?popout=g-all");
  await all.locator('nav[aria-label="Agents"]').getByText("invoice-export").first().waitFor({ state: "visible" });
  await all.waitForTimeout(2500);
  await shot(all, "all-window");
  await shot(page, "all-main");
  console.log(outDir);
} finally {
  await browser.close();
}
