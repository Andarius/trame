// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// The wave's Repos view: where each repo stands, its open PRs and their CI, read live.
// wave.ts computes the rows; this file only draws them.
import { useState } from "react";
import { ArrowLeft, Check, ChevronDown, ChevronRight, Copy, ExternalLink, GitMerge, Info, LoaderCircle, X } from "lucide-react";
import { openInBrowser, type PrCheck, type PrInfo } from "../api";
import { Inline, pillColors } from "../md/md-inline";
import { ciLabel, ciTone, plain, type RepoPr, type RepoRow, type Section, type Wave, type WaveItem } from "./wave";

export type RepoFilter = "all" | "failing" | "running" | "blocker";
export const LABEL = "text-[10.5px] font-semibold uppercase tracking-wider";

const CI_CLASS = {
  fail: "border-blocked/50 text-blocked",
  run: "border-wait/50 text-wait",
  pass: "border-line text-live",
  none: "border-dashed border-chipline italic text-ink-faint",
} as const;

// a PR's CI at a glance; a click opens its checks
export function CiPill({ pr, onOpen, selected }: { pr: RepoPr; onOpen: () => void; selected?: boolean }) {
  const tone = ciTone(pr.ci);
  const icon = tone === "fail"
    ? <X size={11} />
    : tone === "run"
    ? <LoaderCircle size={11} className="animate-spin" />
    : tone === "pass"
    ? <Check size={11} />
    : null;
  return (
    <button
      id={`wave-ci-${pr.item.id}`}
      type="button"
      onClick={onOpen}
      title="Open its checks"
      className={`flex shrink-0 flex-row items-center gap-1 rounded-md border bg-block px-1.5 font-mono text-[11px] leading-[19px] ${CI_CLASS[tone]} ${
        selected ? "ring-2 ring-copper" : ""
      }`}
    >
      {icon}
      <span>{ciLabel(pr.ci)}</span>
    </button>
  );
}

// the repo's status, from the pill on its page heading: the pill's own colour, else a guess from its words
const guessColor = (flag: string) =>
  /block|park|fail/i.test(flag) ? "red" : /wait/i.test(flag) ? "yellow" : /green|done|ship|pass/i.test(flag) ? "green" : /progress/i.test(flag) ? "copper" : "gray";
export function StatusPill({ section, small }: { section: Section; small?: boolean }) {
  if (!section.flag) return <span className="text-[11.5px] text-ink-faint">no status</span>;
  const color = section.flagColor && pillColors[section.flagColor] ? section.flagColor : guessColor(section.flag);
  return (
    <span className={`shrink-0 whitespace-nowrap rounded-full px-2 font-semibold ${small ? "text-[10px] leading-[17px]" : "text-[11px] leading-5"} ${pillColors[color]}`}>
      {section.flag}
    </span>
  );
}

const shown = (rows: RepoRow[], filter: RepoFilter) =>
  filter === "all" ? rows : rows.filter((r) => (filter === "failing" ? r.failing : filter === "running" ? r.running : r.blocker));

export function FilterChips({ counts, filter, onFilter, compact }: {
  counts: Record<RepoFilter, number>;
  filter: RepoFilter;
  onFilter: (f: RepoFilter) => void;
  compact?: boolean;
}) {
  const chips: [RepoFilter, string, string][] = [
    ["all", "All", ""],
    ["failing", compact ? "failing" : "Failing CI", "bg-blocked"],
    ["running", compact ? "running" : "Running", "bg-wait"],
    ["blocker", compact ? "blocker" : "Release blocker", "bg-blocked"],
  ];
  return (
    <div className="flex flex-row flex-wrap items-center gap-1.5 text-[11.5px]">
      {chips.filter(([k]) => k === "all" || counts[k] > 0).map(([k, label, dot]) => (
        <button
          key={k}
          id={`wave-filter-${k}`}
          type="button"
          onClick={() => onFilter(filter === k ? "all" : k)}
          className={`flex flex-row items-center gap-1.5 rounded-full border px-2.5 leading-[22px] ${
            filter === k ? "border-ink-faint bg-tab-active text-ink" : "border-chipline text-ink-soft hover:text-ink"
          }`}
        >
          {dot && <span className={`size-[7px] rounded-full ${dot}`} />}
          <span>{label}</span>
          <span className="font-semibold text-ink">{counts[k]}</span>
        </button>
      ))}
    </div>
  );
}

