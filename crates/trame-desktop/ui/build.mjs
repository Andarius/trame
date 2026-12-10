import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build, transform } from "esbuild";
import { nativeLayoutEffects } from "./src/reconciler/react-layout.mjs";
import { nativeLucide } from "./src/components/lucide-build.mjs";

const outputPath = process.argv[2];
if (!outputPath) {
  throw new Error("Usage: node ui/build.mjs <output-path>");
}

let host = await readFile(new URL("../native/host.js", import.meta.url), "utf8");
// a composed plugins frontend (scripts/compose-plugins.sh), compiled in as a function the loader calls
const plugins = process.env.TRAME_DESKTOP_PLUGINS_BUNDLE;
if (plugins) {
  const { code } = await transform(await readFile(plugins, "utf8"), { loader: "js", target: "es2019", charset: "utf8" });
  // "show source": plugins that stringify a function (a script for a webview) get its text, not Hermes bytecode
  host += `\nglobalThis.__trameBakedPlugins = function () {\n"show source";\n${code}\n};\n`;
}
await build({
  entryPoints: [fileURLToPath(new URL("./src/native.tsx", import.meta.url))],
  outfile: resolve(outputPath),
  bundle: true,
  format: "iife",
  platform: "neutral",
  mainFields: ["main"],
  target: "es2019",
  jsx: "automatic",
  jsxImportSource: "@trame/host",
  loader: { ".png": "dataurl" },
  minify: true,
  plugins: [nativeLayoutEffects, nativeLucide],
  banner: { js: host },
  define: { "process.env.NODE_ENV": '"production"', __BUILD_TIME__: JSON.stringify(new Date().toISOString()) },
});
