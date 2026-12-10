// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/md/chips.tsx (licenses/trame-MIT.txt).
import { useEffect, useState } from "react";
import { Bug, Github, Gitlab, GitPullRequest, Layers } from "lucide-react";
import { openInBrowser, prInfo, type PrInfo } from "../api";
import { SENTRY_ISSUE } from "./inline-tokens";

const PR_COLORS: Record<string, string> = {
  open: "#7bd88f",
  draft: "#8b93a3",
  merged: "#b590e7",
  closed: "#e06c75",
};
const PR_REFRESH_MS = 60_000;
const cache = new Map<string, { info: PrInfo | undefined; at: number }>();
const pending = new Map<string, Promise<PrInfo | undefined>>();
const chip = "flex max-w-full shrink-0 flex-row items-center gap-1.5 rounded-md border border-chipline bg-panel px-1.5 py-px text-left font-mono text-[11px] text-ink hover:border-copper/60";

export function getPrInfo(url: string): Promise<PrInfo | undefined> {
  const saved = cache.get(url);
  if (saved && Date.now() - saved.at < PR_REFRESH_MS) return Promise.resolve(saved.info);
  const loading = pending.get(url);
  if (loading) return loading;
  const request = prInfo(url).then(value => {
    const info = value && typeof value.state === "string" ? value : undefined;
    cache.set(url, { info, at: Date.now() });
    return info;
  }).finally(() => pending.delete(url));
  pending.set(url, request);
  return request;
}

export function usePrInfo(url: string): PrInfo | undefined {
  const [info, setInfo] = useState<PrInfo>();
  useEffect(() => {
    if (!url.startsWith("https://")) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const poll = () => {
      void getPrInfo(url).then(value => {
        if (!active) return;
        setInfo(value);
        if (value?.state !== "merged" && value?.state !== "closed") timer = setTimeout(poll, PR_REFRESH_MS);
      });
    };
    poll();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [url]);
  return info;
}

type ChipProps = { url: string; label?: string; onClick: () => void };

export function PrChip({ url, label, onClick }: ChipProps) {
  const info = usePrInfo(url);
  const ref = url.match(/\/([^/]+)\/(pull|-\/merge_requests)\/(\d+)/);
  const name = label ?? (ref ? `${ref[1]}${ref[2] === "pull" ? "#" : "!"}${ref[3]}` : url);
  const state = info?.state;
  const color = state && PR_COLORS[state];
  return (
    <button type="button" className={chip} title={url} onClick={onClick}>
      <GitPullRequest size={11} className="shrink-0 text-ink-muted" />
      <span className="min-w-0 truncate">{name}</span>
      {info?.title && info.title !== name && <span className="max-w-60 min-w-0 truncate font-sans text-ink-muted">{info.title}</span>}
      {color && <span className="shrink-0" style={{ color }}>{state}</span>}
      {info?.stack && <Layers size={11} className="shrink-0 text-ink-muted" />}
    </button>
  );
}

export function SentryChip({ url, label, onClick }: ChipProps) {
  const match = url.match(SENTRY_ISSUE);
  const org = match?.[2] ?? match?.[1];
  return (
    <button type="button" className={chip} title={url} onClick={onClick}>
      <Bug size={11} className="shrink-0 text-[#a78bfa]" />
      <span className="min-w-0 truncate">{label ?? `${org ? `${org} ` : ""}#${match?.[3]}`}</span>
    </button>
  );
}

const repoOfPr = (url: string) => url.match(/^(https:\/\/[^/]+\/.+?)\/(?:pull|-\/merge_requests)\/\d+/)?.[1] ?? null;
const repoUrlCache = new Map<string, Promise<string | null>>();
const repoUrlOf = (path: string) => {
  let p = repoUrlCache.get(path);
  if (!p) {
    p = fetch(`/api/repo-remote?path=${encodeURIComponent(path)}`)
      .then((r) => (r.ok ? r.json() : null))
      .then((d: { url?: string | null } | null) => d?.url ?? null)
      .catch(() => null);
    repoUrlCache.set(path, p);
  }
  return p;
};

// A card's repo as its forge link (mark + owner/repo); the local path stays in the tooltip.
export function RepoLink({ path, prUrl }: { path: string; prUrl?: string | null }) {
  const fromPr = prUrl ? repoOfPr(prUrl) : null;
  const [url, setUrl] = useState<string | null>(fromPr);
  useEffect(() => {
    if (fromPr) return setUrl(fromPr);
    let alive = true;
    void repoUrlOf(path).then((u) => alive && setUrl(u));
    return () => { alive = false; };
  }, [path, fromPr]);
  const folder = path.replace(/\/+$/, "").split("/").pop() ?? path;
  if (!url) return <span className="font-mono text-[11.5px] text-ink-muted" title={path}>{folder}</span>;
  const owner = url.split("/").slice(3, -1).join("/");
  const Mark = url.includes("github") ? Github : Gitlab;
  return (
    <button type="button" title={`${url}\n${path}`} onClick={() => void openInBrowser(url)}
      className="flex max-w-full flex-row items-center gap-1.5 self-start rounded-md border border-chipline bg-panel px-1.5 py-px font-mono text-[11.5px] text-ink hover:border-copper/60">
      <Mark size={11} className="shrink-0 text-ink-muted" />
      <span className="min-w-0 truncate"><span className="text-ink-muted">{owner}/</span>{url.split("/").pop()}</span>
    </button>
  );
}
