import { fileURLToPath } from "node:url";
import { readFile } from "node:fs/promises";

const lucideDirectory = fileURLToPath(new URL("../../node_modules/lucide-react/dist/esm/", import.meta.url));

export const nativeLucide = {
  name: "gpui-lucide",
  setup(build) {
    build.onResolve({ filter: /^lucide-react$/ }, () => ({
      path: lucideDirectory + "lucide-react.js",
    }));
    build.onResolve({ filter: /^\.\/Icon\.js$/ }, ({ importer }) => {
      if (importer.startsWith(lucideDirectory)) {
        return { path: fileURLToPath(new URL("./lucide.tsx", import.meta.url)) };
      }
    });
    build.onLoad({ filter: /[/\\]icons[/\\].*\.js$/ }, async ({ path }) => {
      if (path.startsWith(lucideDirectory)) {
        const source = await readFile(path, "utf8");
        return { contents: source.replace("= createLucideIcon(", "= /* @__PURE__ */ createLucideIcon(") };
      }
    });
  },
};