// Full screen: one line per repo in fixed columns; a click opens the row in place, one at a time.
export function RepoTable({ rows, filter, wave, live, ciFor, onCi, onSection }: {
  rows: RepoRow[];
  filter: RepoFilter;
  wave: Wave;
  live: ReadonlyMap<string, PrInfo>;
  ciFor: string | null;
  onCi: (id: string) => void;
  onSection: (headingId: string) => void;
}) {
  const [open, setOpen] = useState<string | null>(null);
  const head = "font-bold uppercase tracking-wider text-[10px] text-ink-faint";
  return (
    <div id="wave-repos" className="flex flex-col overflow-hidden rounded-xl border border-line bg-panel">
      <div className="flex flex-row gap-3.5 bg-block px-4 py-1.5">
        <span className={`w-[132px] shrink-0 ${head}`}>Repo</span>
        <span className={`w-[190px] shrink-0 ${head}`}>Status · from the page</span>
        <span className={`w-[250px] shrink-0 ${head}`}>Open PRs · CI live</span>
        <span className={`min-w-0 flex-1 ${head}`}>Next</span>
        <span className={`w-[92px] shrink-0 text-right ${head}`}>Today</span>
        <span className="w-[14px] shrink-0" />
      </div>
      {shown(rows, filter).map((r) => (
        <div
          key={r.repo}
          id={`wave-repo-${r.repo}`}
          className={`relative flex flex-col border-t border-line px-4 py-2 ${open === r.repo ? "bg-hover" : ""}`}
        >
          {r.blocker && <div className="absolute inset-y-0 left-0 w-[3px] bg-blocked" />}
          <div className="flex flex-row items-start gap-3.5">
            <button
              id={`wave-repo-open-${r.repo}`}
              type="button"
              onClick={() => setOpen(open === r.repo ? null : r.repo)}
              className="w-[132px] shrink-0 truncate text-left font-mono text-[13px] font-semibold leading-[22px] text-ink hover:text-copper"
            >
              {r.repo}
            </button>
            <div className="flex w-[190px] shrink-0 flex-row pt-px"><StatusPill section={r.section} /></div>
            <div className="flex w-[250px] shrink-0 flex-col gap-1">
              {r.prs.length
                ? r.prs.map((p) => (
                  <div key={p.item.id} className="flex flex-row items-center gap-2 leading-[22px]">
                    <span className="w-[42px] shrink-0 font-mono text-[12px] text-copper">{p.item.key}</span>
                    <CiPill pr={p} selected={ciFor === p.item.id} onOpen={() => onCi(p.item.id)} />
                    {p.info?.state === "draft" && <Tag>draft</Tag>}
                    {p.stackedOn && <Tag>{`on ${p.stackedOn}`}</Tag>}
                  </div>
                ))
                : <span className="text-[12px] italic leading-[22px] text-ink-faint">no open PR</span>}
            </div>
            <button
              type="button"
              onClick={() => setOpen(open === r.repo ? null : r.repo)}
              className="flex min-w-0 flex-1 flex-col text-left text-[12.5px] leading-[20px]"
            >
              <span className={r.next?.lead ? "font-semibold text-copper" : "text-ink"}>{r.next?.text ?? "—"}</span>
              {r.section.points[0] && plain(r.section.points[0]) !== r.next?.text && (
                <span className="text-ink-muted">{plain(r.section.points[0])}</span>
              )}
            </button>
            <span className="flex w-[92px] shrink-0 flex-row items-center justify-end gap-1 text-[12px] leading-[22px] text-ink-soft">
              {r.mergedToday ? <><GitMerge size={11} className="text-live" />{r.mergedToday} merged</> : <span className="text-ink-faint">—</span>}
            </span>
            <span className="w-[14px] shrink-0 pt-1 text-ink-faint">{open === r.repo ? <ChevronDown size={13} /> : <ChevronRight size={13} />}</span>
          </div>
          {(r.failing || r.blocker) && r.section.note && (
            <div className="ml-[350px] flex flex-row items-start gap-1.5 pt-0.5 text-[11.5px] leading-snug text-ink-muted">
              {r.blocker ? <X size={11} className="mt-0.5 shrink-0 text-blocked" /> : <Info size={11} className="mt-0.5 shrink-0" />}
              <Inline text={r.section.note} size={11.5} className="text-[11.5px] text-ink-muted" />
            </div>
          )}
          {open === r.repo && <RepoDetail row={r} wave={wave} live={live} onSection={onSection} />}
        </div>
      ))}
    </div>
  );
}

