import { useEffect, useState } from "react";
import { getPluginUpdates, openInBrowser, setPluginEnabled, type PluginManifest, type PluginUpdate } from "../api";
import { registry } from "./index";
import { NeedsWeb, PluginSlot } from "./PluginSlot";
import { Prose } from "../ui/ui";

const HINT = "stored per-machine in settings.json (not synced) · tokens never leave this device";

const row = "flex shrink-0 flex-row items-center gap-2.5 rounded-lg border border-line bg-panel px-3 py-2.5";

function Toggle({ plugin, changed }: { plugin: PluginManifest; changed: (id: string, on: boolean) => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function toggle() {
    setBusy(true);
    setError("");
    try {
      const response = await setPluginEnabled(plugin.id, !plugin.enabled);
      if (!response.ok) {
        const body: { error?: string } | null = await response.json().catch(() => null);
        throw new Error(body?.error ?? `HTTP ${response.status}`);
      }
      changed(plugin.id, !plugin.enabled);
    } catch (e) { setError(String(e)); }
    finally { setBusy(false); }
  }
  return <>
    {error && <span className="text-xs text-blocked">{error}</span>}
    <button id={`toggle-plugin-${plugin.id}`} role="switch" aria-checked={plugin.enabled}
      aria-label={`${plugin.enabled ? "Disable" : "Enable"} ${plugin.label}`} disabled={busy} onClick={toggle}
      className={`relative h-[18px] w-8 shrink-0 rounded-full ${plugin.enabled ? "bg-copper" : "bg-chipline"}`}>
      <div className={`absolute top-0.5 h-3.5 w-3.5 rounded-full ${plugin.enabled ? "left-4 bg-copper-ink" : "left-0.5 bg-ink-soft"}`} />
    </button>
  </>;
}

export function PluginsPage({ id, plugins, onOpen, changed }: {
  id?: string; plugins: PluginManifest[]; onOpen: (id: string) => void;
  changed: (id: string, on: boolean) => void;
}) {
  const [updates, setUpdates] = useState<PluginUpdate[]>([]);
  const [error, setError] = useState("");
  useEffect(() => {
    let active = true;
    getPluginUpdates().then((u) => { if (active && Array.isArray(u)) setUpdates(u.filter((p) => p.available)); }).catch(() => {});
    return () => { active = false; };
  }, []);
  const cur = plugins.find((p) => p.id === id);
  const update = updates.find((p) => p.id === id);
  const Settings = id ? registry.find(id)?.Settings : undefined;
  // the plugin's settings sit in a block, outside the flex column: their height is their own, not a measured basis
  const slot = id && cur && !cur.error;
  return <div id="plugins-page" className="min-h-0 flex-1 overflow-y-auto px-6 py-8">
    <div className="mx-auto w-full max-w-[712px]">
    <div className="flex flex-col gap-2">
      {id ? <>
        {cur ? cur.error ? <>
          <span className="text-[14px] font-semibold">{cur.label}</span>
          <span className="whitespace-pre-wrap text-xs text-blocked">Failed to load: {cur.error}</span>
          <Prose className="text-[11.5px] text-ink-muted">Fix or remove the package folder under `plugins/native/` or `plugins/wasm/`, then restart Trame.</Prose>
        </> : <>
          <div className="flex flex-row items-center gap-2.5">
            <span className="text-[13px] text-copper">{cur.glyph}</span>
            <span className="text-[14px] font-semibold">{cur.label}</span>
            {cur.version && <span className="text-[10.5px] text-ink-muted">v{cur.version}</span>}
            <span className="min-w-0 flex-1 truncate text-[11.5px] text-ink-muted">{cur.description}</span>
            <span className="text-[10px] font-medium tracking-[0.4px] text-ink-muted">ENABLED</span>
            <Toggle plugin={cur} changed={changed} />
          </div>
          {update && <div className="flex flex-col gap-1 rounded-lg border border-copper/40 bg-copper/10 px-3 py-2 text-xs">
            <div className="flex flex-row items-center gap-2">
              <span className="font-medium text-ink">Update available: v{update.current} → v{update.latest}</span>
              <span className="flex-1" />
              {update.releaseUrl && <button type="button" className="text-[11.5px] text-copper hover:underline" onClick={() => {
                void openInBrowser(update.releaseUrl!).then((response) => {
                  if (!response.ok) throw new Error(`HTTP ${response.status}`);
                }).catch((error) => setError(String(error)));
              }}>Release notes ↗</button>}
            </div>
            <Prose className="text-[11.5px] text-ink-muted">{cur.process
              ? "To install: `git pull`, then `just install` in the plugin's checkout."
              : "To install: `git pull` in the plugin's checkout, run `just plugins-install` in Trame's, then restart Trame."}</Prose>
          </div>}
          {cur.hosts && <span className="text-[11.5px] text-ink-muted">WebAssembly plugin · reaches {cur.hosts.length ? cur.hosts.join(", ") : "no network"}</span>}
          {error && <span className="text-xs text-blocked">{error}</span>}
          <div className="h-px shrink-0 bg-line" />
        </> : <span className="text-xs text-ink-muted">No plugin “{id}”.</span>}
      </> : <>
        <div className="flex flex-row items-center gap-2">
          <span className="text-[14px] font-semibold">Plugins</span>
          <span className="text-[10.5px] text-ink-muted/70">{plugins.filter((p) => p.enabled).length} of {plugins.filter((p) => !p.error).length} enabled</span>
        </div>
        {plugins.length === 0 && <span className="text-xs text-ink-muted">No plugins.</span>}
        {plugins.map((p) => <div className={row} key={p.id}>
          <button id={`plugin-settings-${p.id}`} className="flex min-w-0 flex-1 flex-row items-center gap-2.5 hover:text-copper" onClick={() => onOpen(p.id)}>
            <span className="text-sm text-copper">{p.glyph}</span>
            <span className="text-[13px] font-medium">{p.label}</span>
            {p.version && <span className="text-[11px] text-ink-muted">v{p.version}</span>}
            {updates.some((u) => u.id === p.id) && <span className="text-[10.5px] font-semibold text-copper">↑</span>}
            <span className={`min-w-0 flex-1 truncate text-[11.5px] ${p.error ? "text-blocked" : "text-ink-muted"}`}>{p.error ? `failed to load: ${p.error}` : p.description}</span>
          </button>
          {!p.error && <Toggle plugin={p} changed={changed} />}
        </div>)}
        {[...registry.failures].map(([key, reason]) => <NeedsWeb key={key} id={key} reason={reason} />)}
      </>}
    </div>
    {slot && <div className="mt-2"><PluginSlot key={id} id={id}>{Settings ? <Settings /> : <span className="text-xs text-ink-muted">Nothing to configure.</span>}</PluginSlot></div>}
    <div className="mt-3 text-[10.5px] text-ink-muted/85">{HINT}</div>
    </div>
  </div>;
}
