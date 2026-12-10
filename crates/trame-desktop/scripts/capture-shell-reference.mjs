import { createRequire } from "node:module";
import { resolve } from "node:path";

const [webRoot, origin, outputDir, theme] = process.argv.slice(2);
const parsed = new URL(origin);
if (parsed.origin !== origin || parsed.protocol !== "http:" || parsed.hostname !== "127.0.0.1" ||
    !parsed.port || ["8787", "5181"].includes(parsed.port)) {
  throw new Error("Expected an isolated loopback origin");
}

const require = createRequire(resolve(webRoot, "package.json"));
const { chromium } = require("playwright");
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: theme });
  await page.route("**/*", (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  const shot = async (name) => {
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${outputDir}/web-${theme}-${name}.png`, animations: "disabled" });
    console.log(`${outputDir}/web-${theme}-${name}.png`);
  };
  await page.goto(origin, { waitUntil: "domcontentloaded" });
  await page.getByText("Checkout redesign").first().waitFor({ state: "visible" });
  await page.evaluate(() => document.fonts.ready);
  await page.mouse.move(1435, 895);
  await shot("board");
  await page.getByRole("button", { name: "Display" }).click();
  await shot("display");
  await page.keyboard.press("Escape");
  await page.mouse.click(700, 880);
  await page.getByRole("button", { name: "Views" }).click();
  await shot("views");
  await page.keyboard.press("Escape");
  await page.mouse.click(700, 880);
  await page.getByRole("button", { name: "List", exact: true }).click();
  await page.getByRole("button", { name: "Display" }).click();
  await shot("list-display");
  await page.keyboard.press("Escape");
  await page.mouse.click(700, 880);
  await page.getByRole("button", { name: "Board", exact: true }).click();
  await page.getByRole("button", { name: "Settings" }).click();
  await page.getByRole("button", { name: "Keymap" }).click();
  await page.getByText("Find anything").first().waitFor({ state: "visible" });
  await page.mouse.move(1435, 895);
  await shot("keymap");
} finally {
  await browser.close();
}
