import { PluginRegistry } from "./registry";
import { capabilities, version } from "./web-api";
import { NotebookPanel, NotebookSettingsView } from "./notebook";

export type * from "./types";

export const registry = new PluginRegistry(version, capabilities);
registry.register([{ id: "notebook", Panel: NotebookPanel, Settings: NotebookSettingsView }], "notebook");

export const FRONTEND_PLUGINS = registry.plugins;
export const blockOf = (type: string) => registry.blockOf(type);
export const pluginBlocks = () => FRONTEND_PLUGINS.filter((p) => !registry.failures.has(p.id))
  .flatMap((p) => (p.blocks ?? []).map((b) => ({ ...b, plugin: p.id })));
export const isMetadataMark = (key: string) => FRONTEND_PLUGINS.some((p) =>
  !registry.failures.has(p.id) && p.metadataMarks?.includes(key));
