import { createRequire } from "node:module";
import { resolve } from "node:path";

const [webRoot, origin, theme, out, plan, width = "1440", height = "900"] = process.argv.slice(2);
const base = new URL(origin);
if (base.protocol !== "http:" || base.hostname !== "127.0.0.1" || !base.port || ["8787", "5181"].includes(base.port)) {
  throw new Error("Expected the private demo origin");
}
const { chromium } = createRequire(resolve(webRoot, "package.json"))("playwright");
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: Number(width), height: Number(height) }, colorScheme: theme });
  await page.route("**/*", (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  for (const [name, clicks] of JSON.parse(plan)) {
    await page.goto(origin + "/?view=bots", { waitUntil: "domcontentloaded" });
    await page.getByText("BOTS", { exact: true }).first().waitFor({ state: "visible", timeout: 15000 });
    for (const click of clicks) {
      const [kind, text] = click.split(/:(.*)/s);
      if (kind === "fill") {
        const [label, value] = text.split(/=(.*)/s);
        await page.getByLabel(label, { exact: true }).fill(value);
        continue;
      }
      if (kind === "file") {
        await page.locator("input[type=file]").first().setInputFiles(text);
        await page.waitForTimeout(1500);
        continue;
      }
      const locator = kind === "tab" ? page.getByRole("tab", { name: text }) : kind === "btn" ? page.getByRole("button", { name: new RegExp(text) }) : kind === "label" ? page.getByLabel(text, { exact: true }) : (text.includes("|") ? page.getByText(new RegExp(`^(${text})$`)) : page.getByText(text, { exact: true })).first();
      await locator.first().click();
      await page.waitForTimeout(400);
    }
    await page.waitForTimeout(1200);
    await page.mouse.move(5, 5);
    await page.evaluate(() => document.fonts.ready);
    await page.screenshot({ path: resolve(out, `${name}-${theme}${width === "1440" ? "" : `-${width}`}-ref.png`), animations: "disabled" });
    console.log(name);
  }
} finally {
  await browser.close();
}
