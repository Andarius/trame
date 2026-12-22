// Builds the locally composed plugins' frontend (plugins.local.json) as one classic script the
// native app loads at runtime (`just plugins-install`); React and @trame/web-api stay external
// and resolve to window.__trame, set by src/plugins/runtime.ts. scripts/package-plugin.ts builds
// one plugin's own script with it (TRAME_PLUGIN_ENTRY, TRAME_PLUGIN_DIR).
import { resolve } from "node:path";
import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

const entry = process.env.TRAME_PLUGIN_ENTRY ?? resolve("src/plugins/runtime-entry.ts");
const name = process.env.TRAME_PLUGIN_ENTRY ? "plugin" : "plugins";
const pluginDir = process.env.TRAME_PLUGIN_DIR;

// a packaged plugin's d3 and friends are the web app's, without a node_modules of its own
const webPackages: Plugin = {
  name: "web-packages",
  enforce: "pre",
  resolveId(source, importer) {
    if (!pluginDir || !importer?.startsWith(`${pluginDir}/`) || /^[./]/.test(source)) return null;
    return this.resolve(source, entry, { skipSelf: true });
  },
};

export default defineConfig({
  plugins: [webPackages, react(), tailwindcss()],
  define: { "process.env.NODE_ENV": JSON.stringify("production") },
  build: {
    outDir: process.env.TRAME_PLUGINS_WEB_OUT ?? "dist-plugins",
    emptyOutDir: true,
    lib: {
      entry,
      formats: ["iife"],
      name: "__tramePluginsBundle",
      fileName: () => `${name}.js`,
    },
    rollupOptions: {
      external: ["react", "react/jsx-runtime", "@trame/web-api"],
      output: {
        assetFileNames: `${name}.[ext]`,
        globals: {
          react: "__trame.React",
          "react/jsx-runtime": "__trame.jsxRuntime",
          "@trame/web-api": "__trame.webApi",
        },
      },
    },
  },
});
