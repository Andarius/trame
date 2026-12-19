// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/term/LinkPreview.tsx and the PrPreview of app/web/src/md/chips.tsx
// (licenses/trame-MIT.txt).

// Hover cards for links in a terminal: a PR's state, or the card / page a Trame link opens.
import { type ReactNode, useEffect, useState } from "react";
import { getPage, getUdb, type PrInfo } from "../api";
import Icon from "../components/lucide";
import { getPrInfo } from "../md/chips";
import { PR_HREF } from "../md/inline-tokens";
import { createPortal } from "../reconciler";
import { boardStatuses } from "../sessions/board-model";
import { timeAgo } from "../plugins/web-api-controls";
import { trameHttpTarget, trameScheme, type TrameTarget } from "./trame-links";

export type LinkHover = { url: string; x: number; y: number };

// as the app opens them: trame:// links, and loopback http links to a card, page or database
export const trameTarget = (url: string) => trameScheme(url) ?? trameHttpTarget(url, "");
// worth a hover card: a PR, or a Trame card / page / database
export const previewable = (url: string) =>
  PR_HREF.test(url) || /^(card|page|db)$/.test(trameTarget(url)?.kind ?? "");

// The window this renders in, for a card kept on screen: an invisible layer the size of the overlay.
export function Floating({ children }: { children: (view: { width: number; height: number }) => ReactNode }) {
  const [view, setView] = useState<{ width: number; height: number } | null>(null);
  return createPortal(
    <>
      <div className="pointer-events-none absolute inset-0"
        onLayout={(box) => setView((v) => (v?.width === box.width && v.height === box.height ? v : { width: box.width, height: box.height }))} />
      {view && children(view)}
    </>,
  );
}

export const PR_STATE_COLOR: Record<string, string> = {
  open: "#7bd88f",
  draft: "#8b93a3",
  merged: "#b590e7",
  closed: "#e06c75",
  unknown: "#5a6172",
};