function Tag({ children }: { children: string }) {
  return <span className="shrink-0 rounded border border-dashed border-chipline px-1 text-[10px] leading-[15px] text-ink-muted">{children}</span>;
}

const clockOf = (iso: string) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

function RepoDetail({ row, wave, live, onSection }: {
  row: RepoRow;
  wave: Wave;
  live: ReadonlyMap<string, PrInfo>;
  onSection: (headingId: string) => void;
}) {
  const items = wave.items.filter((i) => i.repo === row.repo);
  const today = items
    .map((i) => ({ i, at: i.pr ? live.get(i.pr)?.merged_at : null }))
    .filter((x): x is { i: WaveItem; at: string } => Boolean(x.at) && new Date(x.at!).toDateString() === new Date().toDateString());
  const first = row.prs[0]?.info;
  const col = "flex min-w-0 flex-1 basis-0 flex-col gap-0.5";
  const line = "flex flex-row items-baseline gap-2 text-[12px] text-ink-soft";
  return (
    <div className="ml-[146px] mt-2 flex flex-row gap-3.5 border-t border-dashed border-line pt-2">
      <div className={col}>
        <span className={`${LABEL} text-ink-faint`}>Branch and PRs</span>
        {first?.head && <span className="truncate font-mono text-[11.5px] text-ink-soft">{first.head} → {first.base}</span>}
        {row.prs.map((p) => (
          <button key={p.item.id} type="button" onClick={() => p.item.pr && void openInBrowser(p.item.pr)} className={`${line} text-left hover:text-copper`}>
            <span className="shrink-0 font-mono text-[11.5px] text-ink-muted">{p.item.key}</span>
            <span className="min-w-0 truncate">{p.info?.title ?? p.item.title}</span>
          </button>
        ))}
      </div>
      <div className={col}>
        <span className={`${LABEL} text-ink-faint`}>Merged today</span>
        {today.length
          ? today.map(({ i, at }) => (
            <div key={i.id} className={line}>
              <span className="shrink-0 font-mono text-[11.5px] text-ink-muted">{i.key}</span>
              <span className="min-w-0 flex-1 truncate">{i.title}</span>
              <span className="shrink-0 text-[11px] text-ink-faint">{clockOf(at)}</span>
            </div>
          ))
          : <span className="text-[12px] text-ink-faint">nothing yet</span>}
      </div>
      <div className={col}>
        <span className={`${LABEL} text-ink-faint`}>From the page</span>
        {row.section.points.map((p, j) => <Inline key={j} text={p} size={12} className="text-[12px] text-ink-soft" />)}
        {row.section.headingId
          ? (
            <button type="button" onClick={() => onSection(row.section.headingId!)} className="mt-1 self-start text-[11.5px] text-copper hover:underline">
              Open the {row.repo} section
            </button>
          )
          : <span className="text-[11.5px] text-ink-faint">Add a heading named "{row.repo}" to the page for its status and notes.</span>}
      </div>
    </div>
  );
}

