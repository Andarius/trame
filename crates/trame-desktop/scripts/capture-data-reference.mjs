import { createRequire } from "node:module";
import { resolve } from "node:path";

const [webRoot, origin, out, suffix, scheme, pageId, mode, ...names] = process.argv.slice(2);
const cardTitle = names[0];
const url = new URL(origin);
if (url.hostname !== "127.0.0.1" || !url.port || ["8787", "5181"].includes(url.port)) throw new Error("Expected an isolated backend");
const { chromium } = createRequire(resolve(webRoot, "package.json"))("playwright");
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: scheme });
  await page.route("**/*", (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  const shot = (name) => page.screenshot({ path: `${out}/${name}${suffix}-ref.png`, animations: "disabled" });
  if (mode === "db") {
    url.searchParams.set("page", pageId);
    await page.goto(url.href);
    await page.getByRole("button", { name: "Edit", exact: true }).first().waitFor({ state: "attached" });
    await page.waitForTimeout(1000);
    await shot("data-table");
    await page.getByRole("button", { name: "Edit", exact: true }).first().click({ force: true });
    await page.getByRole("button", { name: "Display" }).first().click();
    await shot("data-display");
    await page.getByRole("button", { name: /^Filter/ }).first().click();
    await page.getByRole("button", { name: /^Sort/ }).first().click();
    await shot("data-display-open");
    await page.getByRole("button", { name: /^Filter/ }).first().click();
    await page.getByRole("button", { name: /^Sort/ }).first().click();
    await page.keyboard.press("Escape");
    for (const [i, key] of names.entries()) {
      await page.getByRole("button", { name: new RegExp(`^(▂▅ |Σ )?${key}$`) }).first().click();
      await page.waitForTimeout(1000);
      await shot(`data-view${i + 1}`);
    }
  } else {
    await page.goto(origin);
    await page.getByText(cardTitle).first().click();
    await page.waitForTimeout(2500);
    await page.getByTitle("open the session").click();
    await page.waitForTimeout(1500);
    await page.waitForTimeout(800);
    await shot("data-specs");
  }
} finally {
  await browser.close();
}
