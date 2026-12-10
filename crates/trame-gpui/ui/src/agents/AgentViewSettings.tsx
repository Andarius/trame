// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/agents/AgentViewSettings.tsx at v0.38.0 (licenses/trame-MIT.txt).
import { useEffect, useRef, useState } from "react";
import type { HostRef } from "../reconciler";
import { seg } from "../modals/modal-ui";
import { Card, Row, Toggle, track, type useSaved } from "../settings/settings-ui";
import { AgentIcon } from "../term/controls";
import { termToken } from "../term/term-api";
import { type AgentDest, isProvider, type Provider, PROVIDER_LABEL, useAgentDest } from "./agent-run";
import {
  ACCOUNT_COLOR,
  ACCOUNT_COLORS,
  type AccountColor,
  type ClaudeAccount,
  accountHint,
  AccountDot,
  saveClaudeAccount,
  useClaudeAccounts,
} from "./claude-accounts";

type Saved = ReturnType<typeof useSaved>;

// Settings › Agents: per provider, where new and resumed sessions open; absent means the terminal
export function AgentRunCard({ saved }: { saved: Saved }) {
  return (
    <Card title="RUN EACH AGENT IN">
      <span id="settings-agentview" className="px-4 pb-2 pt-1 text-[12px] leading-relaxed text-ink-muted">
        The agent view (beta) runs the agent without a terminal: Trame shows its conversation, asks you to approve tools,
        answer its questions and review plans. The installed CLI still signs in by itself; Trame never handles its login.
      </span>
      {Object.keys(PROVIDER_LABEL).filter(isProvider).map((provider) => (
        <ProviderRow key={provider} provider={provider} saved={saved} />
      ))}
    </Card>
  );
}

type RelayAction = "enable" | "disable" | "restart";
type RelayStatus = {
  enabled: boolean;
  available: boolean;
  phase: "off" | "unavailable" | "setupRequired" | "external" | "starting" | "running" | "error";
  detail: string;
  setupCommand: string | null;
};

async function relayRequest(action?: RelayAction): Promise<RelayStatus> {
  const response = await fetch("/api/agent-relay", {
    method: action ? "POST" : "GET",
    headers: { "content-type": "application/json", "x-trame-term": await termToken() },
    body: action ? JSON.stringify(action) : undefined,
  });
  const data = await response.json().catch(() => null);
  if (!response.ok || !data) throw new Error(data?.error ?? "Unable to reach the relay settings.");
  return data as RelayStatus;
}

export function RelayCard() {
  const [status, setStatus] = useState<RelayStatus | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [working, setWorking] = useState(false);
  const request = useRef({ id: 0 });
  const changing = useRef(false);

  useEffect(() => {
    const pending = request.current;
    const refresh = async () => {
      if (changing.current) return;
      const id = ++pending.id;
      try {
        const next = await relayRequest();
        if (id === pending.id) {
          setStatus(next);
          setError(null);
        }
      } catch (err) {
        if (id === pending.id) setError(err instanceof Error ? err.message : String(err));
      }
    };
    void refresh();
    const timer = setInterval(() => void refresh(), 2500);
    return () => {
      pending.id++;
      clearInterval(timer);
    };
  }, []);

  const change = async (action: RelayAction) => {
    if (changing.current) return;
    changing.current = true;
    const pending = request.current;
    const id = ++pending.id;
    setWorking(true);
    setError(null);
    try {
      const next = await relayRequest(action);
      if (id === pending.id) setStatus(next);
    } catch (err) {
      if (id === pending.id) setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (id === pending.id) setWorking(false);
      changing.current = false;
    }
  };

  const button =
    "rounded-md border border-line px-2.5 py-1 text-[12px] text-ink-soft hover:text-ink disabled:opacity-50";
  const canRestart = status?.enabled && (
    status.phase === "running" || status.phase === "setupRequired" || status.phase === "error"
  );
  return (
    <Card title="AGENT RELAY">
      <Row
        id="relay"
        label="Manage the relay with Trame"
        scope="machine"
        help={
          <span role="status" className={error || status?.phase === "error" ? "text-blocked" : ""}>
            {error ?? status?.detail ?? "Checking relay…"}
          </span>
        }
      >
        {canRestart && (
          <button type="button" className={button} disabled={working} onClick={() => void change("restart")}>
            {status.phase === "running" ? "Restart" : "Retry"}
          </button>
        )}
        <div className={working || !(status?.available || status?.enabled) ? "pointer-events-none opacity-50" : ""}>
          <Toggle on={status?.enabled ?? false} onChange={() => void change(status?.enabled ? "disable" : "enable")} />
        </div>
      </Row>
      {status?.setupCommand && (
        <div className="px-4 py-2.5">
          <span className="select-all break-all font-mono text-[11.5px] text-ink-soft">{status.setupCommand}</span>
        </div>
      )}
    </Card>
  );
}

