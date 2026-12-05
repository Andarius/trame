import { type Page, type Request, test } from "@playwright/test";
import { blockingTime, measure, report, time } from "./perf";
import { AGENTS, agentLine } from "./volume";

// the shown shell has replayed its scrollback (hidden tabs are `invisible`, so never match)
const shellReady = (page: Page) =>
  page.locator(".xterm-rows").filter({ hasText: agentLine(AGENTS.lines) }).first().waitFor();
// the Agents button carries its shell count ("Agents, 30 shells")
const rail = (page: Page, name: string) =>
  page.getByRole("navigation", { name: "Views" }).getByRole("button", { name: new RegExp(`^${name}(,|$)`) });

/** Time from `act` until every /api call it fired within `windowMs` has answered. */
async function apiSettled(page: Page, act: () => Promise<void>, windowMs = 1000): Promise<number> {
  const done: Promise<number>[] = [];
  const t0 = performance.now();
  const track = (r: Request) => {
    if (!new URL(r.url()).pathname.startsWith("/api/") || performance.now() - t0 > windowMs) return;
    done.push(r.response().then(() => performance.now() - t0, () => performance.now() - t0));
  };
  page.on("request", track);
  await act();
  await page.waitForTimeout(Math.max(0, windowMs - (performance.now() - t0)));
  page.off("request", track);
  return Math.max(performance.now() - t0 - windowMs, ...await Promise.all(done));
}

test("returning to Agents with 30 live shells", async ({ page }) => {
  await page.goto("/?view=terminals&term=all");
  await shellReady(page);
  await page.waitForLoadState("networkidle");
  const loaded: number[] = [];
  const blocking: number[] = [];
  await measure("agents.return", 3, async () => {
    await rail(page, "Sessions").click();
    await page.locator(".xterm-rows").first().waitFor({ state: "detached" });
    let painted = 0;
    blocking.push(await blockingTime(page, async () => {
      loaded.push(await apiSettled(page, async () => {
        painted = await time(async () => {
          await rail(page, "Agents").click();
          await shellReady(page);
        });
      }));
    }, 500));
    return painted;
  });
  // the Recent list's transcript scan and the requests queued behind it
  report("agents.return-loaded", loaded);
  report("agents.return-blocking", blocking);
});
