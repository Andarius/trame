import { PluginRegistry, evaluateBundle } from "./registry";

export function testPluginScripts() {
  const registry = new PluginRegistry(1, ["panel"]);
  const previous = globalThis.__trameRuntimePlugins;
  globalThis.__trameRuntimePlugins = [];
  function load(name: string, code: string) {
    evaluateBundle(registry, globalThis, name, code, hostEvalScript);
  }
  try {
    load("first.js", 'window.__trameRuntimePlugins.push({id:"first"})');
    load("broken.js", 'window.__trameRuntimePlugins.push({id:"partial"}); throw Error("broken frontend")');
    load("invalid.js", "var = ");
    load("last.js", 'window.__trameRuntimePlugins.push({id:"first"}, {id:"last", requires:{capabilities:["dom"]}})');
    if (registry.plugins.map((p) => p.id).join(",") !== "first,last" ||
        !registry.failures.get("broken.js")?.includes("broken frontend") ||
        !registry.failures.has("invalid.js") || !registry.failures.get("last")?.includes("dom") ||
        globalThis.__trameRuntimePlugins.some((p) => (p as { id: string }).id === "partial"))
      throw new Error("Hermes plugin script isolation failed");
  } finally { globalThis.__trameRuntimePlugins = previous; }
}
