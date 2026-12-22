// DESCRIPTION: Builds a plugin repo (Cargo.toml, src/main.rs, web/index.ts) into the folder Trame runs it from.
// USAGE: node scripts/package-plugin.ts PLUGIN_DIR [--out DIR] [--install] [--data DIR] [--fast] [--local] [--test]
//   --out      where to write the package (default PLUGIN_DIR/.scratch/package)
//   --install  put it in Trame's data folder and have a running Trame start it; if it cannot, the previous one comes back
//   --data     that data folder (default: the installed app's, $XDG_DATA_HOME/trame)
//   --fast     the plugin's `fast` Cargo profile: seconds to build, slower code
//   --local    build against this checkout's crates/trame-plugin, not the version the plugin locked
//   --test     run the plugin's Rust tests first, built the same way
// EXAMPLES: node scripts/package-plugin.ts ../trame-k8s --install
//           node scripts/package-plugin.ts ../trame-k8s --install --fast --local --data .scratch/dev-local
import { spawnSync } from "node:child_process";
import { chmod, copyFile, cp, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";

const ROOT = resolve(import.meta.dirname, "..");
const WEB = join(ROOT, "app/web");
const LIBRARY = "https://github.com/Andarius/trame";
const exists = (p: string) => stat(p).then(() => true, () => false);

function run(command: string, args: string[], cwd: string, { env = {}, show = false }: { env?: Record<string, string>; show?: boolean } = {}): string {
  const stdio = ["ignore", show ? "inherit" : "pipe", "inherit"] as const;
  const done = spawnSync(command, args, { cwd, env: { ...process.env, ...env }, stdio: [...stdio], encoding: "utf8", maxBuffer: 1 << 28 });
  if (done.error) throw new Error(`${command}: ${done.error.message}`);
  if (done.status !== 0) throw new Error(`${command} ${args.join(" ")} failed`);
  return done.stdout;
}

/** The `plugin` executable, built; Cargo names it in its JSON messages wherever the target folder is. */
async function backend(dir: string, { fast, local, test }: { fast: boolean; local: boolean; test: boolean }): Promise<string> {
  const args = ["--bin", "plugin", "--profile", fast ? "fast" : "release"];
  if (local) args.push("--config", `patch."${LIBRARY}".trame-plugin.path=${JSON.stringify(join(ROOT, "crates/trame-plugin"))}`);
  else args.push("--locked");
  const lock = join(dir, "Cargo.lock");
  const locked = await readFile(lock).catch(() => null);
  try {
    if (test) run("cargo", ["test", ...args], dir, { show: true });
    const messages = run("cargo", ["build", ...args, "--message-format", "json-render-diagnostics"], dir).split("\n").filter(Boolean).map((line) => JSON.parse(line));
    const exe = messages.findLast((m) => m.reason === "compiler-artifact" && m.target.name === "plugin")?.executable;
    if (!exe) throw new Error("Cargo built no `plugin` binary");
    return exe;
  } finally {
    // the override rewrites the lock file: the plugin's own stays as committed
    if (local && locked) await writeFile(lock, locked);
  }
}

/** `plugin.js` and `plugin.css` into `out`: one classic script that registers the plugin's frontend. */
async function frontend(dir: string, out: string) {
  await mkdir(join(WEB, ".package"), { recursive: true });
  // inside the web app, so its imports and Tailwind's resolve there
  const entry = await mkdtemp(join(WEB, ".package/"));
  try {
    await writeFile(join(entry, "entry.ts"), `import "./entry.css";
import plugin from ${JSON.stringify(join(dir, "web/index.ts"))};
const win = globalThis as { __trameRuntimePlugins?: unknown[] };
(win.__trameRuntimePlugins ??= []).push(plugin);
`);
    const css = await readFile(join(WEB, "src/plugins/runtime-entry.css"), "utf8");
    await writeFile(join(entry, "entry.css"), css
      .replace('"../styles.css"', JSON.stringify(join(WEB, "src/styles.css")))
      .replace('@import "./local.gen.css";', `@source ${JSON.stringify(join(dir, "web"))};`));
    run("node", [join(WEB, "node_modules/vite/bin/vite.js"), "build", "--config", "vite.plugins.config.ts", "--logLevel", "warn"], WEB, {
      env: {
        TRAME_PLUGINS_WEB_OUT: join(entry, "out"),
        TRAME_PLUGIN_ENTRY: join(entry, "entry.ts"),
        TRAME_PLUGIN_DIR: dir,
      },
    });
    for (const file of ["plugin.js", "plugin.css"]) {
      if (await exists(join(entry, "out", file))) await copyFile(join(entry, "out", file), join(out, file));
    }
  } finally {
    await rm(entry, { recursive: true, force: true });
  }
}

/** The manifest's id, once it is safe as a folder name: `valid_id` in crates/trame-plugin. */
export function packageId(manifest: { id?: unknown }): string {
  const { id } = manifest;
  if (typeof id !== "string" || id === "web" || !/^[a-z0-9][a-z0-9-]*$/.test(id)) {
    throw new Error(`${JSON.stringify(id)} is not a plugin id: lowercase letters, digits and "-", and not "web"`);
  }
  return id;
}

/** Has the Trame running on `data` start the package it now holds; throws when it cannot. */
async function reload(data: string, id: string): Promise<string> {
  const owner = await readFile(join(data, "port.json"), "utf8").then(JSON.parse, () => null);
  if (!owner?.port) return "Trame is not running: it starts with it";
  const response = await fetch(`http://127.0.0.1:${owner.port}/api/plugins/${id}/reload`, { method: "POST" }).catch(() => null);
  if (!response) return "Trame is not running: it starts with it";
  const body = await response.json().catch(() => ({}));
  if (response.status === 404) return "restart Trame; one too old to run plugins as processes needs an update first";
  if (!response.ok) throw new Error(body.error ?? `HTTP ${response.status}`);
  return "running; reload Trame's page for its frontend";
}

/** Installs the package `from` as `id` and answers what Trame did with it; a package it cannot run is taken back out. */
export async function install(from: string, data: string, id: string): Promise<string> {
  const packages = join(data, "plugins/native");
  // no plugin.json at its top: Trame does not take it for a package
  const staging = join(packages, `.staging-${id}`);
  const [dest, next, previous] = [join(packages, id), join(staging, "next"), join(staging, "previous")];
  await rm(staging, { recursive: true, force: true });
  await mkdir(staging, { recursive: true });
  await cp(from, next, { recursive: true });
  const update = await exists(dest);
  // renames, so Trame never reads half a package
  if (update) await rename(dest, previous);
  await rename(next, dest);
  let outcome: string;
  try {
    outcome = await reload(data, id);
  } catch (error) {
    await rm(dest, { recursive: true, force: true });
    if (update) await rename(previous, dest);
    const back = await reload(data, id).then(() => true, () => false);
    const now = !update ? "nothing was installed" : back ? "the previous version is running again" : "the previous version is back in place, but does not start either";
    throw new Error(`Trame cannot run it: ${(error as Error).message}; ${now}`);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  return outcome;
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      out: { type: "string" },
      data: { type: "string" },
      install: { type: "boolean", default: false },
      fast: { type: "boolean", default: false },
      local: { type: "boolean", default: false },
      test: { type: "boolean", default: false },
    },
  });
  if (positionals.length !== 1) throw new Error("expected a plugin folder (see the header of this file)");
  const dir = resolve(positionals[0]);
  if (!await exists(join(dir, "Cargo.toml"))) throw new Error(`${dir} has no Cargo.toml: it is not a plugin that runs on its own`);

  const out = resolve(values.out ?? join(dir, ".scratch/package"));
  if (await exists(out) && !await exists(join(out, "plugin.json"))) throw new Error(`${out} exists and is not a package`);
  const exe = await backend(dir, values);
  await rm(out, { recursive: true, force: true });
  await mkdir(out, { recursive: true });
  await copyFile(exe, join(out, "plugin"));
  await chmod(join(out, "plugin"), 0o755);
  const manifest = run(join(out, "plugin"), ["--manifest"], dir);
  const id = packageId(JSON.parse(manifest));
  await writeFile(join(out, "plugin.json"), manifest);
  if (await exists(join(dir, "mark-roles.json"))) await copyFile(join(dir, "mark-roles.json"), join(out, "mark-roles.json"));
  if (await exists(join(dir, "web/index.ts"))) await frontend(dir, out);

  console.log(`${id} ${JSON.parse(manifest).version?.[0] ?? ""} (${basename(dir)}): ${out}`);
  if (values.install) {
    const data = resolve(values.data ?? join(process.env.XDG_DATA_HOME || join(homedir(), ".local/share"), "trame"));
    console.log(`installed in ${data}: ${await install(out, data, id)}`);
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  await main().catch((error: Error) => {
    console.error(`package-plugin: ${error.message}`);
    process.exitCode = 1;
  });
}
