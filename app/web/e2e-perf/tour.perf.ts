import { type Page, test } from "@playwright/test";
import { report } from "./perf";
import { BIG_PAGE, DB, sessionTitle } from "./volume";

type Ids = { bigPage: string; db: string; card: string; shell: string };
type NavRecord = { kind: string; to: string; settled: number; timedOut: boolean };

// a lap of the views real use moves between (as recorded in the desktop app), driven by URL so any
// UI that routes by URL replays it; each hop is timed by the in-app recorder, as on real data
const LAP: [string, (ids: Ids) => string][] = [
  ["board", () => "/"],
  ["drawer", (ids) => `/?session=${ids.card}&full=0`],
  ["card", (ids) => `/?card=${ids.card}`],
  ["shell", (ids) => `/?view=terminals&term=term:${ids.shell}`],
  ["agents", () => "/?view=terminals&term=all"],
  ["page", (ids) => `/?view=page&page=${ids.bigPage}`],
  ["agents", () => "/?view=terminals&term=all"],
  ["database", (ids) => `/?view=database&db=${ids.db}`],
  ["list", () => "/?view=list"],
  ["agents", () => "/?view=terminals&term=all"],
];
const LAPS = 3;

const navs = (page: Page) =>
  page.evaluate(() =>
    ((window as unknown as { __tramePerf: { records: NavRecord[] } }).__tramePerf.records).filter((r) => r.kind === "nav")
  );

async function go(page: Page, url: string) {
  const before = (await navs(page)).length;
  await page.evaluate((u) => {
    history.pushState(null, "", u);
    dispatchEvent(new PopStateEvent("popstate"));
  }, url);
  await page.waitForFunction((n) => {
    const p = (window as unknown as { __tramePerf: { records: NavRecord[]; busy: () => boolean } }).__tramePerf;
    return !p.busy() && p.records.filter((r) => r.kind === "nav").length > n;
  }, before, { timeout: 20_000 });
  return (await navs(page)).at(-1)!;
}

test("navigation tour over the seeded workspace", async ({ page, request }) => {
  const pages = await (await request.get("/api/pages")).json() as { id: string; title: string }[];
  const dbs = await (await request.get("/api/udb")).json() as { id: string; name: string }[];
  const board = await (await request.get("/api/board")).json() as { sessions: { id: string; title: string }[] };
  const { token } = await (await request.get("/api/term/token")).json() as { token: string };
  const shells = await (await request.get("/api/term", { headers: { "x-trame-term": token } })).json() as { id: string }[];
  const ids = {
    bigPage: pages.find((p) => p.title === BIG_PAGE.title)!.id,
    db: dbs.find((d) => d.name === DB.name)!.id,
    card: board.sessions.find((x) => x.title === sessionTitle(0))!.id,
    shell: shells[0].id,
  };

  await page.goto("/");
  await page.waitForFunction(() => !(window as unknown as { __tramePerf: { busy: () => boolean } }).__tramePerf.busy());
  const hops = new Map<string, number[]>();
  for (let lap = 0; lap < LAPS; lap++) {
    for (let i = 0; i < LAP.length; i++) {
      const [to, url] = LAP[(i + 1) % LAP.length];
      const r = await go(page, url(ids));
      if (r.timedOut) throw new Error(`${LAP[i][0]} → ${to} never settled`);
      const k = `tour.${test.info().project.name}.${LAP[i][0]}→${to}`;
      hops.set(k, [...hops.get(k) ?? [], r.settled]);
    }
  }
  await page.evaluate(() => (window as unknown as { __tramePerf: { flush: () => void } }).__tramePerf.flush());
  for (const [metric, samples] of hops) report(metric, samples);
});
