import { expect, test } from "@playwright/test";

// saves its ticks through window.trame.storage, which the Trame window relays to the backend
const CHECKLIST = `<!doctype html><html><head><title>c</title></head><body>
<label><input type="checkbox" id="docs"> Ship the docs</label>
<script>
const box = document.getElementById("docs");
trame.storage.get("done").then((v) => { box.checked = !!(v && v.docs); document.body.dataset.ready = "1"; });
box.onchange = () => trame.storage.set("done", { docs: box.checked });
</script></body></html>`;

test("an artifact saves through the bridge, keeps its versions and restores one", async ({ page, request }) => {
  const created = await request.post("/api/artifacts", { data: { title: "e2e checklist", html: CHECKLIST } });
  const { id } = (await created.json()) as { id: string };
  await request.post(`/api/artifacts/${id}`, { data: { html: CHECKLIST.replace("Ship the docs", "Ship the guide"), note: "renamed" } });

  await page.goto(`/?view=artifacts&artifact=${id}`);
  await expect(page.getByRole("navigation", { name: "Artifacts" }).getByText("e2e checklist")).toBeVisible();
  const app = page.frameLocator("iframe[title='e2e checklist']");
  await expect(app.locator("body[data-ready]")).toBeAttached();
  await app.getByLabel("Ship the guide").check();
  await expect.poll(async () => (await (await request.get(`/api/artifacts/${id}/state`)).json())).toEqual({ done: { docs: true } });

  // the state belongs to the artifact: an older version reads it too
  await page.getByRole("button", { name: /^v2/ }).click();
  await page.getByRole("menuitemradio", { name: /^v1/ }).click();
  await expect(app.getByLabel("Ship the docs")).toBeChecked();
  await page.getByRole("button", { name: "Restore this version" }).click();
  await expect(page.getByRole("button", { name: /^v3/ })).toBeVisible();
  const versions = (await (await request.get(`/api/artifacts/${id}`)).json()) as { versions: { version: number; note: string }[] };
  expect(versions.versions[0]).toMatchObject({ version: 3, note: "Restored v1" });

  await request.post(`/api/artifacts/${id}/delete`);
});
