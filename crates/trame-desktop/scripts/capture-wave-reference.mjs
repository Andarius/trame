import { createRequire } from "node:module";
import { resolve } from "node:path";

// Usage: node capture-wave-reference.mjs WEB_ROOT ORIGIN OUT_DIR PAGE_ID TITLE
const [webRoot, origin, out, id, title] = process.argv.slice(2);
const url = new URL(origin);
if (url.origin !== origin || url.protocol !== "http:" || url.hostname !== "127.0.0.1" ||
    !url.port || ["8787", "5181"].includes(url.port)) throw new Error("Expected an isolated backend");
const { chromium } = createRequire(resolve(webRoot, "package.json"))("playwright");
const browser = await chromium.launch();
const expect = (cond, what) => {
  if (!cond) throw new Error(`Web wave panel: ${what}`);
};
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: "light" });
  await page.route("**/*", (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  url.searchParams.set("page", id);
  await page.goto(url.href);
  await page.waitForFunction((expected) => [...document.querySelectorAll("input")].some((input) => input.value === expected), title);
  await page.getByRole("button", { name: /^Wave\s*4\/13$/ }).waitFor();
  const panel = page.locator("aside").filter({ hasText: "Next action" });
  await panel.waitFor();
  await page.evaluate(() => document.fonts.ready);
  const text = async () => (await panel.innerText()).replace(/\s+/g, " ");
  const shot = async (name) => {
    await page.waitForTimeout(800); // the width eases for 320 ms and the layout fades in for 300 ms
    await page.screenshot({ path: resolve(out, `ref-wave-${name}.png`), animations: "disabled" });
    console.log(`ref-wave-${name}.png`);
  };

  let t = await text();
  expect(/4\s*\/13/.test(t) && t.includes("Review and merge #218"), `summary: ${t.slice(0, 120)}`);
  expect(/#218 → D1 → D2/.test(t), "critical path #218 → D1 → D2");
  await shot("narrow");
  await panel.getByRole("button", { name: /Wider/ }).click();
  await shot("wide");
  expect(await panel.locator("svg path[marker-end]").count() > 0, "graph edges");
  await panel.getByRole("button", { name: /^Review and merge #218$/ }).click();
  await shot("item");
  t = await text();
  expect(t.includes("Order acceptance & date") && /unblocked by/i.test(t), "item card");
  await panel.getByRole("button", { name: /Full screen/ }).click();
  await shot("full");
  expect(await page.getByRole("button", { name: /Exit full screen/ }).count() === 1, "full screen");
} finally {
  await browser.close();
}
