import { createRequire } from "node:module";
import { resolve } from "node:path";

// The v0.38 web shell previews and pop-out on the same backend, in the order capture-popout.py takes them: an image
// path's thumbnail, a Trame card link's card, the image full size, the terminals palette, the pop-out button, the shell's own window
// (`/?popout=<id>`) with the main window beside it, and the main window once it closed.
const [webRoot, origin, termId, outDir, colorScheme = "light"] = process.argv.slice(2);
const backend = new URL(origin);
if (backend.origin !== origin || backend.protocol !== "http:" || backend.hostname !== "127.0.0.1" ||
    !backend.port || ["5181", "8787"].includes(backend.port)) throw new Error("Expected isolated backend");

const { chromium } = createRequire(resolve(webRoot, "package.json"))("playwright");
const browser = await chromium.launch();
const shot = (page, name) => page.screenshot({ path: `${outDir}/${name}.png`, animations: "disabled" });
try {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme });
  await context.route("**/*", (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  const page = await context.newPage();
  await page.goto(origin + "/?view=terminals&term=" + encodeURIComponent("term:" + termId));
  const rows = page.locator(".xterm:visible .xterm-rows > div");
  await rows.first().waitFor({ state: "visible" });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(2500);
  const row = async (i) => (await rows.nth(i).boundingBox());
  const image = await row(1);
  await page.mouse.move(image.x + 30, image.y + image.height / 2);
  await page.waitForTimeout(1500);
  await shot(page, "preview-image");
  const card = await row(3);
  await page.mouse.move(card.x + 300, card.y - 20);
  await page.mouse.move(card.x + 30, card.y + card.height / 2);
  await page.waitForTimeout(1500);
  await shot(page, "preview-card");
  await page.mouse.move(image.x + 30, image.y + image.height / 2);
  await page.waitForTimeout(600);
  await page.mouse.down();
  await page.mouse.up();
  await page.waitForTimeout(1500);
  await shot(page, "preview-full");
  // a click closes it (the shell keeps Escape on the web)
  await page.mouse.click(8, 8);
  await page.waitForTimeout(500);
  await page.locator(".xterm:visible textarea").first().focus();
  await page.keyboard.press("Control+Shift+P");
  await page.waitForTimeout(1000);
  await shot(page, "find-terminal");
  await page.keyboard.press("Escape");
  await page.waitForTimeout(500);
  const pop = page.getByRole("button", { name: "Pop out the focused shell" });
  await pop.hover();
  await page.waitForTimeout(600);
  await shot(page, "popout-button");
  const popout = await context.newPage();
  await popout.setViewportSize({ width: 900, height: 560 });
  await popout.goto(origin + "/?popout=" + encodeURIComponent(termId));
  await popout.locator(".xterm").first().waitFor({ state: "visible" });
  await popout.evaluate(() => document.fonts.ready);
  await popout.waitForTimeout(2500);
  await shot(popout, "popout-window");
  await shot(page, "popout-main");
  await popout.getByRole("button", { name: "Back to the dock" }).click().catch(() => {});
  await popout.close().catch(() => {});
  await page.waitForTimeout(1500);
  await shot(page, "popout-closed");
  console.log(outDir);
} finally {
  await browser.close();
}
