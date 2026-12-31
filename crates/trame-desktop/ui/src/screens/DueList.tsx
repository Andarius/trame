// Adapted from Trame app/web/src/app/DueList.tsx (licenses/trame-MIT.txt).
import { type MouseEvent, useEffect, useMemo, useState } from "react";
import { setMark, todayMark } from "../page/todo-marks";
import { type BoardData, type DueTodo, getPage, updatePage } from "../api";
import { PageIcon, pageGlyph, useTagVocab } from "../sessions/session-chips";
import { sectionOrder, TAG_SECTIONS_CODEC, TAG_SECTIONS_KEY } from "../sessions/tag-sections";
import { GroupMenu } from "../term/GroupMenu";
import { useLocalStorage } from "../term/preferences";
import { resumeInTerminals } from "../term/resume-cards";
import { repoName, useRepoNames } from "../term/term-api";
import { GROUP_HEAD } from "../term/TermCards";
import { FolderIcon, FoldMark } from "../ui/icons";
import { EntityIcon, FoldLabel, SECTION_LABEL, SET_CODEC, usePreference } from "./controls";

import { DUE_LEVELS, type DueGroup, type DueGrouping, dueIds, groupDue, shownDue } from "./due-groups";
import { dueLabel, dueTone } from "./due-label";

const GROUPING_LABEL: Record<DueGrouping, string> = {
  tree: "Project › repo",
  project: "Project",
  story: "Story",
  storytree: "Project › story",
  tag: "Tag",
  when: "When",
  none: "No grouping",
};
const WHEN_LABEL = { late: "LATE", soon: "NEXT 3 DAYS", later: "LATER" } as const;
const TONE_TEXT = { late: "text-blocked", soon: "text-wait", later: "text-ink-faint" } as const;

const countLabel = (late: number, all: number) => (late ? `${late} late${late < all ? ` · ${all}` : ""}` : `${all}`);
const rowKey = (d: DueTodo) => `${d.page_id}:${d.block_id ?? d.text}`;
const ACTION =
  "whitespace-nowrap rounded-md px-1.5 py-0.5 text-[12px] text-ink-muted hover:bg-hover hover:text-ink disabled:opacity-40";

// ticks the selected todos on their pages, stamped like a click in the editor
async function markDone(todos: DueTodo[]) {
  const byPage = new Map<string, Set<string>>();
  for (const d of todos) if (d.block_id) byPage.set(d.page_id, (byPage.get(d.page_id) ?? new Set()).add(d.block_id));
  await Promise.all(
    [...byPage].map(async ([pageId, ids]) => {
      const page = await getPage(pageId);
      const content = page.content.map((b) =>
        b.type === "todo" && !b.done && ids.has(b.id ?? "")
          ? { ...b, done: true, text: setMark(b.text, "completed_at", todayMark()) }
          : b,
      );
      await updatePage(pageId, { content });
    }),
  );
}