// repo#42 for GitHub, proj!39 for GitLab; null when the URL has no PR/MR number
function prChipLabel(url: string): string | null {
  const mr = url.includes("/merge_requests/");
  const m = url.match(/^https?:\/\/[^/]+(\/[^?#]*)/)?.[1].match(/\/([^/]+)\/(?:pull|-\/merge_requests)\/(\d+)/);
  return m ? `${m[1]}${mr ? "!" : "#"}${m[2]}` : null;
}

const GITHUB = "M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8z";
const GITLAB = "m23.6 9.593-.034-.086L20.3.981a.851.851 0 0 0-.336-.405.875.875 0 0 0-1 .054.875.875 0 0 0-.29.44l-2.205 6.748H7.538L5.332 1.07a.857.857 0 0 0-.29-.441.875.875 0 0 0-1-.054.859.859 0 0 0-.336.405L.433 9.502l-.032.086a6.066 6.066 0 0 0 2.012 7.01l.011.009.03.021 4.976 3.727 2.462 1.863 1.5 1.132a1.009 1.009 0 0 0 1.219 0l1.5-1.132 2.461-1.863 5.006-3.749.013-.01a6.068 6.068 0 0 0 2.009-7.003z";
// a `/-/` path (MRs, self-hosted too) or a gitlab host is GitLab, anything else GitHub
export const isGitLab = (url: string) => url.includes("/-/") || /^https?:\/\/[^/]*gitlab/.test(url);
export function ForgeMark({ url, size = 11 }: { url: string; size?: number }) {
  const node: [string, Record<string, string>] = isGitLab(url)
    ? ["path", { d: GITLAB, fill: "#FC6D26", stroke: "none" }]
    : ["path", { d: GITHUB, fill: "currentColor", stroke: "none", transform: "scale(1.5)" }];
  return <span className="flex shrink-0 text-ink-muted"><Icon iconNode={[node]} size={size} /></span>;
}

// a PR link hovered in a terminal: a small card beside the pointer with its state, title and base
function PrPreview({ url, x, y }: LinkHover) {
  const [info, setInfo] = useState<PrInfo | undefined>();
  useEffect(() => {
    let live = true;
    void getPrInfo(url).then((value) => live && setInfo(value), () => {});
    return () => void (live = false);
  }, [url]);
  const label = prChipLabel(url) ?? url;
  const state = info?.state ?? "loading";
  const w = 300;
  return (
    <Floating>
      {(view) => {
        const left = x + w + 20 > view.width ? x - w - 12 : x + 12;
        const top = y + 110 > view.height ? y - 110 : y + 16;
        return (
          <div
            id="term-pr-preview"
            className="pointer-events-none absolute z-50 flex flex-col gap-1 rounded-md border border-chipline bg-panel-modal px-3 py-2 text-[12px] shadow-lg shadow-black/40"
            style={{ left: Math.max(4, left), top: Math.max(4, top), width: w }}
          >
            <span className="flex flex-row items-center gap-1.5 text-[11px] text-ink-muted">
              <ForgeMark url={url} />
              <span className="min-w-0 flex-1 truncate">{label}</span>
              <span className="rounded-full px-1.5 text-[10.5px] font-medium" style={{ color: PR_STATE_COLOR[state] ?? PR_STATE_COLOR.unknown }}>
                {state}
              </span>
            </span>
            <span className="line-clamp-2 text-ink">{info ? info.title ?? "no title" : "loading…"}</span>
            {(info?.base || info?.stack) && (
              <span className="truncate text-[11px] text-ink-faint">{[info.base && `into ${info.base}`, info.stack].filter(Boolean).join(" · ")}</span>
            )}
          </div>
        );
      }}
    </Floating>
  );
}

type Summary = {
  kind: string;
  title: string;
  status?: string;
  context?: string;
  detail?: string;
  foot?: string;
} | { missing: true };

type CardJson = {
  title: string;
  status: string;
  next_step: string | null;
  branch: string | null;
  last_touched: string | null;
  project: { name: string } | null;
  story: { title: string } | null;
};

type Linked = Extract<TrameTarget, { id: string }>;

const cache = new Map<string, Promise<Summary>>();
function summary(t: Linked): Promise<Summary> {
  const key = `${t.kind}:${t.id}`;
  let p = cache.get(key);
  if (!p) {
    const load = async (): Promise<Summary> => {
      if (t.kind === "card") {
        const r = await fetch(`/api/sessions/${t.id}`);
        if (!r.ok) return { missing: true };
        const c = (await r.json()) as CardJson;
        return {
          kind: "card",
          title: c.title,
          status: c.status,
          context: [c.project?.name, c.story?.title].filter(Boolean).join(" › "),
          detail: c.next_step ?? undefined,
          foot: [c.last_touched && timeAgo(c.last_touched), c.branch].filter(Boolean).join(" · "),
        };
      }
      if (t.kind === "page") {
        const pg = await getPage(t.id);
        if (!pg?.id) return { missing: true };
        return {
          kind: pg.kind || "page",
          title: pg.title || "Untitled",
          detail: pg.brief || undefined,
          foot: [pg.children.length && `${pg.children.length} subpages`, pg.sessions.length && `${pg.sessions.length} cards`]
            .filter(Boolean).join(" · "),
        };
      }
      const d = await getUdb(t.id);
      return d?.db ? { kind: "database", title: d.db.name } : { missing: true };
    };
    p = load().catch(() => ({ missing: true }) as Summary);
    cache.set(key, p);
    // a card changes while you work: refetch on the next hover after a short while
    setTimeout(() => cache.delete(key), 15_000);
  }
  return p;
}

const STATUSES = boardStatuses([]);
const statusStyle = (status: string) => {
  const s = STATUSES.find((x) => x.key === status);
  return { label: s?.label ?? status, color: s?.color ?? "#6b7280" };
};

function TrameLinkPreview({ kind, id, x, y }: Linked & { x: number; y: number }) {
  const [s, setS] = useState<Summary | null>(null);
  useEffect(() => {
    let live = true;
    void summary({ kind, id } as Linked).then((v) => live && setS(v));
    return () => {
      live = false;
    };
  }, [kind, id]);
  const w = 320;
  const st = s && !("missing" in s) && s.status ? statusStyle(s.status) : null;
  return (
    <Floating>
      {(view) => {
        const left = x + w + 20 > view.width ? x - w - 12 : x + 12;
        const top = y + 150 > view.height ? y - 150 : y + 16;
        return (
          <div
            id="term-link-preview"
            className="pointer-events-none absolute z-50 flex flex-col gap-1 rounded-md border border-chipline bg-panel-modal px-3 py-2 text-[12px] shadow-lg shadow-black/40"
            style={{ left: Math.max(4, left), top: Math.max(4, top), width: w }}
          >
            {!s
              ? <span className="text-ink-muted">loading…</span>
              : "missing" in s
              ? <span className="text-ink-muted">This {kind} no longer exists.</span>
              : (
                <>
                  <span className="flex flex-row items-center gap-1.5 text-[11px] text-ink-muted">
                    {st && <span className="inline-block h-2 w-2 shrink-0 rounded-full" style={{ background: st.color }} />}
                    {st && <span style={{ color: st.color }}>{st.label}</span>}
                    {!st && <span className="uppercase tracking-wide">{s.kind}</span>}
                    {s.context && <span className="min-w-0 flex-1 truncate text-right">{s.context}</span>}
                  </span>
                  <span className="line-clamp-2 font-medium text-ink">{s.title}</span>
                  {s.detail && <span className="line-clamp-3 text-[11.5px] text-ink-soft">{s.detail}</span>}
                  {s.foot && <span className="truncate text-[11px] text-ink-faint">{s.foot}</span>}
                </>
              )}
          </div>
        );
      }}
    </Floating>
  );
}

export function LinkPreview({ url, x, y }: LinkHover) {
  if (PR_HREF.test(url)) return <PrPreview url={url} x={x} y={y} />;
  const t = trameTarget(url);
  return t && "id" in t ? <TrameLinkPreview kind={t.kind} id={t.id} x={x} y={y} /> : null;
}
