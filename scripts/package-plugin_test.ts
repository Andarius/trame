import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { install, packageId } from "./package-plugin.ts";

test("a package's id is one safe folder name", () => {
  for (const id of ["k8s", "notebook-cells"]) assert.equal(packageId({ id }), id);
  for (const id of ["", ".", "..", "a/b", "../k8s", "-k8s", "K8s", "web", undefined, 3]) {
    assert.throws(() => packageId({ id }), /is not a plugin id/, String(id));
  }
});

/** A data folder with other plugins installed, and a Trame that runs only the packages `runs` accepts. */
async function trame(installed: string | null, runs: (version: string) => boolean) {
  const data = await mkdtemp(join(tmpdir(), "package-plugin-"));
  const from = join(data, "built");
  const packages = join(data, "plugins/native");
  for (const [dir, version] of [[from, "2"], [join(packages, "other"), "1"], [join(packages, "k8s"), installed]] as const) {
    if (version === null) continue;
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "plugin.json"), version);
  }
  const seen: (string | null)[] = [];
  const server = createServer(async (_req, res) => {
    const version = await readFile(join(packages, "k8s/plugin.json"), "utf8").catch(() => null);
    seen.push(version);
    const ok = version === null || runs(version);
    res.writeHead(ok ? 200 : 502, { "content-type": "application/json" }).end(JSON.stringify(ok ? {} : { error: "exit status: 3" }));
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  await writeFile(join(data, "port.json"), JSON.stringify(server.address()));
  const close = async () => {
    server.close();
    await rm(data, { recursive: true, force: true });
  };
  return { data, from, packages, seen, close };
}

for (const { name, installed, runs, error, seen, left } of [
  { name: "an update that runs replaces the package", installed: "1", runs: () => true, error: null, seen: ["2"], left: "2" },
  { name: "an update that does not run is undone", installed: "1", runs: (v: string) => v === "1", error: /exit status: 3; the previous version is running again/, seen: ["2", "1"], left: "1" },
  { name: "an update and a previous version that do not run", installed: "1", runs: () => false, error: /back in place, but does not start either/, seen: ["2", "1"], left: "1" },
  { name: "a first install that does not run leaves nothing", installed: null, runs: () => false, error: /exit status: 3; nothing was installed/, seen: ["2", null], left: null },
]) {
  test(name, async () => {
    const t = await trame(installed, runs);
    try {
      const done = install(t.from, t.data, "k8s");
      if (error) await assert.rejects(done, error);
      else assert.match(await done, /^running/);
      assert.deepEqual(t.seen, seen);
      assert.equal(await readFile(join(t.packages, "k8s/plugin.json"), "utf8").catch(() => null), left);
      assert.deepEqual((await readdir(t.packages)).sort(), left === null ? ["other"] : ["k8s", "other"]);
    } finally {
      await t.close();
    }
  });
}