// Beside the page: one compact row per repo. The name scrolls the page to its section, a CI pill opens the checks.
export function RepoList({ rows, filter, ciFor, onCi, onSection }: {
  rows: RepoRow[];
  filter: RepoFilter;
  ciFor: string | null;
  onCi: (id: string) => void;
  onSection: (headingId: string) => void;
}) {
  return (
    <div id="wave-repos" className="flex flex-col gap-1.5">
      {shown(rows, filter).map((r) => (
        <div
          key={r.repo}
          id={`wave-repo-${r.repo}`}
          className={`relative flex flex-col gap-0.5 overflow-hidden rounded-lg border border-line bg-block py-1.5 pr-2 ${r.blocker ? "pl-3" : "pl-2.5"}`}
        >
          {r.blocker && <div className="absolute inset-y-0 left-0 w-[3px] bg-blocked" />}
          <div className="flex flex-row items-center gap-1.5">
            <button
              type="button"
              onClick={() => r.section.headingId && onSection(r.section.headingId)}
              title={r.section.headingId ? "Show its section of the page" : undefined}
              className="shrink-0 text-left font-mono text-[12px] font-semibold leading-5 text-ink hover:text-copper"
            >
              {r.repo}
            </button>
            <div className="flex min-w-0 flex-1 flex-row flex-wrap justify-end gap-x-2 gap-y-1">
              {r.prs.length
                ? r.prs.map((p) => (
                  <div key={p.item.id} className="flex shrink-0 flex-row items-center gap-1">
                    <span className="font-mono text-[11px] text-copper">{p.item.key}</span>
                    <CiPill pr={p} selected={ciFor === p.item.id} onOpen={() => onCi(p.item.id)} />
                  </div>
                ))
                : <span className="shrink-0 text-[11px] italic text-ink-faint">no open PR</span>}
            </div>
          </div>
          <div className="flex min-w-0 flex-row items-center gap-1.5">
            <StatusPill section={r.section} small />
            <span className="min-w-0 truncate text-[11.5px] text-ink-muted">
              {r.blocker && r.section.note ? plain(r.section.note) : r.next?.text ?? ""}
            </span>
          </div>
        </div>
      ))}
    </div>
  );
}

const dur = (c: PrCheck) =>
  c.state === "running"
    ? (c.started ? `${Math.max(1, Math.round((Date.now() - c.started) / 60000))} min` : "running")
    : c.seconds !== null
    ? c.seconds >= 60 ? `${Math.floor(c.seconds / 60)}m ${String(c.seconds % 60).padStart(2, "0")}s` : `${c.seconds}s`
    : "";

// the other repos of the wave a check's name mentions, as hints, never as verdicts
const mentions = (c: PrCheck, rows: RepoRow[], own: string) =>
  rows.filter((r) => r.repo !== own && new RegExp(`(^|[^\\w-])${r.repo.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^\\w-]|$)`, "i").test(c.name));

// Markdown an agent can act on: the PR, its failing checks with their logs, the page's note.
export function failuresText(row: RepoRow, pr: RepoPr): string {
  const failed = (pr.info?.checks ?? []).filter((c) => c.state === "failed");
  return [
    `CI of ${row.repo} ${pr.item.key} ${pr.info?.title ?? pr.item.title}: ${pr.item.pr ?? ""}`.trim(),
    `${failed.length} failing check${failed.length === 1 ? "" : "s"}:`,
    ...failed.map((c) => `- ${c.name}${c.workflow ? ` (${c.workflow})` : ""}${c.url ? ` — log: ${c.url}` : ""}`),
    ...(row.section.note ? ["", `Note from the page: ${row.section.note}`] : []),
  ].join("\n");
}

const impact = (pr: RepoPr, waiting: number, blocker: RepoRow | undefined) =>
  `Merging **${pr.item.key}** lets **${waiting} items** move.` +
  (blocker ? ` Stage ${blocker.stage ?? "?"} stays blocked by **${blocker.repo}${blocker.prs[0] ? ` ${blocker.prs[0].item.key}` : ""}**.` : "");

