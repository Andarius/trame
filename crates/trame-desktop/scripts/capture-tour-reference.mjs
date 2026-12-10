import { createRequire } from "node:module";
import { resolve } from "node:path";

// The v0.38 web app on the same backend, one fresh load per tour step (see capture-tour.py).
const [webRoot, origin, outDir, theme, plan] = process.argv.slice(2);
const parsed = new URL(origin);
if (parsed.origin !== origin || parsed.protocol !== "http:" || parsed.hostname !== "127.0.0.1" ||
    !parsed.port || ["8787", "5181"].includes(parsed.port)) {
  throw new Error("Expected an isolated loopback origin");
}

const { chromium } = createRequire(resolve(webRoot, "package.json"))("playwright");
const browser = await chromium.launch();

async function act(page, action) {
  const [kind, arg] = action.split(/:(.*)/s);
  const parts = arg.split(":");
  if (kind === "btn") await page.getByRole("button", { name: new RegExp(arg) }).first().click({ timeout: 5000 });
  else if (kind === "text") await page.getByText(arg, { exact: true }).first().click({ timeout: 5000 });
  else if (kind === "rtext") await page.getByText(arg, { exact: true }).first().click({ button: "right", timeout: 5000 });
  else if (kind === "tab") await page.getByRole("tab", { name: arg }).first().click({ timeout: 5000 });
  else if (kind === "hover") await page.getByRole("button", { name: new RegExp(arg) }).first().hover({ timeout: 5000 });
  else if (kind === "hoverlast") await page.getByRole("button", { name: new RegExp(arg) }).last().hover({ timeout: 5000 });
  // a sidebar tree row: board cards carry buttons of the same name
  else if (kind === "hovertree") await page.locator("aside").getByRole("button", { name: new RegExp(arg) }).last().hover({ timeout: 5000 });
  else if (kind === "drag") {
    const [from, to] = [arg.slice(0, arg.indexOf(":^")), arg.slice(arg.indexOf(":^") + 1)];
    const a = await page.getByRole("button", { name: new RegExp(from) }).last().boundingBox();
    const b = await page.getByRole("button", { name: new RegExp(to) }).last().boundingBox();
    await page.mouse.move(a.x + a.width / 2, a.y + a.height / 2);
    await page.mouse.down();
    for (let i = 1; i <= 15; i++) {
      await page.mouse.move(a.x + (b.x - a.x) * i / 15 + a.width / 2, a.y + (b.y - a.y) * i / 15 + a.height / 2);
      await page.waitForTimeout(30);
    }
    await page.mouse.up();
  } else if (kind === "key") await page.keyboard.press(arg);
  else if (kind === "type") await page.keyboard.type(arg, { delay: 30 });
  else if (kind === "sleep") await page.waitForTimeout(Number(arg));
  else if (kind === "click") await page.mouse.click(Number(parts[0]), Number(parts[1]));
  else if (kind === "wheel") {
    await page.mouse.move(Number(parts[0]), Number(parts[1]));
    await page.mouse.wheel(0, Number(parts[2]));
    await page.waitForTimeout(400);
  } else throw new Error(`Unknown web action ${action}`);
  await page.waitForTimeout(250);
}

try {
  for (const step of JSON.parse(plan)) {
    // a fresh context per step: no local preference carries over (the Due column, the query)
    const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, colorScheme: theme });
    const page = await context.newPage();
    await page.route("**/*", (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
    const post = step.webActions.filter((a) => a.startsWith("post:")).map((a) => a.slice(5));
    try {
      await page.goto(origin + step.web, { waitUntil: "domcontentloaded" });
      // full screen hides the rail
      if (!step.web.includes("zen=1")) await page.locator('nav[aria-label="Views"]').waitFor({ state: "visible", timeout: 15000 });
      else await page.waitForTimeout(1500);
      await page.evaluate(() => document.fonts.ready);
      await page.waitForTimeout(900);
      for (const action of step.webActions.filter((a) => !a.startsWith("post:"))) await act(page, action);
    } catch (error) {
      console.log(`FAILED ${step.name} ${String(error.message).split("\n")[0]}`);
    }
    if (!step.webActions.some((a) => a.startsWith("hover:"))) await page.mouse.move(1437, 897);
    await page.waitForTimeout(400);
    await page.screenshot({ path: `${outDir}/web-${theme}-${step.name}.png`, animations: "disabled" });
    for (const action of post) await act(page, action).catch(() => {});
    await context.close();
    console.log(`web ${step.name}`);
  }
} finally {
  await browser.close();
}
