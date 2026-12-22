import React from "react";
import * as jsxRuntime from "./jsx-runtime";
import * as webApi from "./web-api";
import { registry } from "./index";
import { evaluateBundle } from "./registry";
import { getPlugins } from "../api";
import { nativeForces } from "../force/native";

declare global {
  var hostEvalScript: (name: string, code: string) => void;
  var __trame: { React: typeof React; jsxRuntime: typeof jsxRuntime; webApi: typeof webApi };
  var __trameRuntimePlugins: unknown[] | undefined;
  var __trameBakedPlugins: (() => void) | undefined;
  var __trameGpuiForce: typeof nativeForces | undefined;
}

async function loadBundle(path: string, id?: string) {
  try {
    const response = await fetch(path);
    if (!id && response.status === 404) return;
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    // as a browser keeps it, a function's text for plugins that stringify one
    evaluateBundle(registry, globalThis, path, `"show source";\n${await response.text()}`, hostEvalScript);
  } catch (error) {
    registry.failures.set(path, String(error));
  }
  const error = registry.failures.get(path);
  if (id && error) {
    registry.failures.delete(path);
    registry.failures.set(id, error);
  }
}

export async function loadRuntimePlugins() {
  globalThis.__trame = { React, jsxRuntime, webApi };
  // native d3-force ticks for plugins that lay graphs out (the k8s patch uses them when present)
  if (typeof globalThis.__trameForceTicks === "function") globalThis.__trameGpuiForce = nativeForces;
  // composed into this build: registered before the served bundle, so its ids win
  const baked = globalThis.__trameBakedPlugins;
  if (typeof baked === "function") evaluateBundle(registry, globalThis, "plugins.js (built in)", "", () => baked());
  const manifests = await getPlugins().catch((error) => {
    registry.failures.set("/api/plugins", String(error));
    return [];
  });
  if (Array.isArray(manifests)) {
    for (const p of manifests) {
      if (p?.web === true && typeof p.id === "string" && p.id) await loadBundle(`/api/plugins/web/wasm/${encodeURIComponent(p.id)}.js`, p.id);
    }
  }
  // last: an old install's bundle may still hold a plugin that is now a package
  await loadBundle("/api/plugins/web/plugins.js");
}
