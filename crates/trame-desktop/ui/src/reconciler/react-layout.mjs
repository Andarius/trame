// App layout effects run once GPUI has published the committed nodes' bounds.
export const nativeLayoutEffects = {
  name: "gpui-layout-effects",
  setup(build) {
    build.onResolve({ filter: /^@trame\/host\/jsx-runtime$/ }, () => ({
      path: new URL("./jsx-runtime.ts", import.meta.url).pathname,
    }));
    build.onResolve({ filter: /^react-dom$/ }, () => ({
      path: new URL("./portal.ts", import.meta.url).pathname,
    }));
    build.onResolve({ filter: /^react$/ }, ({ importer }) => {
      if (importer.includes("/src/") && !importer.endsWith("/layout.ts") && !importer.endsWith("/react.mjs")) {
        return { path: new URL("./react.mjs", import.meta.url).pathname };
      }
    });
  },
};
