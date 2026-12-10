// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/agents/claude-accounts.tsx (licenses/trame-MIT.txt).
import { type ReactNode, useSyncExternalStore } from "react";

// a Claude Code login on this machine; only a non-default one is marked, with its name and color
export type ClaudeAccount = { dir: string; default: boolean; email: string | null; name: string; color: AccountColor | null };
export const ACCOUNT_COLORS = ["blue", "violet", "pink", "teal"] as const;
export type AccountColor = (typeof ACCOUNT_COLORS)[number];
export const ACCOUNT_COLOR: Record<AccountColor, string> = {
  blue: "var(--color-chart-1)",
  violet: "var(--color-chart-7)",
  pink: "var(--color-chart-5)",
  teal: "var(--color-chart-3)",
};
// the renderer has no color-mix(): the tag's tints as token classes
const TAG_TONE: Record<AccountColor, string> = {
  blue: "text-chart-1 bg-chart-1/12 border-chart-1/45",
  violet: "text-chart-7 bg-chart-7/12 border-chart-7/45",
  pink: "text-chart-5 bg-chart-5/12 border-chart-5/45",
  teal: "text-chart-3 bg-chart-3/12 border-chart-3/45",
};

let accounts: ClaudeAccount[] = [];
let loading: Promise<void> | null = null;
const listeners = new Set<() => void>();
const publish = (next: ClaudeAccount[]) => {
  accounts = next;
  listeners.forEach((l) => l());
};
const load = () =>
  loading ??= fetch("/api/claude-accounts")
    .then((r) => (r.ok ? r.json() as Promise<ClaudeAccount[]> : []))
    .then(publish)
    .catch(() => {});
const subscribe = (l: () => void) => {
  listeners.add(l);
  void load();
  return () => void listeners.delete(l);
};

export const useClaudeAccounts = () => useSyncExternalStore(subscribe, () => accounts);

// the account to mark for config dir `dir`: none for the default account or an unknown dir
export function useMarkedAccount(dir: string | null | undefined): ClaudeAccount | null {
  const all = useClaudeAccounts();
  return (dir && all.find((a) => a.dir === dir && !a.default)) || null;
}

export async function saveClaudeAccount(body: { dir: string; name: string; color: AccountColor | null }) {
  const r = await fetch("/api/claude-accounts", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await r.json().catch(() => null);
  if (!r.ok || !Array.isArray(data)) throw new Error(data?.error ?? "Couldn't save the account.");
  publish(data);
}

export const accountHint = (a: ClaudeAccount) => [a.email, a.dir].filter(Boolean).join(" · ");
const colorOf = (a: ClaudeAccount) => ACCOUNT_COLOR[a.color ?? "blue"];

// a dot on an agent's logo for a non-default Claude account
export function AccountDot({ dir, children }: { dir: string | null | undefined; children: ReactNode }) {
  const a = useMarkedAccount(dir);
  if (!a) return children;
  return (
    <span className="relative flex shrink-0" title={`${a.name} · ${accountHint(a)}`}>
      {children}
      <span
        className="absolute -bottom-[2.5px] -right-[2.5px] h-[7px] w-[7px] rounded-full ring-[1.5px] ring-panel"
        style={{ background: colorOf(a) }}
      />
    </span>
  );
}

// a non-default Claude account's name, in its color
export function AccountTag({ dir }: { dir: string | null | undefined }) {
  const a = useMarkedAccount(dir);
  if (!a) return null;
  return (
    <span
      title={accountHint(a)}
      className={`flex h-4 shrink-0 items-center rounded border px-1.5 text-[10.5px] leading-none ${TAG_TONE[a.color ?? "blue"]}`}
    >
      {a.name}
    </span>
  );
}
