import type { FrontendPlugin, PluginBlock } from "./types";

export class PluginRegistry {
  readonly plugins: FrontendPlugin[] = [];
  readonly failures = new Map<string, string>();

  constructor(private version: number, private capabilities: readonly string[]) {}

  register(entries: unknown[], source: string) {
    for (const entry of entries) {
      let label = source;
      try {
        const plugin = { ...entry as FrontendPlugin };
        const { id } = plugin;
        if (typeof id !== "string" || !id.trim()) throw new Error("A plugin registered without an id");
        if (this.find(id)) continue;
        label = id;
        const { requires, blocks } = plugin;
        if (blocks !== undefined && (!Array.isArray(blocks) || blocks.some((block) =>
          !block || typeof block.type !== "string" || !block.View || typeof block.create !== "function"
        ))) throw new Error("Invalid block registration");
        if (plugin.metadataMarks !== undefined && !Array.isArray(plugin.metadataMarks))
          throw new Error("Invalid metadata marks");
        let reason: string | undefined;
        if (requires !== undefined) {
          if (!requires || typeof requires !== "object" ||
            (requires.capabilities !== undefined && !Array.isArray(requires.capabilities))) {
            throw new Error("Invalid host requirements");
          }
          const missing = (requires.capabilities ?? []).filter((cap) => !this.capabilities.includes(cap));
          if (requires.version !== undefined && requires.version !== this.version) missing.unshift(`host API v${requires.version}`);
          if (missing.length) reason = `Requires ${missing.join(", ")}`;
        }
        this.plugins.push(plugin);
        if (reason) this.failures.set(id, reason);
        else this.failures.delete(id);
      } catch (error) {
        this.failures.set(label, String(error));
      }
    }
  }

  find(id: string) { return this.plugins.find((p) => p.id === id); }

  blockOf(type: string): (PluginBlock & { plugin: string }) | undefined {
    let unavailable: (PluginBlock & { plugin: string }) | undefined;
    for (const p of this.plugins) {
      const block = p.blocks?.find((b) => b.type === type);
      if (!block) continue;
      const owned = { ...block, plugin: p.id };
      if (!this.failures.has(p.id)) return owned;
      unavailable ??= owned;
    }
    return unavailable;
  }
}

type ScriptGlobals = { __trameRuntimePlugins?: unknown[] };

export function evaluateBundle(
  registry: PluginRegistry, globals: ScriptGlobals, name: string, code: string,
  evaluate: (name: string, code: string) => void,
) {
  const previous = globals.__trameRuntimePlugins ?? [];
  globals.__trameRuntimePlugins = [...previous];
  try {
    evaluate(name, code);
    if (!Array.isArray(globals.__trameRuntimePlugins)) throw new Error("Expected an array of frontend plugins");
    const prior = new Set(previous);
    const added = globals.__trameRuntimePlugins.filter((p) => !prior.has(p));
    registry.register(added, name);
    globals.__trameRuntimePlugins = [...previous, ...added];
  } catch (error) {
    globals.__trameRuntimePlugins = previous;
    registry.failures.set(name, String(error));
  }
}
