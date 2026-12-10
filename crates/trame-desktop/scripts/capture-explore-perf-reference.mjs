import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";

const [webRoot, origin, output, targetsJson, typed] = process.argv.slice(2);
const parsed = new URL(origin);
if (parsed.origin !== origin || parsed.protocol !== "http:" || parsed.hostname !== "127.0.0.1" ||
    !parsed.port || ["8787", "5181"].includes(parsed.port)) {
  throw new Error("Expected an isolated loopback origin");
}
const targets = JSON.parse(targetsJson);
const selector = (name) => name.startsWith("explore-report-")
  ? `[data-key="db:${name.slice("explore-report-".length)}"]`
  : `[data-key="file:${CSS_escape(name.slice("explore-file-".length))}"]`;
function CSS_escape(value) {
  return value.replace(/["\\]/g, "\\$&");
}
const summary = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q) => Math.round(sorted[Math.min(sorted.length - 1, Math.round(q * (sorted.length - 1)))] * 10) / 10;
  return { n: sorted.length, p50: at(0.5), p95: at(0.95), max: at(1) };
};

const require = createRequire(resolve(webRoot, "package.json"));
const { chromium } = require("playwright");
const browser = await chromium.launch();
const result = {};
const step = (...args) => console.error("web:", ...args);
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, colorScheme: "light" });
  await page.route("**/*", (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort());
  await page.goto(origin, { waitUntil: "domcontentloaded" });
  const explore = page.getByRole("button", { name: /^Explore/ }).first();
  await explore.waitFor({ state: "visible" });
  await page.evaluate(() => document.fonts.ready);
  await page.waitForTimeout(1500);

  // Pointer down to the frame after `selector` exists, or after an iframe's load when it is null.
  const timed = async (action, selector) => {
    await page.evaluate((selector) => {
      window.__t0 = null;
      window.__loaded = false;
      addEventListener("pointerdown", () => { window.__t0 ??= performance.now(); }, { capture: true, once: true });
      window.__done = new Promise((done) => {
        const check = (event) => {
          if (event?.type === "load" && event.target?.tagName === "IFRAME") window.__loaded = true;
          const found = selector && selector.every((one) => document.querySelector(one));
          if (window.__t0 === null || !(selector ? found : window.__loaded)) return;
          observer.disconnect();
          document.removeEventListener("load", check, true);
          requestAnimationFrame(() => setTimeout(() => done(performance.now()), 0));
        };
        const observer = new MutationObserver(() => check());
        observer.observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
        // load events never reach the window
        document.addEventListener("load", check, true);
      });
    }, selector);
    await action();
    return page.evaluate(async () => {
      const late = new Promise((_, fail) => setTimeout(() => fail(new Error("no frame within 20 s")), 20000));
      return Math.round(((await Promise.race([window.__done, late])) - window.__t0) * 10) / 10;
    });
  };

  // the top row, once the scanned files are listed too
  const first = [selector(targets.top), selector(`explore-file-${targets.first}`)];
  const sessions = page.getByRole("button", { name: /^Sessions/ }).first();
  step("open cold");
  result.open_cold = { ms: await timed(() => explore.click(), first) };
  await page.waitForTimeout(1500);
  await sessions.click();
  await page.waitForTimeout(1000);
  step("open warm");
  result.open_warm = { ms: await timed(() => explore.click(), first) };
  await page.locator("iframe").first().waitFor({ state: "attached" });
  await page.waitForTimeout(1500);
  const shot = (name) => page.screenshot({ path: output.replace(/\.json$/, `-${name}.png`), animations: "disabled" });
  await shot("open");

  // Pick: click to the new preview's iframe load
  const picks = [];
  for (const name of targets.picks) {
    const row = page.locator(selector(name)).first();
    await row.scrollIntoViewIfNeeded();
    await page.waitForTimeout(300);
    step("pick", name);
    picks.push({ target: name.split("-", 3)[1], ms: await timed(() => row.click(), null) });
    await page.waitForTimeout(600);
    if (picks.length === Math.floor(targets.picks.length / 2) + 1) await shot("files");
  }
  result.pick = { ms: summary(picks.map((p) => p.ms)), runs: picks };
  // Switching back to reports already shown once
  const back = [];
  const half = targets.picks[Math.floor(targets.picks.length / 2)];
  for (const name of [targets.picks[0], half, targets.picks[0], half]) {
    const row = page.locator(selector(name)).first();
    await row.scrollIntoViewIfNeeded();
    await page.waitForTimeout(300);
    back.push(await timed(() => row.click(), null));
    await page.waitForTimeout(600);
  }
  result.switch = { ms: summary(back) };

  // Typing: keydown to the frame after React's commit
  step("type");
  const search = page.getByPlaceholder(/Search reports/);
  await search.click();
  await page.evaluate(() => {
    window.__keys = [];
    addEventListener("keydown", () => {
      const t0 = performance.now();
      requestAnimationFrame(() => setTimeout(() => window.__keys.push(performance.now() - t0), 0));
    }, true);
  });
  for (let round = 0; round < 2; round++) {
    for (const letter of typed) {
      await page.keyboard.press(letter);
      await page.waitForTimeout(400);
    }
    for (const _ of typed) {
      await page.keyboard.press("Backspace");
      await page.waitForTimeout(400);
    }
  }
  result.type = { ms: summary(await page.evaluate(() => window.__keys)) };

  // Scrolling the list: frame intervals while wheeling
  step("scroll");
  const box = await page.locator("[data-key]").first().boundingBox();
  await page.mouse.move(box.x + box.width / 2, 450);
  await page.evaluate(() => {
    window.__frames = [];
    let last = performance.now();
    window.__stop = false;
    const loop = (t) => { window.__frames.push(t - last); last = t; if (!window.__stop) requestAnimationFrame(loop); };
    requestAnimationFrame(loop);
  });
  for (let step = 0; step < 40; step++) {
    await page.mouse.wheel(0, step < 20 ? 120 : -120);
    await page.waitForTimeout(50);
  }
  const frames = await page.evaluate(() => { window.__stop = true; return window.__frames.slice(1); });
  result.scroll = { frame_interval_ms: summary(frames) };
} finally {
  await browser.close();
}
writeFileSync(output, JSON.stringify(result, null, 1));
console.log(JSON.stringify(result));
