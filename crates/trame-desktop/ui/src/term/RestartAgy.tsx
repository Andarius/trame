// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

import { useEffect, useState } from "react";
import { getSettings } from "../api";
import { Toggle } from "../settings/settings-ui";
import { RestartIcon } from "../ui/icons";
import { type AgyFlags, restartAgy } from "./term-api";

// the agent menu's "Restart with…": Gemini's flags, set as in Settings › Agents to start with
export function RestartAgy({ term, done }: { term: string; done: () => void }) {
  const [flags, setFlags] = useState<AgyFlags | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const on = (v: boolean) => setFlags({ sandbox: v, skipPermissions: v });
    getSettings().then((s) => on(!!s.agySandboxSkipPermissions), () => on(false));
  }, []);
  const restart = () => {
    if (!flags) return;
    setBusy(true);
    restartAgy(term, flags).then(done, (e: Error) => {
      setBusy(false);
      setError(e.message);
    });
  };
  const row = (key: keyof AgyFlags, label: string, flag: string) => (
    <div className="flex flex-row items-center gap-2 px-2 py-1.5 text-[12px] text-ink-soft" title={flag}>
      <span className="min-w-0 flex-1">{label}</span>
      <Toggle id={`restart-agy-${key}`} on={!!flags?.[key]} onChange={(v) => flags && setFlags({ ...flags, [key]: v })} />
    </div>
  );
  return (
    <div className="flex flex-col gap-0.5">
      <span className="px-2 pb-1 pt-1 text-[11px] text-ink-muted">Restart Gemini on this conversation</span>
      {row("sandbox", "Sandbox", "--sandbox")}
      {row("skipPermissions", "Skip permissions", "--dangerously-skip-permissions")}
      {error && <span className="px-2 text-[11.5px] text-blocked">{error}</span>}
      <button
        id="restart-agy-go"
        type="button"
        disabled={!flags || busy}
        onClick={restart}
        className="mt-1 flex flex-row items-center justify-center gap-1.5 rounded-md bg-copper/15 px-2 py-1 text-[12px] text-copper hover:bg-copper/20 disabled:opacity-50"
      >
        <RestartIcon size={12} />
        {busy ? "Restarting…" : "Restart"}
      </button>
    </div>
  );
}
