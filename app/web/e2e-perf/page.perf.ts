import { type APIRequestContext, test } from "@playwright/test";
import { inputLatency, measure, p95, report, time } from "./perf";
import { BIG_PAGE } from "./volume";

const bigPageUrl = async (request: APIRequestContext) => {
  const pages = await (await request.get("/api/pages")).json() as { id: string; title: string }[];
  return `/?view=page&page=${pages.find((p) => p.title === BIG_PAGE.title)!.id}`;
};
const LAST = BIG_PAGE.text(BIG_PAGE.blocks - 1);

test("big page opens", async ({ page, request }) => {
  const url = await bigPageUrl(request);
  await measure("page.load", 3, () =>
    time(async () => {
      await page.goto(url, { waitUntil: "commit" });
      await page.getByText(LAST, { exact: true }).first().waitFor();
    }));
});

test("typing and Enter in the big page stay responsive", async ({ page, request }) => {
  await page.goto(await bigPageUrl(request));
  // a paragraph mid-page (not a heading or todo index), so edits re-render blocks on both sides
  const mid = BIG_PAGE.text(1003);
  await page.getByRole("paragraph").filter({ hasText: mid }).click();
  const editor = page.locator("textarea:focus");
  await editor.waitFor();
  await editor.press("End");

  const text = " and some more words typed at a normal pace";
  report("page.keystroke-p95", [p95(await inputLatency(page, text.length, () => editor.pressSequentially(text, { delay: 40 })))]);

  const enters = 10;
  report("page.enter-p95", [p95(await inputLatency(page, enters, async () => {
    for (let i = 0; i < enters; i++) {
      await page.keyboard.press("Enter");
      await page.keyboard.type(`split ${i}`, { delay: 40 });
    }
  }))]);
});
