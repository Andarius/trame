import { type Page, test } from "@playwright/test";
import { measure, time } from "./perf";
import { DB, ROWS, pad } from "./volume";

const firstRow = (page: Page) => page.locator("main div.group\\/row input").first();
const firstRowIs = (page: Page, value: string) =>
  page.waitForFunction(
    ([sel, v]) => (document.querySelector(sel) as HTMLInputElement | null)?.value === v,
    ["main div.group\\/row input", value] as const,
  );

test("database opens", async ({ page }) => {
  await measure("udb.open", 3, async () => {
    await page.goto("/?view=database");
    return time(async () => {
      await page.getByRole("button", { name: DB.name }).click();
      await firstRow(page).waitFor();
    });
  });
});

test("sorting and switching views", async ({ page }) => {
  await page.goto("/?view=database");
  await page.getByRole("button", { name: DB.name }).click();
  // unsorted order is the backend's, not insertion order (the seed inserts concurrently)
  const unsorted = await firstRow(page).inputValue();

  // the caret cycles off → asc → desc → off; one sample per step
  const caret = page.locator("main .group").filter({ has: page.getByRole("button", { name: /Name/ }) }).first()
    .getByTitle(/sort by this column|cycle sort/);
  const order = [`item ${pad(0)}`, `item ${pad(ROWS - 1)}`, unsorted];
  await measure("udb.sort", order.length, (step) =>
    time(async () => {
      await caret.click();
      await firstRowIs(page, order[step]);
    }));

  await measure("udb.view-switch", 4, (run) =>
    time(async () => {
      const desc = run % 2 === 0;
      await page.getByRole("button", { name: desc ? DB.views.desc : DB.views.all }).click();
      await firstRowIs(page, desc ? `item ${pad(ROWS - 1)}` : unsorted);
    }));
});
