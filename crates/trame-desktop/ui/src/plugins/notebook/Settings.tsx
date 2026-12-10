// Adapted from Trame app/web/src/plugins/notebook/Settings.tsx at v0.37.0 (licenses/trame-MIT.txt).
// Notebook settings: the command that starts JupyterLab and the folder it starts in.
import { useEffect, useState } from "react";
import { FIELD_LABEL } from "../web-api-controls";
import { getSettings, saveSettings, type NotebookSettings } from "./api";

const field =
  "w-full rounded-md border border-line bg-panel px-2.5 py-1.5 font-mono text-[12px] text-ink outline-none focus:border-chipline";

export function NotebookSettingsView() {
  const [settings, setSettings] = useState<NotebookSettings | null>(null);
  const [command, setCommand] = useState("");
  const [rootDir, setRootDir] = useState("");
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    getSettings().then((v) => {
      setSettings(v);
      setCommand(v.command);
      setRootDir(v.rootDir);
    }).catch(() => {});
  }, []);

  if (!settings) return null;
  const dirty = command !== settings.command || rootDir !== settings.rootDir;
  const save = () =>
    saveSettings(command, rootDir).then((s) => {
      setSettings(s);
      setSaved(true);
      setTimeout(() => setSaved(false), 1500);
    });

  return (
    <div id="notebook-settings" className="flex flex-col gap-3">
      <div className="flex flex-col gap-1">
        <span className={FIELD_LABEL}>START COMMAND</span>
        <input id="notebook-settings-command" className={field} value={command} placeholder={settings.defaultCommand}
          aria-label="Notebook start command" onChange={(e) => setCommand(e.target.value)} spellCheck={false} />
        <div className="flex flex-row flex-wrap items-baseline gap-x-1 text-[11px] text-ink-muted/70">
          <span>Trame appends its own flags (port, token, base URL). Example for a project env:</span>
          <span className="font-mono">uv run --with jupyterlab jupyter lab</span>
        </div>
      </div>
      <div className="flex flex-col gap-1">
        <span className={FIELD_LABEL}>DEFAULT FOLDER</span>
        <input id="notebook-settings-folder" className={field} value={rootDir} placeholder="~"
          aria-label="Default notebook folder" onChange={(e) => setRootDir(e.target.value)} spellCheck={false} />
      </div>
      <div className="flex flex-row items-center gap-2">
        <button
          id="notebook-settings-save"
          type="button"
          disabled={!dirty}
          onClick={() => void save()}
          className="rounded-md bg-copper px-3 py-1 text-[12px] font-medium text-copper-ink hover:brightness-110 disabled:opacity-50"
        >
          Save
        </button>
        {saved && <span className="text-[11px] text-ink-muted" role="status">Saved.</span>}
      </div>
    </div>
  );
}
