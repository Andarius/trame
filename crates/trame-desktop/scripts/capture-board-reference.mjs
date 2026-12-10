import { createRequire } from "node:module";
import { resolve } from "node:path";

const [webRoot, origin, cardTitle, output] = process.argv.slice(2);
const parsed = new URL(origin);
if (parsed.origin !== origin || parsed.protocol !== "http:" || parsed.hostname !== "127.0.0.1" ||
    !parsed.port || ["8787", "5181"].includes(parsed.port)) {
  throw new Error("Expected an isolated loopback origin");
}

const require = createRequire(resolve(webRoot, "package.json"));
const { chromium } = require("playwright");
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: "light" });
  await page.route("**/*", (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.goto(origin, { waitUntil: "domcontentloaded" });
  await page.getByText(cardTitle, { exact: true }).first().waitFor({ state: "visible" });
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({ path: output, animations: "disabled" });
  console.log(output);
} finally {
  await browser.close();
}
