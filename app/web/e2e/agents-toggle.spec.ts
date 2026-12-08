import { expect, test } from "@playwright/test";

test("ctrl+` in the Agents view goes back to the card you came from", async ({ page, request }) => {
  const id = crypto.randomUUID();
  expect((await request.post("/api/sessions", { data: { id, title: `Toggle card ${id}`, no_event: true } })).ok()).toBeTruthy();

  await page.goto(`/?card=${id}`);
  await expect(page).toHaveURL(new RegExp(`card=${id}`));
  await page.getByRole("navigation", { name: "Views" }).getByRole("button", { name: "Agents" }).click();
  await expect(page).toHaveURL(/view=terminals/);

  await page.keyboard.press("Control+Backquote");
  await expect(page).toHaveURL(new RegExp(`card=${id}`));
  await expect(page).not.toHaveURL(/view=terminals/);
});