// One PR's checks: failed first with their logs, running with elapsed time, passed and skipped folded.
export function ChecksView({ wave, rows, row, pr, onClose, back }: {
  wave: Wave;
  rows: RepoRow[];
  row: RepoRow;
  pr: RepoPr;
  onClose: () => void;
  back?: boolean; // narrow: a Back link instead of a close button
}) {
  const [fold, setFold] = useState<{ pass: boolean; skip: boolean }>({ pass: false, skip: false });
  const [copied, setCopied] = useState(false);
  const checks = pr.info?.checks ?? [];
  const by = (s: PrCheck["state"]) => checks.filter((c) => c.state === s);
  const failed = by("failed"), running = by("running"), passed = by("done"), skipped = by("skipped");
  const blocker = rows.find((r) => r.blocker && r.repo !== row.repo);
  const waiting = wave.downstream.get(pr.item.id) ?? 0;
  const head = pr.info?.head;
  return (
    <div id="wave-checks" className="flex min-w-0 flex-col gap-2.5">
      <div className="flex flex-row items-center gap-2">
        {back
          ? (
            <button id="wave-checks-back" type="button" onClick={onClose} className="flex flex-row items-center gap-1 text-[12px] text-ink-soft hover:text-ink">
              <ArrowLeft size={12} />
              <span>Repos</span>
            </button>
          )
          : <span className={`${LABEL} text-ink-muted`}>Checks</span>}
        <div className="flex-1" />
        {pr.item.pr && (
          <button type="button" onClick={() => void openInBrowser(pr.item.pr!)} className="flex flex-row items-center gap-1 rounded-md border border-chipline px-2 py-0.5 text-[11.5px] text-ink-soft hover:text-ink">
            <span>PR</span>
            <ExternalLink size={11} />
          </button>
        )}
        {!back && (
          <button id="wave-checks-close" type="button" onClick={onClose} title="Close" className="text-ink-muted hover:text-ink">
            <X size={14} />
          </button>
        )}
      </div>
      <div className="flex flex-row items-baseline gap-2">
        <span className="font-mono text-[13px] font-semibold text-copper">{pr.item.key}</span>
        <span className="min-w-0 flex-1 truncate text-[14px] font-semibold text-ink">{pr.info?.title ?? pr.item.title}</span>
        {pr.info?.state && <span className="shrink-0 text-[11px] text-ink-muted">{pr.info.state}</span>}
      </div>
      <span className="truncate font-mono text-[11.5px] text-ink-muted">{head ? `${row.repo} · ${head} → ${pr.info?.base}` : row.repo}</span>
      {checks.length > 0 && (
        <div className="flex flex-row gap-[2px]" aria-hidden="true">
          {[...failed, ...running, ...passed, ...skipped].map((c, i) => (
            <div
              key={i}
              className={`h-[7px] flex-1 rounded-sm ${c.state === "failed" ? "bg-blocked" : c.state === "running" ? "bg-wait" : c.state === "done" ? "bg-live" : "bg-done"}`}
            />
          ))}
        </div>
      )}
      <div className="flex flex-row flex-wrap gap-3 text-[12.5px] text-ink-soft">
        {checks.length === 0 && <span className="text-ink-faint">{pr.info ? "No checks reported." : "Reading the checks…"}</span>}
        {failed.length > 0 && <span className="font-semibold text-blocked">{`${failed.length} fail`}</span>}
        {running.length > 0 && <span className="font-semibold text-wait">{`${running.length} running`}</span>}
        {passed.length > 0 && <span className="font-semibold text-live">{`${passed.length} pass`}</span>}
        {skipped.length > 0 && <span className="text-ink-muted">{`${skipped.length} skipped`}</span>}
      </div>
      {waiting > 0 && (
        <div className="rounded-lg border border-line bg-block px-2.5 py-1.5">
          <Inline text={impact(pr, waiting, blocker)} size={12} className="text-[12px] leading-snug text-ink-soft" />
        </div>
      )}
      {failed.length > 0 && (
        <div className="flex flex-col gap-1.5">
          <span className={`${LABEL} text-blocked`}>Failed {failed.length}</span>
          {row.section.note && (
            <div className="flex flex-col border-l-2 border-wait py-0.5 pl-2.5">
              <span className="text-[10.5px] text-ink-faint">From the page, {row.repo} section</span>
              <Inline text={row.section.note} size={12} className="text-[12px] leading-snug text-ink-soft" />
            </div>
          )}
          {failed.map((c, i) => <CheckRow key={`f${i}`} c={c} hints={mentions(c, rows, row.repo)} />)}
        </div>
      )}
      {running.length > 0 && (
        <div className="flex flex-col gap-1.5">
          <span className={`${LABEL} text-wait`}>Running {running.length}</span>
          {running.map((c, i) => <CheckRow key={`r${i}`} c={c} hints={[]} />)}
        </div>
      )}
      {([["pass", passed, "pass"], ["skip", skipped, "skipped"]] as const).map(([k, list, word]) =>
        list.length > 0 && (
          <div key={k} className="flex flex-col rounded-lg border border-line">
            <button
              type="button"
              onClick={() => setFold({ ...fold, [k]: !fold[k] })}
              className="flex flex-row items-center gap-2 px-2.5 py-1 text-left text-[12px] text-ink-soft"
            >
              {k === "pass" ? <Check size={12} className="text-live" /> : <span className="text-ink-faint">–</span>}
              <span className="shrink-0 font-semibold">{list.length} {word}</span>
              <span className="min-w-0 flex-1 truncate text-[11px] text-ink-faint">{list.map((c) => c.name).join(" · ")}</span>
              {fold[k] ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
            </button>
            {fold[k] && <div className="flex flex-col border-t border-line px-1 py-1">{list.map((c, i) => <CheckRow key={i} c={c} hints={[]} flat />)}</div>}
          </div>
        )
      )}
      {failed.length > 0 && (
        <div className="flex flex-row items-center gap-2 border-t border-line pt-2.5">
          <button
            id="wave-copy-failures"
            type="button"
            onClick={() => {
              void navigator.clipboard?.writeText(failuresText(row, pr));
              setCopied(true);
            }}
            className="flex flex-row items-center gap-1.5 rounded-md border border-copper/60 bg-copper/10 px-2 py-0.5 text-[11.5px] text-copper"
          >
            <Copy size={12} />
            <span>{copied ? "Copied" : "Copy failures for an agent"}</span>
          </button>
        </div>
      )}
    </div>
  );
}

function CheckRow({ c, hints, flat }: { c: PrCheck; hints: RepoRow[]; flat?: boolean }) {
  const icon = c.state === "failed"
    ? <X size={12} className="shrink-0 text-blocked" />
    : c.state === "running"
    ? <LoaderCircle size={12} className="shrink-0 animate-spin text-wait" />
    : c.state === "done"
    ? <Check size={12} className="shrink-0 text-live" />
    : <span className="w-3 shrink-0 text-center text-ink-faint">–</span>;
  return (
    <div
      className={`relative flex flex-col gap-0.5 ${flat ? "px-1.5 py-0.5" : "overflow-hidden rounded-md border border-line bg-block px-2.5 py-1.5"}`}
    >
      {!flat && c.state === "failed" && <div className="absolute inset-y-0 left-0 w-[3px] bg-blocked" />}
      <div className="flex flex-row items-center gap-2 text-[12px]">
        {icon}
        <span className="min-w-0 truncate font-medium text-ink">{c.name}</span>
        {c.workflow && <span className="shrink-0 text-[10.5px] text-ink-faint">{c.workflow}</span>}
        <div className="flex-1" />
        <span className="shrink-0 font-mono text-[11px] text-ink-muted">{dur(c)}</span>
        {c.url && (
          <button type="button" onClick={() => void openInBrowser(c.url!)} className="flex shrink-0 flex-row items-center gap-0.5 text-[11.5px] text-copper hover:underline">
            <span>log</span>
            <ExternalLink size={10} />
          </button>
        )}
      </div>
      {hints.map((r) => (
        <span key={r.repo} className="pl-5 text-[11px] text-ink-faint">
          {`mentions ${r.repo}${r.prs[0] ? ` · ${r.prs[0].item.key} ${r.prs[0].info?.state === "draft" ? "draft, " : ""}${ciLabel(r.prs[0].ci)}` : ""}`}
        </span>
      ))}
    </div>
  );
}
