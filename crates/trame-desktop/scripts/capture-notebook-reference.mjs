import { createRequire } from "node:module";
import { resolve } from "node:path";

// The v0.38 web notebook panel on the same backend and Jupyter server (see capture-notebook.py).
// phase "idle": settings and the start screen; "lab": the saved notebook in Lab
const [webRoot, origin, outDir, theme, book, phase] = process.argv.slice(2);
const parsed = new URL(origin);
if (parsed.origin !== origin || parsed.protocol !== "http:" || parsed.hostname !== "127.0.0.1" ||
    !parsed.port || ["8787", "5181"].includes(parsed.port)) {
  throw new Error("Expected an isolated loopback origin");
}

const { chromium } = createRequire(resolve(webRoot, "package.json"))("playwright");
const browser = await chromium.launch();
const shot = (page, name) => page.screenshot({ path: `${outDir}/web-${theme}-${name}.png`, animations: "disabled" });

async function open(path, query) {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: theme });
  await context.addInitScript((picked) => {
    if (picked !== null) localStorage.setItem("trame:notebook:path", picked);
  }, path);
  const page = await context.newPage();
  await page.route("**/*", (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.goto(`${origin}/?${query}`, { waitUntil: "domcontentloaded" });
  await page.locator('nav[aria-label="Views"]').waitFor({ state: "visible", timeout: 15000 });
  await page.evaluate(() => document.fonts.ready);
  return { context, page };
}

try {
  if (phase === "idle") {
    let { context, page } = await open(null, "view=settings&section=plugin:notebook");
    await page.getByText("START COMMAND").waitFor();
    await page.mouse.move(1437, 897);
    await shot(page, "settings");
    await context.close();
    ({ context, page } = await open(null, "view=plugin&plugin=notebook"));
    await page.getByRole("button", { name: "Start JupyterLab" }).waitFor();
    await page.mouse.move(1437, 897);
    await shot(page, "start");
    await context.close();
  } else {
    const { context, page } = await open(book, "view=plugin&plugin=notebook");
    const lab = page.frameLocator('iframe[title="JupyterLab"]');
    await lab.locator(".jp-Notebook .jp-Cell").first().waitFor({ timeout: 60000 });
    await lab.getByText("print(6 * 7)").first().waitFor({ timeout: 30000 });
    await page.waitForTimeout(3000);
    await page.mouse.move(1437, 897);
    await shot(page, "reloaded");
    await context.close();
  }
  console.log("web notebook captured");
} finally {
  await browser.close();
}