function ProviderRow({ provider, saved }: { provider: Provider; saved: Saved }) {
  const [dest, setDest] = useAgentDest(provider);
  const id = `run:${provider}`;
  return (
    <Row
      id={id}
      label={
        <span className="flex flex-row items-center gap-1.5">
          <AgentIcon a={{ harness: provider, icon: null }} />
          {PROVIDER_LABEL[provider]}
        </span>
      }
      scope="browser"
      status={saved.status(id)}
    >
      <div className={track}>
        {(["terminal", "agent"] as AgentDest[]).map((d) => (
          <button
            key={d}
            id={`agent-dest-${provider}-${d}`}
            type="button"
            aria-pressed={dest === d}
            className={seg(dest === d)}
            onClick={() => {
              setDest(d);
              saved.mark(id, { state: "saved" });
            }}
          >
            {d === "terminal" ? "Terminal" : "Agent view (beta)"}
          </button>
        ))}
      </div>
    </Row>
  );
}

// with several Claude logins: how a non-default one is marked (a dot on the logo, its name where it fits)
export function ClaudeAccountsCard() {
  const accounts = useClaudeAccounts();
  const [error, setError] = useState<string | null>(null);
  if (accounts.length < 2) return null;
  const save = (a: ClaudeAccount, patch: { name?: string; color?: AccountColor }) =>
    saveClaudeAccount({ dir: a.dir, name: patch.name ?? a.name, color: patch.color ?? a.color })
      .then(() => setError(null))
      .catch((e: Error) => setError(e.message));
  return (
    <Card title="CLAUDE ACCOUNTS">
      <span className="px-4 pb-2 pt-1 text-[12px] text-ink-muted">
        Sessions on an account other than the default get a dot on the Claude logo and the account's name.
      </span>
      {accounts.map((a) => (
        <div key={a.dir} className="flex flex-row items-center gap-3 px-4 py-2 text-[12.5px]" title={accountHint(a)}>
          <AccountDot dir={a.dir}><AgentIcon a={{ harness: "claude", icon: null }} /></AccountDot>
          {a.default
            ? <span className="w-32 text-ink-muted">Default, not marked</span>
            : <AccountName account={a} onSave={(name) => void save(a, { name })} />}
          <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] text-ink-muted">{a.email ?? a.dir}</span>
          {!a.default && (
            <span className="flex flex-row gap-1.5">
              {ACCOUNT_COLORS.map((c) => (
                <button
                  key={c}
                  type="button"
                  aria-label={c}
                  aria-pressed={a.color === c}
                  onClick={() => void save(a, { color: c })}
                  className={`h-3.5 w-3.5 rounded-full ${a.color === c ? "-m-[2px] h-[18px] w-[18px] border-2 border-panel ring-2 ring-ink-soft" : ""}`}
                  style={{ background: ACCOUNT_COLOR[c] }}
                />
              ))}
            </span>
          )}
        </div>
      ))}
      {error && <span role="alert" className="px-4 py-2 text-[12px] text-blocked">{error}</span>}
    </Card>
  );
}

// saved on blur or Enter, as the web's uncontrolled input does
function AccountName({ account, onSave }: { account: ClaudeAccount; onSave: (name: string) => void }) {
  const [name, setName] = useState(account.name);
  const box = useRef<HostRef>(null);
  useEffect(() => setName(account.name), [account.name]);
  return (
    <input
      ref={box}
      value={name}
      maxLength={24}
      aria-label="Account name"
      placeholder="Name"
      className="w-32 rounded-md border border-chipline bg-transparent px-2 py-1 text-[12.5px] outline-none focus:border-copper/60"
      onChange={(e) => setName(e.target.value)}
      onBlur={() => name.trim() !== account.name && onSave(name.trim())}
      onKeyDown={(e) => e.key === "Enter" && box.current?.blur()}
    />
  );
}
