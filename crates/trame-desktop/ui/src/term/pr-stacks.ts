// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

import type { BranchPr } from "../api";

export type PrRung = {
  pr: BranchPr;
  step: string; // "1", "2", "3a", "4", "3b"
  fork: boolean; // on a secondary branch of a fork
  depth: number;
};

export type PrStack = {
  kind: "stack";
  id: string; // root PR url
  repo: string;
  base: string;
  basePr?: { number: number; state: string }; // present when the stack's parent PR is hidden by a filter
  rungs: PrRung[];
};

export type PrEntry =
  | PrStack
  | { kind: "single"; pr: BranchPr; repo: string | null };

// host + owner/repo key (case-insensitive) and short repo name from a GitHub PR or GitLab MR URL
export function prRepo(url: string): { key: string; name: string } | null {
  const gl = url.match(/^https?:\/\/([^/]+)\/(.+?)\/-\/merge_requests\/\d+/i);
  if (gl) {
    const path = gl[2].replace(/^\/+|\/+$/g, "");
    const name = path.split("/").pop();
    return name ? { key: `${gl[1]}/${path}`.toLowerCase(), name } : null;
  }
  const gh = url.match(/^https?:\/\/([^/]+)\/([^/]+)\/([^/]+)\/pull\/\d+/i);
  if (gh) return { key: `${gh[1]}/${gh[2]}/${gh[3]}`.toLowerCase(), name: gh[3] };
  return null;
}

const prStateLabel = (pr: BranchPr) =>
  pr.draft && pr.state === "OPEN" ? "draft" : pr.state === "MERGED" ? "merged" : pr.state === "CLOSED" ? "closed" : "open";

// index PRs by (repo key, head branch); open PRs win over merged/closed on a reused branch name, then newer number
function indexByHead(prs: readonly BranchPr[]): Map<string, Map<string, BranchPr>> {
  const byRepo = new Map<string, Map<string, BranchPr>>();
  for (const pr of prs) {
    const repo = prRepo(pr.url);
    if (!repo || !pr.head) continue;
    let heads = byRepo.get(repo.key);
    if (!heads) {
      heads = new Map();
      byRepo.set(repo.key, heads);
    }
    const prev = heads.get(pr.head);
    const better = !prev
      || (pr.state === "OPEN" && prev.state !== "OPEN")
      || (pr.state === prev.state && pr.number > prev.number);
    if (better) heads.set(pr.head, pr);
  }
  return byRepo;
}

// group PRs into base-to-tip stacks (2+ linked PRs in the same repo) and standalone singles
export function groupPrStacks(prs: readonly BranchPr[], allPrs: readonly BranchPr[] = prs): PrEntry[] {
  const byUrl = new Map(prs.map((p) => [p.url, p]));
  const repoOf = new Map(prs.map((p) => [p.url, prRepo(p.url)]));
  const byHead = indexByHead(prs);
  const allByHead = allPrs === prs ? byHead : indexByHead(allPrs);

  const parentOf = new Map<string, string>();
  for (const pr of prs) {
    const repo = repoOf.get(pr.url);
    if (!repo || !pr.base || pr.base === pr.head) continue;
    const parent = byHead.get(repo.key)?.get(pr.base);
    if (parent && parent.url !== pr.url) parentOf.set(pr.url, parent.url);
  }

  // break any cycle deterministically at the lowest PR number in the loop
  for (const pr of prs) {
    const seen = new Map<string, number>();
    const chain: string[] = [];
    let cur: string | undefined = pr.url;
    while (cur && !seen.has(cur)) {
      seen.set(cur, chain.length);
      chain.push(cur);
      cur = parentOf.get(cur);
    }
    if (cur && seen.has(cur)) {
      const loop = chain.slice(seen.get(cur)!);
      const cut = loop.reduce((min, u) => (byUrl.get(u)!.number < byUrl.get(min)!.number ? u : min), loop[0]);
      parentOf.delete(cut);
    }
  }

  const childrenOf = new Map<string, BranchPr[]>();
  const rootOf = (url: string): string => {
    let cur = url;
    while (parentOf.has(cur)) cur = parentOf.get(cur)!;
    return cur;
  };
  for (const [childUrl, parentUrl] of parentOf) {
    let list = childrenOf.get(parentUrl);
    if (!list) {
      list = [];
      childrenOf.set(parentUrl, list);
    }
    list.push(byUrl.get(childUrl)!);
  }

  const heightCache = new Map<string, number>();
  const height = (url: string): number => {
    const cached = heightCache.get(url);
    if (cached !== undefined) return cached;
    const kids = childrenOf.get(url) ?? [];
    const h = kids.length ? 1 + Math.max(...kids.map((k) => height(k.url))) : 0;
    heightCache.set(url, h);
    return h;
  };

  // preserve first-seen order of each component
  const emittedRoots = new Set<string>();
  const out: PrEntry[] = [];
  for (const pr of prs) {
    const rootUrl = rootOf(pr.url);
    if (emittedRoots.has(rootUrl)) continue;
    emittedRoots.add(rootUrl);
    const root = byUrl.get(rootUrl)!;
    const repo = repoOf.get(rootUrl);
    const kids = childrenOf.get(rootUrl);
    if (!kids?.length || !repo) {
      out.push({ kind: "single", pr: root, repo: repo?.name ?? null });
      continue;
    }

    const rungs: PrRung[] = [];
    const walk = (node: BranchPr, depth: number, suffix: string, fork: boolean) => {
      rungs.push({ pr: node, step: `${depth + 1}${suffix}`, fork, depth });
      const next = [...(childrenOf.get(node.url) ?? [])].sort(
        (a, b) => height(b.url) - height(a.url) || a.number - b.number,
      );
      if (next.length === 1) {
        // primary spine drops "a" after a fork; secondary branches keep their suffix
        walk(next[0], depth + 1, fork ? suffix : "", fork);
      } else {
        next.forEach((child, i) => {
          const tag = i < 26 ? String.fromCharCode(97 + i) : `.${i + 1}`;
          walk(child, depth + 1, tag, fork || i > 0);
        });
      }
    };
    walk(root, 0, "", false);

    const hiddenParent = root.base && root.base !== root.head ? allByHead.get(repo.key)?.get(root.base) : undefined;
    const basePr = hiddenParent && !byUrl.has(hiddenParent.url)
      ? { number: hiddenParent.number, state: prStateLabel(hiddenParent) }
      : undefined;
    out.push({ kind: "stack", id: root.url, repo: repo.name, base: root.base, ...(basePr ? { basePr } : {}), rungs });
  }
  return out;
}

// split visible PRs into the branch's own top section (single PR or its full stack) and remaining session entries
export function partitionPrs(
  branchPr: BranchPr | null,
  linked: readonly BranchPr[],
  visible: (pr: BranchPr) => boolean,
): { top: PrEntry[]; session: PrEntry[]; multiRepo: boolean } {
  const all = branchPr ? [branchPr, ...linked] : [...linked];
  const shown = all.filter(visible);
  const entries = groupPrStacks(shown, all);
  const repos = new Set(shown.map((p) => prRepo(p.url)?.key).filter((k): k is string => Boolean(k)));

  const containsBranch = (e: PrEntry) =>
    branchPr !== null && (e.kind === "single" ? e.pr.url === branchPr.url : e.rungs.some((r) => r.pr.url === branchPr.url));
  const top = branchPr ? entries.filter(containsBranch) : [];
  const session = branchPr ? entries.filter((e) => !containsBranch(e)) : entries;
  return { top, session, multiRepo: repos.size > 1 };
}
