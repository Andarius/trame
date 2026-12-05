import { test } from "@playwright/test";
import { inputLatency, measure, p95, report, time } from "./perf";
import { SESSIONS, sessionTitle } from "./volume";

// an active card (index ≡ 0 mod 4), so collapsed or capped Done columns don't hide it
const CARD = sessionTitle(SESSIONS - 4);

test("board and list load at volume", async ({ page }) => {
  for (const [metric, view] of [["board.load", "board"], ["list.load", "list"]]) {
    await measure(metric, 3, () =>
      time(async () => {
        await page.goto(`/?view=${view}`, { waitUntil: "commit" });
        await page.getByText(CARD, { exact: true }).first().waitFor();
      }));
  }
});

test("session drawer opens", async ({ page }) => {
  await page.goto("/?view=board");
  await measure("drawer.open", 5, async (run) => {
    const card = page.getByText(sessionTitle(SESSIONS - 4 * (run + 1)), { exact: true }).first();
    const elapsed = await time(async () => {
      await card.click();
      await page.getByText("SESSION", { exact: true }).waitFor();
    });
    await page.keyboard.press("Escape");
    await page.getByText("SESSION", { exact: true }).waitFor({ state: "hidden" });
    return elapsed;
  });
});

test("quick find stays responsive", async ({ page }) => {
  await page.goto("/?view=board");
  await page.getByText(CARD, { exact: true }).first().waitFor();
  const input = page.getByPlaceholder("Search terminals, sessions, pages, projects…");
  const query = sessionTitle(SESSIONS - 3);
  const keys: number[] = [];
  await measure("quickfind.results", 3, async () => {
    await page.keyboard.press("Control+p");
    await input.waitFor();
    keys.push(...await inputLatency(page, query.length, () => input.pressSequentially(query, { delay: 40 })));
    // the board card behind the palette is a div[role=button]; results are real <button>s
    const elapsed = await time(() => page.locator("button").filter({ hasText: query }).first().waitFor());
    await page.keyboard.press("Control+p");
    await input.waitFor({ state: "hidden" });
    return elapsed;
  });
  report("quickfind.keystroke-p95", [p95(keys)]);
});