// The workspace sidebar's DUE section: dated todos, soonest first, grouped as the agents list groups agents, or by when
export function DueList({
  due,
  board,
  onOpenPage,
  onOpenCard,
  onOpenTerminals,
  refreshDue,
}: {
  due: DueTodo[];
  board: BoardData | null;
  onOpenPage: (id: string, block?: string | null) => void;
  refreshDue: () => void;
  onOpenCard: (card: string, block?: string | null) => void;
  onOpenTerminals: (card: string) => void;
}) {
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [anchor, setAnchor] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [grouping, setGrouping] = usePreference<DueGrouping>(
    "trame:dueGrouping",
    "none",
    (s) => (s in DUE_LEVELS ? s as DueGrouping : "none"),
  );
  const [foldedGroups, setFoldedGroups] = usePreference("trame:dueFolded", new Set<string>(), SET_CODEC.decode, SET_CODEC.encode);
  const [folded, setFolded] = usePreference("trame:dueFold", false, (s) => s === "true");
  const lateCount = due.filter((d) => dueTone(d.due) === "late").length;
  const vocab = useTagVocab();
  const [keptSections] = useLocalStorage(TAG_SECTIONS_KEY, [] as string[], TAG_SECTIONS_CODEC);
  const dueCards = new Set(due.map((d) => d.card_id));
  const repos = useRepoNames(board?.sessions.filter((s) => dueCards.has(s.id)).map((s) => s.repo_path) ?? []);
  const projectOf = (id: string) => board?.projects.find((p) => p.id === id);
  const pageOf = (id: string) => board?.pages.find((p) => p.id === id);
  const nameOf = (kind: DueGroup["kind"], id: string) =>
    kind === "project"
      ? projectOf(id)?.name ?? ""
      : kind === "story"
      ? pageOf(id)?.title ?? ""
      : kind === "tag"
      ? vocab?.get(id)?.label ?? id
      : kind === "when"
      ? WHEN_LABEL[id as keyof typeof WHEN_LABEL]
      : id;
  const groups = useMemo(() => {
    const order = sectionOrder(keptSections, vocab?.values() ?? []);
    return groupDue(due, DUE_LEVELS[grouping], dueIds(board, order, repoName, dueTone), nameOf, order);
    // `repos` changes when the folders' repo names arrive
  }, [due, board, grouping, keptSections, vocab, repos]);

  // rendered order, so a Shift range follows what's on screen; a folded todo is never acted on
  const ordered = grouping === "none" ? due : shownDue(groups, foldedGroups);
  const picked = ordered.filter((d) => selected.has(rowKey(d)));
  const cards = [...new Set(picked.flatMap((d) => (d.card_id ? [d.card_id] : [])))];

  // drop selections whose todo left the list (done elsewhere, date moved)
  useEffect(() => {
    const live = new Set(due.map(rowKey));
    setSelected((prev) =>
      [...prev].every((k) => live.has(k)) ? prev : new Set([...prev].filter((k) => live.has(k))),
    );
  }, [due]);

  useEffect(() => {
    if (!selected.size) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setSelected(new Set());
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [selected.size]);

  const select = (d: DueTodo, e: MouseEvent) => {
    const k = rowKey(d);
    if (e.shiftKey && anchor) {
      const keys = ordered.map(rowKey);
      const [a, b] = [keys.indexOf(anchor), keys.indexOf(k)].sort((x, y) => x - y);
      if (a >= 0) return setSelected(new Set(keys.slice(a, b + 1)));
    }
    const next = new Set(selected);
    if (next.has(k)) next.delete(k);
    else next.add(k);
    setSelected(next);
    setAnchor(k);
  };

  const run = async (action: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
      setSelected(new Set());
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const doneSelected = () =>
    run(async () => {
      await markDone(picked);
      refreshDue();
    });

  // each selected todo's card, in a Trame terminal like the card's own button
  const openSelected = () =>
    run(async () => {
      const failed = await resumeInTerminals(
        cards.map((id) => ({ id, title: board?.sessions.find((s) => s.id === id)?.title ?? id })),
      );
      if (failed.length < cards.length) onOpenTerminals(cards.at(-1)!);
      if (failed.length) throw new Error(`can't resume here: ${failed.map((c) => c.title).join(", ")}`);
    });

  const row = (d: DueTodo) => {
    const tone = dueTone(d.due);
    const on = selected.has(rowKey(d));
    return (
      <button
        type="button"
        key={rowKey(d)}
        id={"due-item-" + rowKey(d)}
        aria-pressed={on}
        onMouseDown={(e) => e.shiftKey && e.preventDefault()}
        onClick={(e) => {
          if (e.shiftKey || e.metaKey || e.ctrlKey) {
            return select(d, e);
          }
          // a plain click selects just this todo (the Shift anchor) and opens it
          setSelected(new Set([rowKey(d)]));
          setAnchor(rowKey(d));
          if (d.card_id) onOpenCard(d.card_id, d.block_id);
          else onOpenPage(d.page_id, d.block_id);
        }}
        title={`${d.text} — ${d.page_title}`}
        className={`flex flex-row items-center gap-x-2 rounded-md px-2 py-[5px] text-left ${
          on ? "bg-active-row ring-1 ring-inset ring-copper/50" : "hover:bg-active-row"
        }`}
      >
        <span className={TONE_TEXT[tone]}>⚑</span>
        <span className="min-w-0 flex-1 truncate text-[13px] text-ink">{d.text}</span>
        <span className={`whitespace-nowrap text-[11px] tabular-nums ${TONE_TEXT[tone]}`}>{dueLabel(d.due)}</span>
      </button>
    );
  };

  // a group's header folds it; one inside another is a lighter line, its todos beside a rule
  const group = (g: DueGroup, inner = false) => {
    const closed = foldedGroups.has(g.key);
    const late = g.all.filter((d) => dueTone(d.due) === "late").length;
    const story = g.kind === "story" && g.id ? pageOf(g.id) : undefined;
    const name = g.id ? nameOf(g.kind, g.id) : `No ${g.kind}`;
    const rows = (
      <>
        {g.groups.map((n) => group(n, true))}
        {g.todos.map(row)}
      </>
    );
    return (
      <div key={g.key} className={`flex shrink-0 flex-col gap-0.5 ${inner ? "" : "pb-1.5"}`}>
        <button
          type="button"
          id={`due-group-${g.key}`}
          aria-expanded={!closed}
          title={`${closed ? "show" : "hide"} the todos of ${name}`}
          onClick={() => {
            const next = new Set(foldedGroups);
            if (!next.delete(g.key)) next.add(g.key);
            setFoldedGroups(next);
          }}
          className={`group/fold text-left hover:text-ink-soft ${
            inner ? "flex flex-row items-center gap-1.5 px-2 pt-0.5 text-[11.5px] text-ink-faint" : GROUP_HEAD
          }`}
        >
          {g.kind === "project" && g.id && <EntityIcon icon={projectOf(g.id)?.icon} size={14} />}
          {g.kind === "repo" && <FolderIcon size={12} />}
          {story && <PageIcon icon={story.icon} glyph={pageGlyph(story.kind, story.mark_role)} size={inner ? 10 : 12} />}
          {g.kind === "tag" && g.id && (
            <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: vocab?.get(g.id)?.color ?? "#6b7280" }} />
          )}
          <span className={`min-w-0 truncate ${!inner && g.id && (g.kind === "story" || g.kind === "tag") ? "tracking-normal text-ink-soft" : ""}`}>
            {inner || (g.id && (g.kind === "story" || g.kind === "tag")) ? name : name.toUpperCase()}
          </span>
          <FoldMark folded={closed} />
          <span className={`ml-auto shrink-0 whitespace-nowrap pr-1 text-[10.5px] tracking-normal tabular-nums ${late ? "text-blocked" : "text-ink-faint"}`}>
            {countLabel(late, g.all.length)}
          </span>
        </button>
        {!closed && (inner ? <div className="ml-[13px] flex flex-col gap-0.5 border-l border-line pl-1">{rows}</div> : rows)}
      </div>
    );
  };

  return (
    <div id="due-list" className="group/due flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto px-2">
      <div className={`flex flex-row items-center gap-1 px-2 pb-1.5 pt-4 ${SECTION_LABEL}`}>
        <FoldLabel folded={folded} onToggle={() => setFolded(!folded)}>DUE</FoldLabel>
        <span className="ml-auto opacity-0 group-hover/due:opacity-100">
          <GroupMenu id="due-grouping" value={grouping} options={GROUPING_LABEL} onChange={setGrouping} />
        </span>
        <span
          className={`rounded-full px-1.5 text-[10.5px] tracking-normal tabular-nums ${
            lateCount ? "bg-blocked/15 text-blocked" : "bg-panel text-ink-soft"
          }`}
        >
          {countLabel(lateCount, due.length)}
        </span>
      </div>
      {!folded && picked.length > 0 && (
        <div className="mx-1 mb-1 flex flex-col gap-0.5 rounded-md border border-line bg-panel px-1.5 py-1">
          <div className="flex flex-row items-center">
            <span className="px-1 text-[12px] tabular-nums text-ink-soft">{picked.length} selected</span>
            <button
              className="ml-auto px-1 text-[13px]"
              aria-label="Clear selection"
              title="Clear (Esc)"
              onClick={() => setSelected(new Set())}
            >
              ✕
            </button>
          </div>
          <div className="flex flex-row items-center gap-1">
            <button
              type="button"
              className={ACTION}
              id="due-open-terminal"
              disabled={busy || !cards.length}
              title={cards.length
                ? `Resume ${cards.length === 1 ? "its card" : `${cards.length} cards`} in Trame terminals`
                : "None of these todos is on a card"}
              onClick={() => void openSelected()}
            >
              Open terminal
            </button>
            <button id="due-mark-done" type="button" className={ACTION} disabled={busy} onClick={doneSelected}>
              Mark done
            </button>
          </div>
        </div>
      )}
      {error && <div className="px-2 pb-1 text-[11.5px] text-blocked">{error}</div>}
      {!folded && !due.length && <span className="p-2 text-xs text-ink-muted">Nothing due this week.</span>}
      {!folded && (grouping === "none" ? due.map(row) : groups.map((g) => group(g)))}
    </div>
  );
}
