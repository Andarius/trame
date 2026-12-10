import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const outputDir = process.argv[2];
if (!outputDir) {
  throw new Error("Usage: node ui/build-webview.mjs <output-dir>");
}

await build({
  absWorkingDir: fileURLToPath(new URL(".", import.meta.url)),
  entryPoints: {
    mermaid: "webview-assets/mermaid.js",
    excalidraw: "webview-assets/excalidraw.js",
  },
  outdir: resolve(outputDir),
  bundle: true,
  format: "iife",
  platform: "browser",
  target: "safari16",
  supported: { "inline-script": true },
  minify: true,
  alias: {
    // Mermaid conversion belongs to Excalidraw's editor, which the preview never mounts.
    "@excalidraw/mermaid-to-excalidraw": "./webview-assets/excalidraw-mermaid.js",
  },
  define: {
    "process.env.NODE_ENV": '"production"',
    "import.meta.url": "undefined",
  },
});
