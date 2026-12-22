// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

import { useEffect, useState } from "react";
import { type AgyMode, getSettings } from "../api";
import { seg } from "../modals/modal-ui";
import { Toggle, track } from "../settings/settings-ui";
import { RestartIcon } from "../ui/icons";
import { type AgyFlags, restartAgy } from "./term-api";

const MODES: [AgyMode, string, string][] = [
  ["default", "Default", "No permission flags"],
  ["auto", "Auto", "--mode auto"],
  ["skip", "Skip", "--dangerously-skip-permissions"],
];

// the agent menu's "Restart with…": Gemini's flags, set as in Settings › Agents to start with
export function RestartAgy({ term, done }: { term: string; done: () => void }) {
  const [flags, setFlags] = useState<AgyFlags | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const init = (mode: AgyMode) => setFlags({ sandbox: mode !== "default", mode });
    getSettings().then(
      (s) => init(s.agyMode ?? (s.agySandboxSkipPermissions ? "skip" : "default")),
      () => init("default"),
    );
  }, []);
  const restart = () => {
    if (!flags) return;
    setBusy(true);
    restartAgy(term, { ...flags, skipPermissions: flags.mode === "skip" }).then(done, (e: Error) => {
      setBusy(false);
      setError(e.message);
    });
  };
  return (
    <div className="flex flex-col gap-0.5">
      <span className="px-2 pb-1 pt-1 text-[11px] text-ink-muted">Restart Gemini on this conversation</span>
      <div className="flex flex-row items-center gap-2 px-2 py-1.5 text-[12px] text-ink-soft" title="--sandbox">
        <span className="min-w-0 flex-1">Sandbox</span>
        <Toggle id="restart-agy-sandbox" on={!!flags?.sandbox} onChange={(v) => flags && setFlags({ ...flags, sandbox: v })} />
      </div>
      <div className="flex flex-col gap-1 px-2 py-1 text-[12px] text-ink-soft">
        <span>Mode</span>
        <div className={track}>
          {MODES.map(([m, label, hint]) => (
            <button
              key={m}
              id={`restart-agy-mode-${m}`}
              type="button"
              title={hint}
              aria-pressed={flags?.mode === m}
              className={seg(flags?.mode === m)}
              onClick={() => flags && setFlags({ ...flags, mode: m })}
            >
              {label}
            </button>
          ))}
        </div>
      </div>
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
