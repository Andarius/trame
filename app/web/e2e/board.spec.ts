import { expect, test } from "@playwright/test";

// Serialized flow against one fresh backend: create → drawer edit → move → views.
test.describe.configure({ mode: "serial" });

test("board renders the empty shell", async ({ page }) => {
  await page.goto("/");
  await expect(page.getByText("Trame", { exact: true })).toBeVisible();
  // an empty board greets first; the demo button needs the desktop app
  await expect(page.getByText("Welcome to Trame")).toBeVisible();
  await expect(page.getByRole("button", { name: /Import your Claude Code/ })).toBeVisible();
  await expect(page.getByRole("button", { name: /Explore a demo workspace/ })).toHaveCount(0);
  await page.getByRole("button", { name: "Skip", exact: true }).click();
  for (const col of ["Active", "Paused", "Blocked", "Done"]) {
    await expect(page.getByText(col, { exact: true })).toBeVisible();
  }
  // the sync status is the rail dot's tooltip
  await expect(page.getByRole("tooltip").filter({ hasText: "Local only" })).toContainText("e2e");
});

test("create a session via the modal", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: /New session/ }).click();
  await page.getByPlaceholder("repo — short topic").fill("e2e — first session");
  await page.getByPlaceholder("next step (imperative, one line)").fill("verify it lands in Active");
  await page.getByRole("button", { name: /Create session/ }).click();
  await expect(page.getByText("e2e — first session")).toBeVisible();
  await expect(page.getByText("→ verify it lands in Active")).toBeVisible();
});

test("compact mode shows one line per card and survives a reload", async ({ page }) => {
  await page.goto("/");
  const display = page.getByRole("button", { name: /^Display/ });
  const compact = page.getByRole("switch", { name: /^Compact/ });
  await display.click();
  await compact.click();
  await expect(page.getByText("e2e — first session")).toBeVisible();
  await expect(page.getByText("→ verify it lands in Active")).toHaveCount(0);
  await page.reload();
  await display.click();
  await expect(compact).toHaveAttribute("aria-checked", "true");
  await compact.click(); // back to full cards for the tests below
  await expect(page.getByText("→ verify it lands in Active")).toBeVisible();
});

test("drawer opens on card click and moves the session", async ({ page }) => {
  await page.goto("/");
  await page.getByText("e2e — first session").click();
  await expect(page.getByText("SESSION", { exact: true })).toBeVisible();
  // the status dropdown auto-commits on pick
  const status = page.getByRole("group", { name: "Status" });
  await status.getByRole("button").first().click();
  await status.getByRole("button", { name: "Paused" }).click();
  await page.keyboard.press("Escape");
  // card refetches into the Paused column
  await expect(page.getByText("e2e — first session")).toBeVisible();
});

test("worklog entry can be added from the drawer", async ({ page }) => {
  await page.goto("/");
  await page.getByText("e2e — first session").click();
  const log = page.getByPlaceholder(/what happened/);
  await log.fill("did the e2e thing");
  await log.press("Enter");
  await expect(page.getByText("did the e2e thing")).toBeVisible();
});

test("list view shows the session", async ({ page }) => {
  await page.goto("/?view=list");
  await expect(page.getByText("SESSION", { exact: true })).toBeVisible();
  await expect(page.getByText("e2e — first session")).toBeVisible();
});

test("a project can be created from the sidebar", async ({ page }) => {
  await page.goto("/");
  await page.getByRole("button", { name: /New project/ }).click();
  // New project creates an empty top-level Project page and opens it — name it via the title field
  await page.getByPlaceholder("Untitled").fill("E2E Project");
  await page.getByPlaceholder("Untitled").blur();
  // it appears in the sidebar PROJECTS tree
  await expect(page.locator("aside div.group").getByRole("button", { name: /E2E Project/ })).toBeVisible();
});

test("group by Story renders swimlanes; the control reflects the choice", async ({ page }) => {
  await page.goto("/?view=board&group=story");
  // the Display menu's segmented control shows the active dimension
  await page.getByRole("button", { name: /^Display/ }).click();
  await expect(page.getByRole("button", { name: "User story", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByText("— No story")).toBeVisible();
});

test("the Group menu switches to Project grouping", async ({ page }) => {
  await page.goto("/?view=board");
  await page.getByRole("button", { name: /^Display/ }).click();
  const project = page.getByRole("button", { name: "Project", exact: true });
  await project.click();
  // now grouped by Project — the control and the catch-all lane both say Project
  await expect(project).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByText("— No project")).toBeVisible();
});

test("a Project page creates a Story child via New story", async ({ page }) => {
  await page.goto("/");
  await page.locator("aside div.group").getByRole("button", { name: /E2E Project/ }).click();
  await page.getByRole("button", { name: /New story/ }).click();
  // wait for the NEW page's view before typing — the parent's title field shares the
  // placeholder, so filling too early renames the parent instead (a real race)
  await expect(page.getByPlaceholder("Untitled")).toHaveValue("");
  await page.getByPlaceholder("Untitled").fill("E2E Story");
  await page.keyboard.press("Enter");
  // it nests under the project as a Story (◇), reachable in the sidebar tree
  const node = page.locator("aside div.group").getByRole("button", { name: /E2E Story/ }).first();
  await expect(node).toBeVisible();
  await expect(node.locator('[data-glyph="◇"]')).toBeVisible();
});

test("a Project's color swatch tints its sidebar glyph", async ({ page }) => {
  await page.goto("/");
  await page.locator("aside div.group").getByRole("button", { name: /E2E Project/ }).first().click();
  await page.getByTitle("project color").click();
  // pick a specific palette color (red) and confirm it lands on the sidebar glyph
  await page.locator('button[style*="rgb(224, 108, 117)"], button[style*="#e06c75"]').first().click();
  const glyph = page.locator("aside div.group").getByRole("button", { name: /E2E Project/ }).first().locator("span").first();
  await expect(glyph).toHaveCSS("color", "rgb(224, 108, 117)");
});

test("the DATABASES section header is always visible", async ({ page }) => {
  await page.goto("/");
  // even with no databases, the header + New database chip live under their own section
  await expect(page.locator("aside").getByText("DATABASES", { exact: true })).toBeVisible();
  await expect(page.locator("aside").getByRole("button", { name: /New database/ })).toBeVisible();
});
