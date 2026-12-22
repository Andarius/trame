// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Starting an agent on another machine: what it offers, and which of its folders to show.

// `refused`: why this agent can't start there; `account`: a Claude account's config dir on that machine
export type RemoteAgentChoice = { provider: string; label: string; account: string | null; refused: string | null };
// `main`: the checkout a worktree belongs to
export type RemoteFolder = { path: string; remote: string | null; main?: string };
export type MachineInfo = { agents: RemoteAgentChoice[]; folders: RemoteFolder[]; sandboxed: boolean };

const last = (path: string) => path.split("/").at(-1) ?? path;

// the project's own repos first (only them when it has any there), narrowed to every word typed
export function remoteFolders(all: RemoteFolder[], remotes: string[], query: string): RemoteFolder[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (words.length) return all.filter((f) => words.every((w) => f.path.toLowerCase().includes(w)));
  const own = all.filter((f) => f.remote && remotes.includes(f.remote));
  return own.length ? own : all;
}

export const folderLabel = (f: RemoteFolder, names: Map<string, string>) =>
  f.main ? last(f.path) : (f.remote && names.get(f.remote)) || f.path.split("/").slice(-2).join("/");
export const worktreeOf = (f: RemoteFolder) => (f.main ? last(f.main) : null);
