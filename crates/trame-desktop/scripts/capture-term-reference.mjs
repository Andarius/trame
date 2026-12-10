import { createRequire } from "node:module";
import { resolve } from "node:path";

const [webRoot, origin, termId, output] = process.argv.slice(2);
const backend = new URL(origin);
if (backend.origin !== origin || backend.protocol !== "http:" || backend.hostname !== "127.0.0.1" ||
    !backend.port || ["5181", "8787"].includes(backend.port)) throw new Error("Expected isolated backend");

const { chromium } = createRequire(resolve(webRoot, "package.json"))("playwright");
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: "light" });
  await page.route("**/*", route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.goto(origin + "/?view=terminals&term=" + encodeURIComponent("term:" + termId));
  await page.locator(".xterm:visible").first().waitFor({ state: "visible" });
  await page.waitForFunction(() => Array.from(document.querySelectorAll(".xterm-rows")).some(rows =>
    rows.textContent.includes("256 colors") && rows.textContent.includes("Cargo.lock")));
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: output, animations: "disabled" });
  console.log(output);
} finally {
  await browser.close();
}
