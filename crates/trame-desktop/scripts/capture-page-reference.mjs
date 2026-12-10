import { createRequire } from "node:module";
import { resolve } from "node:path";

const [webRoot, origin, id, title, output, expectedHeading = "Goals for v0.5", colorScheme = "light"] = process.argv.slice(2);
const url = new URL(origin);
if (url.origin !== origin || url.protocol !== "http:" || url.hostname !== "127.0.0.1" ||
    !url.port || ["8787", "5181"].includes(url.port)) throw new Error("Expected an isolated backend");
const { chromium } = createRequire(resolve(webRoot, "package.json"))("playwright");
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme });
  await page.route("**/*", (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  url.searchParams.set("page", id);
  await page.goto(url.href);
  await page.waitForFunction((expected) => [...document.querySelectorAll("input")].some((input) => input.value === expected), title);
  await page.getByText(expectedHeading, {exact:true}).first().waitFor();
  await page.getByText("rendering diagram…", { exact: true }).first().waitFor({ state: "hidden" });
  await page.evaluate(() => document.fonts.ready);
  await page.screenshot({path: output, animations:"disabled"});
} finally {
  await browser.close();
}
