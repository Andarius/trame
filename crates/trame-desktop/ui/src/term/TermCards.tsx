// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

// Adapted from Trame app/web/src/term/TermCards.tsx (licenses/trame-MIT.txt).

import { useEffect, useMemo, useRef, useState } from "react";
import { type BoardData, type BoardPage, type ClaudeSession, ensureTag, moveCardToProject, setCardTags, type SessionSource } from "../api";
import { PageIcon, pageGlyph, TagChips, useTagVocab } from "../sessions/session-chips";
import { moveSection, sectionOf, sectionOrder, sortSections, TAG_SECTIONS_CODEC, TAG_SECTIONS_KEY } from "../sessions/tag-sections";
import { sessionTagKeys } from "../tree";
import { type HostRef, useView } from "../reconciler";
import { useRefreshAt } from "../app/clock";
import { RecentList } from "../agents/RecentList";
import { archiveSession } from "../agents/scan";
import { deleteRun, runToTerminal, terminalToRun, useAgentRuns } from "../agents/agent-run";
import type { RunSummary } from "../agents/agent-run-state";
import { movable, moveLabel } from "../agents/move";
import { MoveDialog } from "../agents/MoveRun";
import { AccountDot } from "../agents/claude-accounts";
import { type AgentPresence, type Live } from "../agents/presence";
import { AgentHeading, AgentList, selectedAgentRow, selectionBar } from "./AgentList";
import { activity, type AgentChoice, isRun, type ListedSession, RUN, runSession, shortModel } from "./agent-inbox";
import { GroupMenu } from "./GroupMenu";
import { Elapsed } from "../app/WorkingNow";
import { ActionMenu, type ActionItem, MOD } from "../ui/ActionMenu";
import { AgentViewIcon, ArchiveIcon, CloseIcon, DetachIcon, DeviceIcon, FolderIcon, FoldMark, ForkIcon, HandoffIcon, LinkIcon, MoonIcon, MoveMachineIcon, NestIcon, PinIcon, PlayIcon, PlusIcon, PopOutIcon, RestartIcon, StopIcon, TagIcon, TerminalIcon } from "../ui/icons";
import { TagEditor } from "../ui/TagEditor";
import { fmtMem } from "../ui/ui";
import Icon from "../components/lucide";
import { AgentIcon, appConfirm, EntityIcon, MenuRow, Popover, PresenceDot, SECTION_LABEL } from "./controls";
import { BOOL_CODEC, enumCodec, SET_CODEC, useLocalStorage } from "./preferences";
import { AdviceCard, ChildCard, ForkCard, SubagentCard, useChildHover, WorkerCard } from "./ChildCard";
import { LinkCardDialog } from "./LinkCardDialog";
import { FLEET_POLL_MS, type RemoteAgent, useFleet, usePolledItems } from "./fleet";
import { NewTerminalDialog } from "./NewTerminalDialog";
import { RestartAgy } from "./RestartAgy";
import { RelayAwaiting, RelayPeers, useDismissed } from "./RelayLines";
import { relayLinks } from "./relay-model";
import { ownWorkers } from "./attention";
import { advicesBySubagent, type ForkRun, loadForks, runsBySession, subagentName, usePolledRuns } from "./children";
import { type FollowUp, followUpsOf, openCount, useFollowStarted } from "./follow-ups";
import { FollowBar } from "./FollowBar";
import { dismissHandoff, type Handoff, HandoffTo, handoffAgent, handoffTitle, useHandoffFrom, useHandoffs } from "./handoff";
import { FOLD_OLDER, foldAfterMs, useFoldOlder } from "./fold-older";
import { shellProject } from "./project-for";
import { claudeEnv, forkCommand } from "./shell-quote";
import { type Advice, ALL_AGENTS, closeFork, closeTerminal, liveCwd, droppedOutside, handOff, popOutGroup, repoName, setTermDrag, setTermProject, showGroupPopout, interruptTerminal, leaves, listTerms, openTerminal, restartTerminal, resumeTerminal, revealTerminal, type Subagent, suspendTerminal, sessionLabel, type TermInfo, type TermSession, useRelayGraph, useRepoNames, useTermDock, useTermSessions, useUnseenTerms } from "./term-api";

// by project with a folder per repo, by project and repo, by project (the repo on each agent's line), by story, by
// project with a folder per story, by tag, or not at all
const GROUPINGS = ["tree", "paths", "project", "story", "storytree", "tag", "none"] as const;
type Grouping = typeof GROUPINGS[number];
const GROUPING_LABEL: Record<Grouping, string> = {
  tree: "Project › repo",
  paths: "Project / repo",
  project: "Project",
  story: "Story",
  storytree: "Project › story",
  tag: "Tag",
  none: "No grouping",
};
const SPACINGS = ["comfortable", "compact"] as const;
type Spacing = typeof SPACINGS[number];
const SPACING_LABEL: Record<Spacing, string> = { comfortable: "Comfortable", compact: "Compact" };
// plain shells (no agent in them): a folded section at the bottom, or not listed at all
const SHELLS = ["show", "hide"] as const;
type Shells = typeof SHELLS[number];
const SHELLS_LABEL: Record<Shells, string> = { show: "Folded section", hide: "Hidden" };
// working agents' rows: a tinted background, or none
const TINTS = ["live", "copper", "off"] as const;
type Tint = typeof TINTS[number];
const TINT_LABEL: Record<Tint, string> = { live: "Green", copper: "Copper", off: "Off" };
const TINT_BG: Record<Tint, string> = { live: "rounded-md bg-live/[0.10]", copper: "rounded-md bg-copper/[0.12]", off: "" };

const SAMPLE = [
  { name: "invoice-export", project: "Acme", repo: "api", story: "Invoice export", tag: "release:2.4", what: "sonnet · working", working: true },
  { name: "landing-copy", project: "Acme", repo: "web", story: "Spring launch", tag: "release:2.5", what: "idle", working: false },
  { name: "cluster-upgrade", project: "Atlas", repo: "infra", story: "Cluster upgrade", tag: "release:2.4", what: "opus · working", working: true },
];

// The Terminals view's sidebar column: the agents running in Trame's shells (and outside it, from their card's
// presence), grouped by project or not at all. With `popout`, the list of an agents' window (TermGroupPopout).
export function TermCards(
  {
    board,
    presence,
    selected,
    selectedProject,
    all,
    selectedTerm,
    recent,
    history,
    onSelectAll,
    onSelectTerm,
    onSelect,
    onSelectProject,
    onSelectRecent,
    onSelectHistory,
    agentRun,
    onSelectAgent,
    relayShown,
    onSelectRelay,
    popout,
  }: {
    board: BoardData | null;
    presence: AgentPresence;
    selected: string | null;
    selectedProject: string | null; // its project shells are shown (selected is then null)
    all: boolean; // every shell is shown (selected and selectedProject are then null)
    selectedTerm: string | null; // the shell of an agent session (the others are then null)
    onSelectAll: () => void;
    onSelectTerm: (term: string, name: string) => void; // Ctrl/⌘ held: opens it as a side tab
    onSelect: (card: string | null) => void;
    onSelectProject: (project: string) => void;
    recent: string | null; // the past session shown
    history: boolean; // All sessions is shown
    onSelectRecent: (s: ClaudeSession) => void;
    onSelectHistory: () => void;
    agentRun: string | null; // the agent-view run shown
    onSelectAgent: (run: string) => void;
    relayShown?: boolean; // the relay map is shown
    onSelectRelay?: (link: string | null) => void; // shows the relay map, on that link
    // an agents' window: only its agents, no main-window sections; + opens its dock's dialog
    popout?: { only: (x: TermSession) => boolean; onNew: () => void };
  },
) {
  const { terms: dockTerms, tabs, out, drag } = useTermDock();
  const relay = useRelayGraph();
  const [dismissed, dismiss] = useDismissed();
  const links = useMemo(() => relayLinks(relay, dismissed), [relay, dismissed]);
  // the window this list is in: rows reveal and open shells there
  const win = useView();
  // projects whose agents are in a window of their own (TermGroupPopout)
  const popped = new Set(popout ? [] : Object.values(out).flatMap((o) => (o.group ? [o.group] : [])));
  const [grouping, setGrouping] = useLocalStorage<Grouping>("trame:termGrouping", "tree", enumCodec(GROUPINGS));
  const [spacing, setSpacing] = useLocalStorage<Spacing>("trame:termSpacing", "comfortable", enumCodec(SPACINGS));
  const [tint, setTint] = useLocalStorage<Tint>("trame:termRunningTint", "live", enumCodec(TINTS));
  const [shells, setShells] = useLocalStorage<Shells>("trame:termShells", "show", enumCodec(SHELLS));
  const [shellsOpen, setShellsOpen] = useLocalStorage("trame:termShellsOpen", false, BOOL_CODEC);
  const gap = spacing === "compact" ? "gap-0" : "gap-1";
  const byProject = grouping !== "none";
  const vocab = useTagVocab();
  const [keptSections, setKeptSections] = useLocalStorage(TAG_SECTIONS_KEY, [] as string[], TAG_SECTIONS_CODEC);
  // group headers folded (keyed by grouping:key)
  const [folded, setFolded] = useLocalStorage("trame:termFolded", new Set<string>(), SET_CODEC);
  const flip = (set: Set<string>, save: (v: Set<string>) => void, k: string) => {
    const next = new Set(set);
    if (!next.delete(k)) next.add(k);
    save(next);
  };
  // agents kept at the top of the list, by session id
  const [pinned, setPinned] = useLocalStorage("trame:termPinned", new Set<string>(), SET_CODEC);
  // pinned first in their own section, never folded with the idle ones
  const [sectionPinned, setSectionPinned] = useLocalStorage("trame:termSectionPinned", new Set<string>(), SET_CODEC);
  const pinOf = (x: TermSession) => pinned.has(x.id) ? "top" as const : sectionPinned.has(x.id) ? "section" as const : null;
  // one pin per agent: the other kind is dropped
  const pin = (x: TermSession, kind: "top" | "section") => {
    const [mine, save, other, saveOther] = kind === "top"
      ? [pinned, setPinned, sectionPinned, setSectionPinned]
      : [sectionPinned, setSectionPinned, pinned, setPinned];
    flip(mine, save, x.id);
    if (other.has(x.id)) flip(other, saveOther, x.id);
  };
  const started = useFollowStarted();
  const [menuFor, setMenuFor] = useState<string | null>(null); // the project right-clicked for a new terminal
  const [newOpen, setNewOpen] = useState(false);
  const [linkFor, setLinkFor] = useState<string | null>(null); // the shell to link to a card
  const [moveFor, setMoveFor] = useState<{ term: string; session: string; agent: "claude" | "codex" } | null>(null); // the shell whose conversation goes to another machine
  const [menu, setMenu] = useState<string | null>(null); // the agent row right-clicked
  const [restartFor, setRestartFor] = useState<string | null>(null); // the Gemini row whose menu shows Restart with…
  const [handoffFor, setHandoffFor] = useState<string | null>(null); // the row whose menu shows Hand off to…
  const [tagsFor, setTagsFor] = useState<string | null>(null); // the agent row whose tags are being edited
  const handoffs = useHandoffs();
  const handoffFrom = useHandoffFrom();
  const shownTerm = useRef(selectedTerm);
  shownTerm.current = selectedTerm;
  const [menuAt, setMenuAt] = useState<{ x: number; y: number } | undefined>(); // where it was right-clicked
  const leftOverButton = useRef<HostRef>(null);
  const { live } = presence;
  const agentOf = new Map<string, Live>(live.map((l) => [l.a.session_id, l]));
  const cardOf = new Map(board?.sessions.map((s) => [s.id, s]));
  const knownProjects = new Set(board?.projects.map((p) => p.id));
  // the agent view's runs (not a bot's) listed among the agents, as stand-in shells `run:<id>`
  const viewRuns = useAgentRuns(!popout).filter((r) => !r.bot);
  const shellSessions = useTermSessions();
  const unseen = useUnseenTerms();
  const termSessions: ListedSession[] = [...shellSessions, ...viewRuns.map(runSession)];
  // a shell opened before its agent's card existed: linked through the agent's session id
  const byAgent = new Map([
    ...(board?.sessions.flatMap((s): [string, string][] => (s.claude_id ? [[s.claude_id, s.id]] : [])) ?? []),
    ...live.flatMap((l): [string, string][] => (l.a.agent_id ? [[l.a.agent_id, l.a.session_id]] : [])),
  ]);
  // Shells started elsewhere have no dock tab yet. Resolve their folders without opening them.
  const missing = new Set(shellSessions.filter((x) => !dockTerms[x.term]).map((x) => x.term));
  const loose = usePolledItems(listTerms, FLEET_POLL_MS, !popout && missing.size > 0);
  const terms = { ...dockTerms, ...Object.fromEntries(viewRuns.map((r) => [`${RUN}${r.id}`, runInfo(r)])) };
  for (const t of loose) if (missing.has(t.id) && !t.exited) terms[t.id] = t;
  for (const x of termSessions) {
    const t = terms[x.term], c = byAgent.get(x.id);
    if (t && !t.card && c) terms[x.term] = { ...t, card: c };
  }
  // a child row's hover card (subagent, /advices run, worker, fork), by row key; the rows fill it as they render
  const nav = useRef<HostRef>(null);
  const hover = useChildHover();
  const cards = new Map<string, () => React.ReactNode>();
  const fleet = useFleet();
  // each agent's /fork jobs, /advices runs and subagents (polled with the Runs tool window)
  const runs = runsBySession(usePolledRuns(shellSessions.filter((x) => x.agent === "claude").map((x) => x.id)), shellSessions);
  // by shell, the forks attached in one whose agent runs in a shell too: under that agent, unless detached (kept by job)
  const [detached, setDetached] = useLocalStorage("trame:termDetachedForks", new Set<string>(), SET_CODEC);
  const forkShells = new Map(shellSessions.flatMap((parent) =>
    (runs.get(parent.id)?.forks ?? []).flatMap((f) => (f.term ? [[f.term, { f, parent }] as const] : []))));
  const topLevel = (f: ForkRun) => !!f.term && detached.has(f.job);
  const setTopLevel = (f: ForkRun, on: boolean) => {
    const known = new Set([...runs.values()].flatMap((r) => r.forks.map((x) => x.job)));
    const next = new Set([...detached].filter((job) => known.has(job) && job !== f.job));
    setDetached(on ? next.add(f.job) : next);
  };
  // the hooks report model, step and question per card: an agent gets its shell's card's
  const liveOf = (x: TermSession) => {
    const c = terms[x.term]?.card;
    return c ? agentOf.get(c) : undefined;
  };
  const isWaiting = (x: TermSession) => !!x.waiting || liveOf(x)?.state === "waiting";
  // each follow-up an agent was started on, by its shell: that agent's state is the item's progress
  const followUps = (x: TermSession) => followUpsOf(x, started, terms, termSessions, isWaiting);
  // agents in their project's own window are listed there, not here
  const inWindow = (x: TermSession) => !!out[x.term]?.group;
  // a nested row has no rows under it: a fork of a nested fork is listed on its own
  const nested = (x: TermSession): boolean => {
    const fork = forkShells.get(x.term);
    return !!fork && !topLevel(fork.f) && !nested(fork.parent);
  };
  const labelOf = (x: TermSession) => forkShells.get(x.term)?.f.intent || sessionLabel(x);
  const local = termSessions.filter((x) => popout ? popout.only(x) : !inWindow(x));
  // idle agents whose follow-ups have waited over a day: last in their section, the AGENTS header's menu suspends them
  const left = (x: TermSession) =>
    !x.busy && !isWaiting(x) && liveOf(x)?.state !== "working" && !sectionPinned.has(x.id) && isLeftOver(x, openCount(followUps(x)));
  const running = local.filter((x) => !nested(x))
    .sort((a, b) => Number(sectionPinned.has(b.id)) - Number(sectionPinned.has(a.id)) || Number(isWaiting(b)) - Number(isWaiting(a)) || Number(left(a)) - Number(left(b)) || seen(b) - seen(a));
  const pins = running.filter((x) => pinned.has(x.id));
  // idle past the cut-off: folded into one row at the bottom of their section, opened per section until a reload
  const [foldOlder] = useFoldOlder();
  const [olderOpen, setOlderOpen] = useState(new Set<string>());
  const older = (x: TermSession) =>
    !x.busy && !isWaiting(x) && liveOf(x)?.state !== "working" && !sectionPinned.has(x.id) && seen(x) > 0 &&
    Date.now() - seen(x) > foldAfterMs(foldOlder);
  // in its folder or story: neither folded away nor suspended
  const inPlace = (x: TermSession) => !older(x) && !x.suspended;
  const leftOver = running.filter((x) => !pinned.has(x.id) && left(x));
  // the next time an agent with follow-ups turns left over
  const now = Date.now();
  useRefreshAt(Math.min(
    ...running.filter((x) => seen(x) > 0 && openCount(followUps(x)) > 0).map((x) => seen(x) + LEFT_OVER_MS + 1)
      .filter((at) => at > now),
  ));
  // as the dock: the card's project, else the shell's own, else its folder's
  const projects = new Map(termSessions.map((x) => [x.term, shellProject(board, terms[x.term])]));
  const projectOf = (x: TermSession) => projects.get(x.term) ?? null;
  useRepoNames(Object.values(terms).flatMap((t) => [t.card ? cardOf.get(t.card)?.repo_path : null, t.cwd]));
  // a project's agents by repo: their card's, else the folder their shell started in; a worktree counts as its repo
  const repoOf = (x: TermSession) => {
    const t = terms[x.term];
    return repoName((t?.card && cardOf.get(t.card)?.repo_path) || t?.cwd || null);
  };
  const pageOf = new Map(board?.pages.map((p) => [p.id, p]));
  // an agent's story: the page its card works toward, as in Working now
  const storyOf = (x: TermSession) => {
    const card = terms[x.term]?.card;
    const id = card ? cardOf.get(card)?.page_id : null;
    return (id && pageOf.get(id)) || null;
  };
  const byStoryGroup = grouping === "story";
  const byTagGroup = grouping === "tag";
  // tags as sections: an agent sits in one, by its card's tags (its story's too); the kept ones stay listed while empty
  const tagOrder = sectionOrder(keptSections, vocab?.values() ?? []);
  const cardOfTerm = (term: string) => (terms[term]?.card ? cardOf.get(terms[term].card!) : undefined);
  const tagOfCard = (card: ReturnType<typeof cardOfTerm>) => (card ? sectionOf(sessionTagKeys(card, pageOf), tagOrder) : null);
  const tagLabel = (tag: string) => vocab?.get(tag)?.label ?? tag;
  // the tags on an agent's row; its section already names the one it sits under
  const rowTags = (card: ReturnType<typeof cardOfTerm>) => {
    const section = byTagGroup ? tagOfCard(card) : null;
    return card ? sessionTagKeys(card, pageOf).filter((tag) => tag !== section) : [];
  };
  // one section per project, per project and repo with "Project / repo", per story with "Story", or per tag with "Tag"
  type Group = { key: string; project: string | null; repo: string | null; story: BoardPage | null; tag: string | null; xs: TermSession[] };
  const groups = new Map<string, Group>();
  for (const x of running) {
    if (pinned.has(x.id)) continue;
    const story = byStoryGroup ? storyOf(x) : null;
    const tag = byTagGroup ? tagOfCard(cardOfTerm(x.term)) : null;
    // a story's section names its project; NO STORY gathers every project's
    const project = byStoryGroup ? (story ? (story.client_id ?? projectOf(x)) : null) : byProject && !byTagGroup ? projectOf(x) : null;
    const repo = grouping === "paths" ? repoOf(x) : null;
    const key = byStoryGroup ? `story:${story?.id ?? ""}` : byTagGroup ? `tag:${tag ?? ""}` : byProject ? `${project ?? ""}/${repo ?? ""}` : "all";
    const g = groups.get(key) ?? { key, project, repo, story, tag, xs: [] };
    g.xs.push(x);
    groups.set(key, g);
  }
  if (byTagGroup && !popout) {
    for (const tag of keptSections) {
      const key = `tag:${tag}`;
      if (!groups.has(key)) groups.set(key, { key, project: null, repo: null, story: null, tag, xs: [] });
    }
  }
  // a project whose agents are in their own window keeps its header, pointing there
  if (byProject && grouping !== "paths" && !byStoryGroup && !byTagGroup) {
    for (const project of popped) {
      const key = `${project}/`;
      if (!groups.has(key) && knownProjects.has(project)) groups.set(key, { key, project, repo: null, story: null, tag: null, xs: [] });
    }
  }
  const windowed = (project: string) => popout ? 0 : termSessions.filter((x) => inWindow(x) && out[x.term]?.group === project).length;
  const last = (a: string | null, b: string | null, cmp: (a: string, b: string) => number) =>
    a === b ? 0 : a === null ? 1 : b === null ? -1 : cmp(a, b);
  const latestOf = (xs: TermSession[]) => Math.max(0, ...xs.map(seen));
  // stories: the ones that need you first, then the most recent; NO STORY last
  const sections = byTagGroup ? sortSections([...groups.values()], (g) => g.tag, tagOrder) : [...groups.values()].sort((a, b) =>
    byStoryGroup
      ? last(a.story?.id ?? null, b.story?.id ?? null, () => 0) ||
        Number(b.xs.some(isWaiting)) - Number(a.xs.some(isWaiting)) || latestOf(b.xs) - latestOf(a.xs)
      : last(a.project, b.project, (x, y) => projectName(board, x).localeCompare(projectName(board, y))) ||
        last(a.repo, b.repo, (x, y) => x.localeCompare(y))
  );
  const byRepo = (xs: TermSession[]) => {
    const m = new Map<string | null, TermSession[]>();
    for (const x of xs) m.set(repoOf(x), [...(m.get(repoOf(x)) ?? []), x]);
    return [...m].sort(([a], [b]) => last(a, b, (x, y) => x.localeCompare(y)));
  };
  // a project's agents by story, for "Project › story"; those with none last
  const byStory = (xs: TermSession[]) => {
    const m = new Map<string | null, TermSession[]>();
    for (const x of xs) {
      const k = storyOf(x)?.id ?? null;
      m.set(k, [...(m.get(k) ?? []), x]);
    }
    return [...m].sort(([a], [b]) => last(a, b, (x, y) => (pageOf.get(x)?.title ?? "").localeCompare(pageOf.get(y)?.title ?? "")));
  };
  const storyMark = (story: BoardPage, size: number) => <PageIcon icon={story.icon} glyph={pageGlyph(story.kind, story.mark_role)} size={size} />;
  // the agents of a story section stay listed when their project has a window of its own
  const poppedHere = (project: string | null) => !byStoryGroup && !!project && popped.has(project);
  const label = (project: string | null) => (project ? projectName(board, project).toUpperCase() : "NO PROJECT");
  // an agent dragged onto another project's section moves there, with its card
  const [dropOn, setDropOn] = useState<string | null>(null);
  const moving = drag?.kind === "term" && !isRun(drag.id) && terms[drag.id] ? drag.id : null;
  const canDrop = (project: string | null): project is string =>
    !!moving && !!project && byProject && !byStoryGroup && !byTagGroup && shellProject(board, terms[moving]) !== project;
  // onto a tag's section: its card gets that tag in place of its section's; NO TAG only takes that one off
  const movingCard = moving ? cardOfTerm(moving) : undefined;
  const movingTag = tagOfCard(movingCard);
  const canDropTag = (tag: string | null) =>
    byTagGroup && !!movingCard && movingTag !== tag && (tag !== null || movingCard.tags.includes(movingTag!));
  const droppable = (project: string | null, tag: string | null) => (byTagGroup ? canDropTag(tag) : canDrop(project));
  const tagTo = (tag: string | null) => {
    if (!movingCard) return;
    void setCardTags(movingCard, moveSection(movingCard.tags, movingTag, tag))
      .catch((e: Error) => setLaunchError(`tagging ${movingCard.title}: ${e.message}`));
  };
  // "New section": a tag (found or made) kept listed while empty
  const [sectionName, setSectionName] = useState<string | null>(null);
  const addSection = async () => {
    const label = sectionName?.trim();
    setSectionName(null);
    if (!label) return;
    try {
      const { key } = await ensureTag(label);
      setKeptSections((kept) => (kept.includes(key) ? kept : [...kept, key]));
    } catch (e) {
      setLaunchError(`adding the section: ${e instanceof Error ? e.message : String(e)}`);
    }
  };
  const newSection: ActionItem = {
    id: "new-section",
    label: "New section…",
    icon: <PlusIcon />,
    run: () => (setGrouping("tag"), setSectionName("")),
    group: -1,
    title: "a section is a tag: an agent dropped on it gets the tag on its card",
  };
  const moveTo = (id: string, project: string) => {
    const card = terms[id]?.card ? cardOf.get(terms[id].card!) : undefined;
    void Promise.all([setTermProject(id, project), card && card.client_id !== project ? moveCardToProject(card, project) : null])
      .catch((e: Error) => console.error(`moving ${id} to ${project}: ${e.message}`));
  };
  // agents running in a terminal outside Trame: a card's presence with no shell here, waiting ones first
  const shelled = new Set(Object.values(terms).map((t) => t.card));
  const outside = popout ? [] : live.filter((l) => cardOf.has(l.a.session_id) && !shelled.has(l.a.session_id)).sort((a, b) =>
    Number(b.state === "waiting") - Number(a.state === "waiting")
  );
  const selectedCard = selected ? cardOf.get(selected) : undefined;
  // an agents' window: the shells of its own tabs
  const held = new Set(tabs.flatMap((t) => leaves(t.root)));
  const everyShell = Object.values(terms).filter((t) => !popout || held.has(t.id));
  // shells with no agent in them, running ones first
  const agentTerms = new Set(termSessions.map((x) => x.term));
  const plain = everyShell.filter((t) => !agentTerms.has(t.id)).sort((a, b) => Number(a.exited) - Number(b.exited));

  const closeShell = async (term: string) => {
    if (!(await appConfirm("Close this shell? The agent running in it stops.", "Close", win))) return;
    setLaunchError(await closeTerminal(term) ?? "");
  };
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const archiveSource = (agent: string): SessionSource | null =>
    agent === "claude" || agent === "codex" || agent === "agy" || agent === "vibe" ? agent : null;
  const closeAndArchiveShell = async (x: Pick<TermSession, "term" | "id" | "agent" | "asleep">) => {
    const source = archiveSource(x.agent);
    if (!source || !UUID_RE.test(x.id)) return;
    const msg = x.asleep
      ? "Close and archive this agent? The conversation leaves Recent (still in All sessions)."
      : "Close and archive this shell? The agent stops and the conversation leaves Recent (still in All sessions).";
    if (!(await appConfirm(msg, "Archive", win))) return;
    setLaunchError(await closeTerminal(x.term) ?? "");
    await archiveSession({ claudeId: x.id, source }, true).catch((e: Error) => setLaunchError(e.message));
  };
  // a fork runs in Claude's background service: closing it stops it there, with the shell it is open in
  const endFork = async (f: ForkRun, archive: boolean) => {
    const msg = archive
      ? "Close and archive this fork? Its agent stops and the conversation leaves Recent (still in All sessions)."
      : "Close this fork? Its agent stops. The conversation stays in Recent, to resume.";
    if (!(await appConfirm(msg, archive ? "Archive" : "Close", win))) return;
    setLaunchError(await (f.term ? closeTerminal(f.term) : closeFork(f.job)) ?? "");
    if (archive) await archiveSession({ claudeId: f.id, source: "claude" }, true).catch((e: Error) => setLaunchError(e.message));
    loadForks();
  };
  const STAY = "Conversations stay in Recent, to resume.";
  const plural = (n: number) => (n === 1 ? "agent" : "agents");
  const agentsN = (n: number) => `${n} ${plural(n)}`;
  const sessionOf = new Map(termSessions.map((x) => [x.term, x]));
  // a shell's state in a close confirmation: the ones that need you or work come first
  const shellState = (id: string): [number, string, string] => {
    const x = sessionOf.get(id);
    if (x?.waiting) return [0, "needs you", "text-wait"];
    if (x?.failed) return [0, "failed", "text-blocked"];
    if (x?.busy) return [1, "working", "text-live"];
    if (x?.asleep) return [3, x.suspended ? "suspended" : "not resumed", "text-ink-faint"];
    return [2, x ? "idle" : terms[id]?.exited ? "exited" : "shell", "text-ink-muted"];
  };
  const shellList = (ids: string[]) => (
    <div className="flex max-h-[240px] flex-col overflow-y-auto rounded-md border border-line py-1">
      {[...ids].sort((a, b) => shellState(a)[0] - shellState(b)[0]).map((id) => {
        const x = sessionOf.get(id);
        const [, state, tone] = shellState(id);
        const cwd = terms[id]?.cwd ?? "";
        return (
          <div key={id} className="flex flex-row items-center gap-2 px-2.5 py-1 text-[12px]" title={cwd}>
            <span className="min-w-0 flex-1 truncate text-ink-soft">{x ? sessionLabel(x) : terms[id]?.title ?? "shell"}</span>
            <span className="max-w-[40%] shrink-0 truncate text-[11px] text-ink-faint">{cwd.split("/").slice(-2).join("/")}</span>
            <span className={`w-[72px] shrink-0 text-right text-[11px] ${tone}`}>{state}</span>
          </div>
        );
      })}
    </div>
  );
  // asks first, listing the shells it will close
  const closeShells = async (ids: string[], msg = `Close these ${agentsN(ids.length)}? ${STAY}`) => {
    if (!(await appConfirm(msg, "Close all", win, shellList(ids)))) return;
    const failed = await Promise.all(ids.map((id) => (isRun(id) ? deleteRun(id.slice(RUN.length)).then(() => null) : closeTerminal(id))));
    setLaunchError(failed.find((e) => e) ?? "");
  };
  // a header's right-click menu: close the sleeping agents under it, or all of them
  // one failure (an agent that cannot be suspended) doesn't stop the others
  const suspendAll = async (terms: string[]) => {
    const failed = (await Promise.allSettled(terms.map(suspendTerminal))).find((r) => r.status === "rejected");
    if (failed) setLaunchError(String((failed as PromiseRejectedResult).reason?.message ?? failed));
  };
  const closeAgentsMenu = (xs: TermSession[], where = "", first: ActionItem[] = []) => {
    const sleeping = xs.filter((x) => x.asleep).map((x) => x.term);
    const engaged = xs.filter((x) => x.busy || x.waiting).length;
    // awake agents not working nor waiting on you: stopped to free memory, each resumes on Enter in its tab
    const idle = xs.filter((x) => !isRun(x.term) && !x.asleep && !x.busy && !isWaiting(x) && liveOf(x)?.state !== "working");
    const rss = idle.reduce((sum, x) => sum + (x.rss ?? 0), 0);
    const items: ActionItem[] = [
      ...first,
      {
        id: "suspend-idle",
        label: `Suspend idle agents${idle.length ? ` (${idle.length})` : ""}`,
        icon: <MoonIcon />,
        run: idle.length ? () => void suspendAll(idle.map((x) => x.term)) : undefined,
        saves: rss > 0 ? `−${fmtMem(rss)}` : undefined,
        group: 0,
        title: "stop the agents not working nor waiting on you to free their memory; each resumes on Enter in its tab",
      },
      {
        id: "close-sleeping",
        label: `Close sleeping agents${sleeping.length ? ` (${sleeping.length})` : ""}`,
        icon: <MoonIcon />,
        run: sleeping.length ? () => void closeShells(sleeping, `Close the ${sleeping.length} sleeping ${plural(sleeping.length)}${where}? ${STAY}`) : undefined,
        group: 1,
        title: "close the shells of suspended agents and of those not resumed since launch",
      },
      {
        id: "close-all",
        label: `Close all agents${xs.length ? ` (${xs.length})` : ""}`,
        icon: <CloseIcon />,
        run: xs.length
          ? () => void closeShells(xs.map((x) => x.term), `Close all ${agentsN(xs.length)}${where}?${
            engaged ? ` ${engaged} ${engaged === 1 ? "is" : "are"} working or waiting on you.` : ""
          } ${STAY}`)
          : undefined,
        tone: "danger",
        group: 2,
        title: "close their shells; running agents stop",
      },
    ];
    return (
      <ActionMenu head={{ label: `${agentsN(xs.length)} · ${xs.length - sleeping.length} awake` }} items={items} done={() => setMenu(null)} />
    );
  };
  // the SHELLS header's right-click menu
  const shellsMenu: ActionItem[] = [{
    id: "close-shells",
    label: `Close all shells (${plain.length})`,
    icon: <CloseIcon />,
    run: () => void closeShells(plain.map((t) => t.id), `Close the ${plain.length} shell${plain.length === 1 ? "" : "s"} with no agent in them?`),
    tone: "danger",
    group: 0,
    title: "close every shell with no agent in it",
  }];
  const openMenu = (key: string) => (e: { preventDefault: () => void; clientX: number; clientY: number }) => {
    e.preventDefault();
    setMenuAt({ x: e.clientX, y: e.clientY });
    setMenu(key);
  };
  const row = (key: string, active: boolean, onClick: () => void, children: React.ReactNode) => (
    <button
      key={key}
      id={key.startsWith("out:") ? `agent-card-${key.slice(4)}` : key.startsWith("term:") ? `term-agent-${key.split(":")[1]}` : key.startsWith("run:") ? `agent-run-${key.slice(4)}` : undefined}
      type="button"
      onClick={onClick}
      aria-pressed={active}
      className={`relative flex w-full flex-col rounded-md border px-2 ${spacing === "compact" ? "py-1" : "py-2"} text-left text-[12.5px] ${
        active ? `${selectedAgentRow} font-medium` : "border-transparent text-ink-muted hover:text-ink-soft"
      }`}
    >
      {active && <span className={selectionBar} />}
      {children}
    </button>
  );
  const showSession = (x: TermSession) => {
    if (isRun(x.term)) return onSelectAgent(x.term.slice(RUN.length));
    onSelectTerm(x.term, sessionLabel(x));
    void revealTerminal(x.term, win).catch((e: Error) => setLaunchError(e.message));
  };
  const lineRepo = (x: TermSession, flat: boolean) => flat || (grouping !== "tree" && grouping !== "paths") ? repoOf(x) : null;
  // under an agent: who takes its work over once its handoff is written, or why that failed (a click dismisses it)
  // `x`'s work handed to `to`: its document written, the new shell started, then `x` exited
  const startHandoff = (x: TermSession, to: Handoff["to"]) => {
    const t = terms[x.term];
    const shell = { cwd: t?.cwd, card: t?.card ?? null, project: t?.project ?? null, title: handoffTitle(sessionLabel(x)) };
    // shown only if you are still on the agent handing off, not wherever you went meanwhile
    const open = (opts: Parameters<typeof openTerminal>[0]) =>
      openTerminal(opts, null, win).then((info) => {
        if (shownTerm.current === x.term) onSelectTerm(info.id, info.title);
        return info;
      });
    void handoffAgent({ term: x.term, agent: x.agent, label: sessionLabel(x) }, to, shell, open);
  };
  const reveal = (term: string, title: string) => {
    onSelectTerm(term, title);
    void revealTerminal(term, win).catch((e: Error) => setLaunchError(e.message));
  };
  // under an agent: its handoff writing (or waiting on you), starting, done (a click shows who took over), or failed
  const handoffRow = (x: TermSession, h: Handoff, waiting: boolean) => {
    const done = h.state === "done";
    const failed = h.state === "failed";
    const text = failed
      ? h.error
      : done
      ? "Handed off"
      : h.state === "starting"
      ? "Starting…"
      : waiting
      ? "Needs you"
      : "Writing…";
    const act = (label: string, glyph: string, run: () => void) => (
      <button
        type="button"
        title={label}
        aria-label={label}
        onClick={(e) => (e.stopPropagation(), run())}
        className="flex h-4 w-4 shrink-0 items-center justify-center rounded text-[10.5px] text-ink-faint hover:bg-hover hover:text-ink"
      >
        {glyph}
      </button>
    );
    return (
      <div
        key={`handoff:${x.term}`}
        id={`term-handoff-${x.term}`}
        role="button"
        tabIndex={0}
        onClick={() => done && h.target ? reveal(h.target, handoffTitle(sessionLabel(x))) : reveal(x.term, sessionLabel(x))}
        title={done
          ? `${h.to.label} took this work over${h.error ? `; ${h.error}` : ""}. Click to show it`
          : failed
          ? `${h.error}. Click to show this agent`
          : `${h.to.label} starts on its handoff document in a new shell, then this agent exits. Click to watch it write`}
        className="group/handoff ml-[11px] flex flex-row items-center gap-1.5 rounded-md px-2 py-0.5 text-left text-[11.5px] text-ink-muted hover:bg-active-row hover:text-ink-soft"
      >
        <span aria-hidden="true" className="-mt-2 h-2.5 w-2 shrink-0 rounded-bl-sm border-b border-l border-ink-faint" />
        <ForkState state={failed ? "failed" : done ? "done" : waiting ? "waiting" : "running"} />
        <AccountDot dir={h.to.account}><AgentIcon a={{ harness: h.to.agentProvider ?? h.to.command, icon: null }} /></AccountDot>
        <span className={`min-w-0 flex-1 truncate ${failed ? "text-blocked" : waiting && !done ? "text-wait" : ""}`}>{text}</span>
        {!done && !failed && (
          <span className="shrink-0 font-mono text-[10.5px] text-ink-faint">
            <Elapsed since={h.since} state="working" />
          </span>
        )}
        {failed && act(h.prompt ? `Start ${h.to.label} again on the document already written` : "Try again", "↻", () => startHandoff(x, h.to))}
        <span className={`flex ${!done && !failed ? "opacity-0 group-hover/handoff:opacity-100" : ""}`}>
          {act(done || failed ? "Dismiss" : "Stop waiting: nothing starts when the document is written", "✕", () => dismissHandoff(x.term))}
        </span>
      </div>
    );
  };
  // one agent running in a Trame shell
  const agentRow = (x: TermSession, flat = false) => {
    if (isRun(x.term)) return runRow(x, flat);
    const key = `term:${x.term}:${x.id}`;
    const l = liveOf(x);
    const fu = followUps(x);
    const fork = forkCommand(x);
    const from = forkShells.get(x.term);
    const card = cardOfTerm(x.term);
    const waiting = isWaiting(x);
    const working = !waiting && (l?.state === "working" || x.busy);
    return (
      <div
        key={key}
        draggable
        dragPreview={sessionLabel(x)}
        onDragStart={() => setTermDrag({ kind: "term", id: x.term })}
        onDragEnd={(e) => {
          setTermDrag(null);
          if (droppedOutside(e)) handOff(x.term, win);
        }}
        className={`group/row relative ${waiting ? "rounded-md bg-wait/[0.14]" : working ? TINT_BG[tint] : ""}`}
        title={`drag onto another ${byTagGroup ? "section to tag its card" : "project to move it"} · right-click: pin,${fork ? " fork," : ""} hand off, stop, link to a card, close`}
        onContextMenu={(e) => {
          e.preventDefault();
          setMenuAt({ x: e.clientX, y: e.clientY });
          setMenu(key);
        }}
      >
        {menu === key && restartFor === key && (
          <Popover point={menuAt ?? { x: 0, y: 0 }} onClose={() => (setMenu(null), setRestartFor(null))} className="w-60 p-1">
            <RestartAgy term={x.term} done={() => (setMenu(null), setRestartFor(null))} />
          </Popover>
        )}
        {menu === key && handoffFor === key && (
          <Popover point={menuAt ?? { x: 0, y: 0 }} onClose={() => (setMenu(null), setHandoffFor(null))} className="w-60 p-1">
            <HandoffTo
              done={() => (setMenu(null), setHandoffFor(null))}
              onPick={(to) => startHandoff(x, to)}
            />
          </Popover>
        )}
        {menu === key && tagsFor === key && card && (
          <Popover point={menuAt ?? { x: 0, y: 0 }} onClose={() => (setMenu(null), setTagsFor(null))} className="w-64 p-2.5">
            <AgentTags own={card.tags} all={sessionTagKeys(card, pageOf)}
              onChange={(tags) => void setCardTags(card, tags).catch((e: Error) => setLaunchError(e.message))} />
          </Popover>
        )}
        {menu === key && restartFor !== key && handoffFor !== key && tagsFor !== key && (
          <Popover point={menuAt ?? { x: 0, y: 0 }} onClose={() => setMenu(null)} className={`max-h-full ${fleet.length ? "w-72" : "w-60"} p-1`}>
            <AgentMenu
              x={x}
              state={waiting ? "waiting" : working ? "working" : x.asleep ? (x.suspended ? "suspended" : "asleep") : "idle"}
              since={seen(x) > 0 ? age(seen(x)) : null}
              pinned={pinOf(x)}
              done={() => setMenu(null)}
              onPin={(kind) => pin(x, kind)}
              onLink={() => setLinkFor(x.term)}
              onTags={card && (() => (setMenu(key), setTagsFor(key)))}
              onFork={fork
                ? () => {
                  const t = terms[x.term];
                  // in the folder the shell is in now: the agent may have been started after a cd
                  void liveCwd(x.term).then((cwd) => launch({
                    cwd: cwd ?? t?.cwd,
                    card: t?.card ?? null,
                    project: t?.project ?? null,
                    title: `${sessionLabel(x)} (fork)`,
                    command: fork,
                  }));
                }
                : undefined}
              nest={from && topLevel(from.f) ? { under: sessionLabel(from.parent), run: () => setTopLevel(from.f, false) } : undefined}
              onHandoff={["writing", "starting"].includes(handoffs[x.term]?.state ?? "") ? undefined : () => (setMenu(key), setHandoffFor(key))}
              onAgentView={!popout && ["claude", "codex", "agy"].includes(x.agent) && !x.job
                ? () => terminalToRun({ term: x.term, session: x.id }).then((r) => onSelectAgent(r.id), (e: Error) => setLaunchError(e.message))
                : undefined}
              onMove={!popout && movable(x.agent) && !x.job && fleet.length > 0
                ? () => setMoveFor({ term: x.term, session: x.id, agent: x.agent as "claude" | "codex" })
                : undefined}
              noMachine={!fleet.some((d) => d.control === "control")}
              onStop={() => void interruptTerminal(x.term).catch((e: Error) => setLaunchError(e.message))}
              onSuspend={() => void suspendTerminal(x.term).catch((e: Error) => setLaunchError(e.message))}
              onResume={() => void resumeTerminal(x.term).catch((e: Error) => setLaunchError(e.message))}
              onRestart={x.job ? undefined : () => void restartTerminal(x.term).catch((e: Error) => setLaunchError(e.message))}
              onRestartWith={x.agent === "agy" ? () => (setMenu(key), setRestartFor(key)) : undefined}
              onArchive={archiveSource(x.agent) && UUID_RE.test(x.id) ? () => void closeAndArchiveShell(x) : undefined}
              onClose={() => void closeShell(x.term)}
            />
          </Popover>
        )}
        {row(key, selectedTerm === x.term, () => showSession(x), (
          <AgentLine l={l} x={x} title={labelOf(x)} fu={fu} repo={lineRepo(x, flat)} unseen={unseen.has(x.term)} tags={rowTags(card)}
            tail={
              <>
                {from && <span className="shrink-0 text-[10.5px] text-ink-faint" title={`forked from ${sessionLabel(from.parent)}`}>fork</span>}
                {handoffFrom[x.term] && (
                  <span className="flex shrink-0 flex-row items-center gap-0.5 text-[10.5px] text-ink-faint" title={`handed off from ${handoffFrom[x.term].label}`}>
                    from <AgentIcon a={{ harness: handoffFrom[x.term].agent, icon: null }} size={11} />
                  </span>
                )}
                {/* room for the pin button */}
                <span className="w-4 shrink-0" />
              </>
            } />
        ))}
        {onSelectRelay && <RelayPeers graph={relay} links={links} dismissed={dismissed} term={x.term} session={x.id} onOpen={onSelectRelay} />}
        {handoffs[x.term] && handoffRow(x, handoffs[x.term], waiting)}
        {(runs.get(x.id)?.forks ?? []).filter((f) => !topLevel(f)).map((f) => forkRow(f, x))}
        {ownWorkers(x, runs.get(x.id)?.advices).map((w) => workerRow(w, x))}
        {runRows(x)}
        <button
          type="button"
          onClick={() => pin(x, pinOf(x) ?? "top")}
          title={pinOf(x) === "section" ? "unpin from its section" : pinOf(x) ? "unpin" : "pin to the top; right-click: pin in its section"}
          aria-label={pinOf(x) ? `Unpin ${sessionLabel(x)}` : `Pin ${sessionLabel(x)}`}
          aria-pressed={!!pinOf(x)}
          className={`absolute right-1.5 top-1.5 flex h-5 w-5 items-center justify-center rounded hover:bg-active-row ${
            pinOf(x) ? "text-copper" : "text-ink-faint opacity-0 hover:text-ink focus-visible:opacity-100 group-hover/row:opacity-100"
          }`}
        >
          <PinIcon size={12} />
        </button>
      </div>
    );
  };
  // a child row's hover target, measured so the card can sit beside it
  // a right-click opens its own menu, if any: never the menu of the agent it is listed under
  const childRow = (key: string, menu?: ReturnType<typeof openMenu>) => ({
    ...hover.row(key),
    onContextMenu: (e: React.MouseEvent) => (e.preventDefault(), e.stopPropagation(), menu?.(e)),
  });
  // an agent view run, among the agents: a click opens it there, its menu continues it in a terminal
  const runRow = (x: ListedSession, flat: boolean) => {
    const id = x.term.slice(RUN.length);
    const key = `run:${id}`;
    const failed = x.failed;
    const waiting = !failed && isWaiting(x);
    const working = x.busy || waiting;
    const viewMark = <span className="shrink-0 text-ink-faint" title="runs in the agent view"><AgentViewIcon size={11} /></span>;
    const moved = moveLabel(viewRuns.find((r) => r.id === id)?.move);
    const toTerminal = () =>
      runToTerminal(id).then((r) => {
        onSelectTerm(r.term, sessionLabel(x));
        return revealTerminal(r.term, win);
      }).catch((e: Error) => setLaunchError(e.message));
    const items: ActionItem[] = [
      {
        id: "terminal",
        label: "Continue in terminal",
        icon: <TerminalIcon />,
        combo: { key: "t", label: "T" },
        run: working ? undefined : toTerminal,
        pill: working ? waiting ? { text: "Needs you", tone: "wait" } : { text: "Working", tone: "live" } : undefined,
        group: 0,
        title: working ? "let it finish first" : "stop this run and resume the same conversation in a Trame shell",
      },
      // a conversation that moved is still in use there
      ...(!moved && archiveSource(x.agent) && UUID_RE.test(x.id)
        ? [{
          id: "archive",
          label: "Close & archive",
          icon: <ArchiveIcon />,
          run: () => {
            const source = archiveSource(x.agent)!;
            void deleteRun(id)
              .then(() => archiveSession({ claudeId: x.id, source }, true))
              .catch((e: Error) => setLaunchError(e.message));
          },
          tone: "danger" as const,
          group: 1,
          title: "stop the run and archive its conversation (leaves Recent; still in All sessions)",
        }]
        : []),
      {
        id: "close",
        label: "Close run",
        icon: <CloseIcon />,
        run: () => void deleteRun(id).catch((e: Error) => setLaunchError(e.message)),
        tone: "danger",
        group: 1,
        title: "stop the agent and remove the run",
      },
    ];
    return (
      <div key={key} className={`group/row relative ${failed ? "rounded-md bg-blocked/[0.10]" : waiting ? "rounded-md bg-wait/[0.14]" : working ? TINT_BG[tint] : ""}`}
        title="in the agent view · right-click: continue in terminal, close" onContextMenu={openMenu(key)}>
        {menu === key && (
          <Popover point={menuAt ?? { x: 0, y: 0 }} onClose={() => setMenu(null)} className="w-60 p-1">
            <ActionMenu head={{ label: `Agent view · ${failed ? "failed" : waiting ? "needs you" : working ? "working" : "idle"}` }} items={items} done={() => setMenu(null)} />
          </Popover>
        )}
        {row(key, agentRun === id, () => showSession(x), moved
          ? (
            <>
              <AgentHeading title={sessionLabel(x)} harness={x.agent} account={x.account} tail={viewMark} />
              <span className="w-full truncate pl-5 pt-0.5 text-[11px] text-ink-muted">{moved}</span>
            </>
          )
          : (
          <AgentLine l={liveOf(x)} x={x} repo={lineRepo(x, flat)} tail={viewMark} />
        ))}
      </div>
    );
  };
  // a `/fork` of `x` running in the background: a click attaches to it in a new shell, or shows the one attached
  const forkRow = (f: ForkRun, x: TermSession) => {
    const t = terms[x.term];
    const label = f.intent || f.name || f.job;
    const shell = f.term ? shellSessions.find((s) => s.term === f.term && !s.asleep) : undefined;
    const state = shell
      ? isWaiting(shell) ? "waiting" : shell.busy || liveOf(shell)?.state === "working" ? "running" : "idle"
      : f.state === "blocked" ? "waiting" : f.state ?? "running";
    const key = `fork:${f.job}`;
    // `f.term` comes with the next poll; until then, the shell a click just attached
    const shellNow = () => f.term ?? attached.get(f.job);
    const active = !!selectedTerm && shellNow() === selectedTerm;
    cards.set(key, () => <ForkCard f={f} parent={sessionLabel(x)} label={label} state={<ForkState state={state} />} pinned={hover.pinned} />);
    const open = async () => {
      // select the shell, so the dock shows it; a second click goes back to the same one
      const term = shellNow();
      if (term && terms[term] && !terms[term].exited) {
        onSelectTerm(term, label);
        return void revealTerminal(term, win);
      }
      await launch({
        cwd: f.cwd ?? t?.cwd,
        card: t?.card ?? null,
        project: t?.project ?? null,
        title: label,
        command: `${claudeEnv(f.account)}claude attach ${f.job}`,
      }, (info) => attached.set(f.job, info.id));
    };
    const items: ActionItem[] = [
      { id: "open", label: f.term ? "Show" : "Open in a terminal", icon: <TerminalIcon />, combo: { key: "enter", label: "↵" }, run: () => void open(), group: 0 },
      {
        id: "detach", label: "Detach to top level", icon: <DetachIcon />, combo: { key: "d", label: "D" }, run: () => (setTopLevel(f, true), void open()), group: 0,
        title: "list it as an agent of its own, open in a tab",
      },
      {
        id: "archive", label: "Close & archive", icon: <ArchiveIcon />, combo: { key: "a", shift: true, label: "⇧A" }, run: () => void endFork(f, true),
        tone: "danger", group: 1, title: "stop the fork and archive its conversation (leaves Recent; still in All sessions)",
      },
      { id: "close", label: "Close fork", icon: <CloseIcon />, combo: { key: "w", mod: true, label: `${MOD}W` }, run: () => void endFork(f, false), tone: "danger", group: 1 },
    ];
    return (
      <div key={key} className="flex flex-col">
        {menu === key && (
          <Popover point={menuAt ?? { x: 0, y: 0 }} onClose={() => setMenu(null)} className="w-60 p-1">
            <ActionMenu head={{ label: `Fork · ${state}` }} items={items} done={() => setMenu(null)} />
          </Popover>
        )}
        <button
          type="button"
          {...childRow(key, openMenu(key))}
          onClick={() => void open()}
          className={`ml-[11px] flex flex-row items-center gap-1.5 rounded-md px-2 py-0.5 text-left text-[11.5px] ${
            active ? "bg-active-row font-medium text-ink" : "text-ink-muted hover:bg-active-row hover:text-ink-soft"
          }`}
        >
          <span aria-hidden="true" className="-mt-2 h-2.5 w-2 shrink-0 rounded-bl-sm border-b border-l border-ink-faint" />
          <ForkState state={state} />
          <AccountDot dir={f.account}><AgentIcon a={{ harness: x.agent, icon: null }} /></AccountDot>
          <span className="min-w-0 flex-1 truncate">{label}</span>
          <span className="shrink-0 text-[10.5px] text-ink-faint">fork</span>
          <span className="shrink-0 font-mono text-[10.5px] text-ink-faint">{f.updated_at && <TermAge since={Date.parse(f.updated_at)} />}</span>
        </button>
      </div>
    );
  };
  // a headless agent `x` started (`codex exec` from a script): the folder it works in, its model; it runs until it exits
  const workerRow = (w: NonNullable<TermSession["workers"]>[number], x: TermSession) => {
    const key = `worker:${w.pid}`;
    cards.set(key, () => <WorkerCard w={w} parent={sessionLabel(x)} state={<ForkState state="running" />} pinned={hover.pinned} />);
    return (
      <div
        key={key}
        tabIndex={0}
        {...childRow(key)}
        className="ml-[11px] flex flex-row items-center gap-1.5 rounded-md px-2 py-0.5 text-[11.5px] text-ink-muted hover:bg-active-row hover:text-ink-soft"
      >
        <span aria-hidden="true" className="-mt-2 h-2.5 w-2 shrink-0 rounded-bl-sm border-b border-l border-ink-faint" />
        <ForkState state="running" />
        <AgentIcon a={{ harness: w.agent, icon: null }} />
        <span className="min-w-0 flex-1 truncate">{w.cwd?.split("/").filter(Boolean).pop() ?? w.agent}</span>
        {w.model && <span className="shrink-0 text-[10.5px] text-ink-faint">{w.model.replace(/^gpt-[\d.]+-/, "")}</span>}
        <span className="shrink-0 text-[10.5px] text-ink-faint">worker</span>
      </div>
    );
  };
  // a subagent of `x`: what it was asked, its type and model on hover; how long it has run, or since it finished
  const subRow = (a: Subagent, x: TermSession) => {
    const key = `sub:${a.id}`;
    const since = a.done ? a.updated_at : a.started_at;
    cards.set(key, () => <SubagentCard a={a} parent={sessionLabel(x)} state={<ForkState state={a.done ? "done" : "running"} />} pinned={hover.pinned} />);
    return (
      <div
        key={key}
        tabIndex={0}
        {...childRow(key)}
        className="ml-[19px] flex flex-row items-center gap-1.5 rounded-md px-2 py-0.5 text-[11.5px] text-ink-muted hover:bg-active-row hover:text-ink-soft"
      >
        <ForkState state={a.done ? "done" : "running"} />
        <AccountDot dir={x.account}><AgentIcon a={{ harness: x.agent, icon: null }} /></AccountDot>
        <span className="min-w-0 flex-1 truncate">{subagentName(a)}</span>
        {a.kind === "fork"
          ? <span className="shrink-0 text-[10.5px] text-ink-faint">fork</span>
          : a.model && <span className="shrink-0 font-mono text-[10px] text-ink-faint/70">{a.model}</span>}
        <span className="shrink-0 font-mono text-[10.5px] text-ink-faint">{since && <TermAge since={since} />}</span>
      </div>
    );
  };
  // the subagents of `x`, each over the `/advices` runs it asked, then the runs `x` asked itself
  const runRows = (x: TermSession) => {
    const r = runs.get(x.id);
    if (!r) return null;
    const { of, rest } = advicesBySubagent(r);
    return [...r.subs.flatMap((s) => [subRow(s, x), ...of.get(s.id)!.map((a) => adviceRow(a, x, s))]), ...rest.map((a) => adviceRow(a, x))];
  };
  // an `/advices` run `x`, or its subagent `by`, asked: a click shows the answers (or follows the advisors while they run) in a new shell
  const adviceRow = (a: Advice, x: TermSession, by?: Subagent) => {
    const t = terms[x.term];
    const failed = a.advisors.filter((v) => v.status === "failed").map((v) => v.name);
    const key = `adv:${a.run}`;
    const state = a.done ? (failed.length ? "failed" : "done") : "running";
    cards.set(key, () => (
      <AdviceCard a={a} parent={by ? subagentName(by) : sessionLabel(x)} state={<ForkState state={state} />} pinned={hover.pinned} harness={(n) => ADVISOR_HARNESS[n] ?? n} />
    ));
    return (
      <button
        key={key}
        type="button"
        {...childRow(key)}
        onClick={() =>
          void launch({
            cwd: a.dir,
            card: t?.card ?? null,
            project: t?.project ?? null,
            title: `advices: ${a.question.split("\n")[0].slice(0, 80)}`,
            command: a.done ? "less answers/*.md" : "tail -f raw/*.log",
          })}
        className={`${by ? "ml-[37px]" : "ml-[19px]"} flex flex-row items-center gap-1.5 rounded-md px-2 py-0.5 text-left text-[11.5px] text-ink-muted hover:bg-active-row hover:text-ink-soft`}
      >
        <ForkState state={state} />
        <span className="flex shrink-0 flex-row items-center -space-x-[3px]">
          {a.advisors.map((v) => (
            <span key={v.name} className={`flex ${v.status === "failed" ? "opacity-35 grayscale" : ""}`}>
              <AgentIcon a={{ harness: ADVISOR_HARNESS[v.name] ?? v.name, icon: null }} />
            </span>
          ))}
        </span>
        <span className="min-w-0 flex-1 truncate">{a.question}</span>
        <span className="shrink-0 font-mono text-[10.5px] text-ink-faint">{a.asked_at && <TermAge since={a.asked_at} />}</span>
      </button>
    );
  };
  // an agent running in a terminal outside Trame, known from its card's presence
  const outsideRow = (l: Live) => {
    const waiting = l.state === "waiting";
    const card = cardOf.get(l.a.session_id);
    const tab = tabs.find((t) => leaves(t.root).some((id) => terms[id]?.card === l.a.session_id));
    return (
      <div draggable dragPreview={card?.title} onDragStart={() => setTermDrag({
        kind: "card", id: l.a.session_id, tab: tab?.id ?? null, cwd: card?.repo_path ?? null,
      })} onDragEnd={() => setTermDrag(null)} key={`out:${l.a.session_id}`} className={waiting ? "rounded-md bg-wait/[0.14]" : "opacity-60 hover:opacity-100"}>
        {row(`out:${l.a.session_id}`, selected === l.a.session_id, () => onSelect(l.a.session_id), (
          <AgentLine l={l} name={card?.title} tags={rowTags(card)}
            tail={<span className="shrink-0 text-ink-faint" title="it runs in a terminal outside Trame">↗</span>} />
        ))}
      </div>
    );
  };
  // an agent running in Trame on another device: its state, and its card when this board has it
  const remoteProject = (a: RemoteAgent) => (a.card && cardOf.get(a.card)?.client_id) || a.project || null;
  const remoteRow = (device: string, a: RemoteAgent) => {
    const waiting = !!a.waiting;
    const card = a.card && cardOf.has(a.card) ? a.card : null;
    return (
      <div key={`remote:${device}:${a.id}`} className={waiting ? "rounded-md bg-wait/[0.14]" : ""}>
        {/* an agent view run opens its conversation, through the hub; a shell agent its card */}
        {row(`remote:${device}:${a.id}`, a.kind === "run" ? agentRun === `${device}/${a.id}` : !!card && selected === card,
          () => a.kind === "run" ? onSelectAgent(`${device}/${a.id}`) : card && onSelect(card), (
          <>
            <AgentHeading title={a.name ?? (card && cardOf.get(card)?.title) ?? a.title ?? a.id} harness={a.agent ?? "remote"}
              tail={
                <>
                  {a.kind === "run" && <span className="shrink-0 text-ink-faint" title="runs in the agent view"><AgentViewIcon size={11} /></span>}
                  <PresenceDot state={waiting ? "waiting" : a.busy ? "working" : "off"} />
                </>
              } />
            <span className={`w-full pl-5 text-[11px] ${waiting ? "line-clamp-2 text-wait" : "truncate text-ink-muted"}`} title={a.waiting}>
              {waiting ? a.waiting : a.asleep ? "not resumed" : a.busy ? "working" : a.done ? "✓ done" : "idle"}
            </span>
          </>
        ))}
      </div>
    );
  };
  // a shell with no agent in it: its title, and the folder it started in
  const shellRow = (t: (typeof plain)[number]) => (
    <div
      key={`shell:${t.id}`}
      id={`term-sidebar-${t.id}`}
      draggable
      dragPreview={t.title}
      onDragStart={() => setTermDrag({ kind: "term", id: t.id })}
      onDragEnd={(e) => {
        setTermDrag(null);
        if (droppedOutside(e)) handOff(t.id, win);
      }}
      className={t.exited ? "opacity-50 hover:opacity-100" : ""}
      title="right-click: link to a card, close"
      onContextMenu={(e) => {
        e.preventDefault();
        setMenuAt({ x: e.clientX, y: e.clientY });
        setMenu(`shell:${t.id}`);
      }}
    >
      {menu === `shell:${t.id}` && (
        <Popover point={menuAt ?? { x: 0, y: 0 }} onClose={() => setMenu(null)} className="w-44">
          <MenuRow
            id="term-link-card"
            onClick={() => {
              setLinkFor(t.id);
              setMenu(null);
            }}
          >
            Link to card…
          </MenuRow>
          <MenuRow
            className="hover:text-blocked"
            onClick={() => {
              setMenu(null);
              void closeTerminal(t.id);
            }}
          >
            Close shell
          </MenuRow>
        </Popover>
      )}
      {row(`shell:${t.id}`, selectedTerm === t.id, () => {
        onSelectTerm(t.id, t.title);
        void revealTerminal(t.id, win).catch((e: Error) => setLaunchError(e.message));
      }, (
        <span className="flex w-full flex-row items-center gap-2" title={t.cwd}>
          <span className="w-[7px] shrink-0 text-center font-mono text-[10px] leading-none text-ink-faint">$</span>
          <span className="min-w-0 flex-1 truncate">{t.title}</span>
          <span className="shrink-0 truncate text-[11px] text-ink-faint">{t.exited ? "exited" : repoName(t.cwd) === t.title ? "" : repoName(t.cwd)}</span>
        </span>
      ))}
    </div>
  );
  const gkey = (key: string | null) => `${grouping}:${key ?? ""}`;
  const location = (project?: string | null, repo?: string | null, device?: string) =>
    [...new Set([device, project && projectName(board, project), repo].filter(Boolean))].join(" / ");
  // A fork with its own shell is reachable even when its parent is folded.
  const choices: AgentChoice[] = local.map((x) => {
    const t = terms[x.term];
    const card = t?.card ? cardOf.get(t.card) : null;
    const l = liveOf(x);
    const now = activity(x, l, unseen.has(x.term));
    return {
      ...now, detail: now.state === "asleep" && x.suspended ? "Suspended" : now.detail,
      key: x.term, title: labelOf(x), harness: x.agent, icon: l?.a.icon, account: x.account,
      location: location(projectOf(x), repoOf(x)), model: l?.a.model ?? x.model,
      keywords: [card?.title, card?.branch, storyOf(x)?.title, t?.cwd, t?.title, x.id],
      selected: isRun(x.term) ? agentRun === x.term.slice(RUN.length) : selectedTerm === x.term,
      open: () => showSession(x),
    };
  });
  for (const l of outside) {
    const a = l.a;
    const card = cardOf.get(a.session_id);
    choices.push({
      ...activity(undefined, l, false),
      key: `out:${a.session_id}`, title: a.name ?? card?.title ?? a.session_title, harness: a.harness, icon: a.icon,
      location: location(card?.client_id, repoName(card?.repo_path ?? null), "Outside Trame"), model: a.model,
      keywords: [card?.title, card?.branch, card?.repo_path], selected: selected === a.session_id, open: () => onSelect(a.session_id),
    });
  }
  if (!popout) for (const d of fleet) for (const a of d.agents) {
    const card = a.card ? cardOf.get(a.card) : null;
    choices.push({
      key: `remote:${d.device}:${a.id}`, title: a.name ?? card?.title ?? a.title ?? a.id, harness: a.agent ?? "remote",
      location: location(remoteProject(a), repoName(card?.repo_path ?? null), d.label),
      state: a.waiting ? "waiting" : a.busy ? "working" : a.asleep ? "asleep" : a.done ? "done" : "idle", detail: a.waiting,
      keywords: [card?.title, card?.branch, a.title], selected: a.kind === "run" ? agentRun === `${d.device}/${a.id}` : !!card && selected === card.id,
      open: a.kind === "run" ? () => onSelectAgent(`${d.device}/${a.id}`) : card ? () => onSelect(card.id) : undefined,
    });
  }
  // the sliders menu's picture of the list: the first agents (else a sample) as `g` and `space` lay them out
  const preview = (g: Grouping, more: Record<string, string>) => {
    const real = running.slice(0, 3).map((x) => {
      const working = liveOf(x)?.state === "working" || x.busy;
      return {
        name: sessionLabel(x),
        project: projectOf(x) ? projectName(board, projectOf(x)!) : "No project",
        repo: repoOf(x) ?? "",
        story: storyOf(x)?.title ?? "No story",
        tag: ((tag) => (tag ? tagLabel(tag) : "No tag"))(tagOfCard(cardOfTerm(x.term))),
        what: [shortModel(liveOf(x)?.a.model ?? x.model), working ? "working" : x.done ? "done" : "idle"].filter(Boolean).join(" · "),
        working,
      };
    });
    const xs = real.length ? real : SAMPLE;
    const roomy = more.spacing !== "compact";
    const item = (x: typeof xs[number], repoOnLine: boolean) => (
      <div key={x.name} className={`flex flex-col ${roomy ? "py-1" : "py-px"} ${x.working ? `px-1 ${TINT_BG[(more.tint as Tint) ?? "live"]}` : ""}`}>
        <span className="flex flex-row items-center gap-1.5 truncate text-[11.5px] text-ink-soft">
          <span className={`h-[5px] w-[5px] shrink-0 rounded-full ${x.working ? "bg-live" : "bg-ink-faint"}`} />
          {x.name}
        </span>
        <span className="truncate pl-[11px] text-[10px] text-ink-faint">{repoOnLine && x.repo ? `${x.repo} · ${x.what}` : x.what}</span>
      </div>
    );
    const head = (t: string, sub?: string, story = false) => (
      <div className={`flex flex-row truncate pt-1 text-[9.5px] tracking-[0.08em] text-ink-faint ${roomy ? "pb-0.5" : ""}`}>
        {story ? <span className="flex flex-row items-center gap-1 text-[10.5px] tracking-normal text-ink-muted"><PageIcon glyph="◇" size={8} />{t}</span> : t.toUpperCase()}
        {sub && <span className="tracking-normal text-ink-muted">{` / ${sub}`}</span>}
      </div>
    );
    const tagHead = (t: string) => (
      <div className={`flex flex-row items-center gap-1 truncate pt-1 text-[10.5px] text-ink-muted ${roomy ? "pb-0.5" : ""}`}>
        <span className="h-[6px] w-[6px] shrink-0 rounded-full bg-ink-faint" />
        {t}
      </div>
    );
    const shellsHead = more.shells === "show" && (
      <div className="mt-1.5 flex flex-row items-center gap-1 border-t border-line pt-1.5 text-[9.5px] tracking-[0.08em] text-ink-faint">
        SHELLS · {plain.length || 2} <span className="ml-auto">▸</span>
      </div>
    );
    if (g === "none") return <div className="flex flex-col">{xs.map((x) => item(x, true))}{shellsHead}</div>;
    const by = new Map<string, typeof xs>();
    for (const x of xs) {
      const k = g === "paths" ? `${x.project}\u0000${x.repo}` : g === "story" ? x.story : g === "tag" ? x.tag : x.project;
      by.set(k, [...(by.get(k) ?? []), x]);
    }
    // the folder each agent sits in under its project: its repo, or its story
    const folder = (y: typeof xs[number]) => (g === "tree" ? y.repo : y.story);
    return (
      <div className="flex flex-col">
        {[...by].map(([k, ys]) => (
          <div key={k} className="flex flex-col">
            {g === "story" ? head(ys[0].story, undefined, true) : g === "tag" ? tagHead(ys[0].tag) : head(ys[0].project, g === "paths" ? ys[0].repo : undefined)}
            {g === "tree" || g === "storytree"
              ? [...new Set(ys.map(folder))].map((r) => (
                <div key={r} className="flex flex-col">
                  <div className="flex flex-row items-center gap-1 pt-0.5 text-[10.5px] text-ink-faint">
                    {g === "tree" ? <FolderIcon size={10} /> : <PageIcon glyph="◇" size={8} />}
                    {r}
                  </div>
                  <div className="ml-[5px] flex flex-col border-l border-line pl-1.5">{ys.filter((y) => folder(y) === r).map((y) => item(y, g === "storytree"))}</div>
                </div>
              ))
              : ys.map((y) => item(y, g === "project" || g === "story" || g === "tag"))}
          </div>
        ))}
        {shellsHead}
      </div>
    );
  };
  const [launchError, setLaunchError] = useState("");
  const launch = async (opts: Parameters<typeof openTerminal>[0], opened?: (info: TermInfo) => void) => {
    setLaunchError("");
    try {
      const info = await openTerminal(opts, null, win);
      opened?.(info);
      onSelectTerm(info.id, info.title);
      return info;
    } catch (error) {
      setLaunchError(error instanceof Error ? error.message : String(error));
      return null;
    }
  };
  const leftOverAt = () => {
    const r = leftOverButton.current?.getBoundingClientRect();
    return r ? { x: r.left, y: r.top + r.height + 4 } : { x: 0, y: 0 };
  };

  // "6 older · 2d–6d": the agents of a section idle past the cut-off, opened in place; Close all frees their shells
  const olderRow = (key: string, xs: TermSession[]) => {
    const open = olderOpen.has(key);
    const [newest, oldest] = [age(Math.max(...xs.map(seen))), age(Math.min(...xs.map(seen)))];
    const idle = `idle for over ${FOLD_OLDER[foldOlder].toLowerCase()}`;
    return (
      <div className="group/older flex flex-row items-center gap-1 pl-2 pr-1">
        <button
          id={`term-older:${key}`}
          type="button"
          aria-expanded={open}
          title={open ? `fold the agents ${idle}` : `show the agents ${idle}`}
          onClick={() => flip(olderOpen, setOlderOpen, key)}
          className="group/fold flex min-w-0 flex-1 flex-row items-center gap-1.5 py-0.5 text-left text-[11.5px] text-ink-faint hover:text-ink-soft"
        >
          <span className="truncate">
            {xs.length} older · {newest === oldest ? newest : `${newest}–${oldest}`}
          </span>
          <FoldMark folded={!open} />
        </button>
        <button
          type="button"
          onClick={() => void closeShells(xs.map((x) => x.term))}
          title="close these agents: conversations stay in Recent"
          className="shrink-0 rounded px-1 text-[11px] text-ink-faint opacity-0 hover:bg-active-row hover:text-ink focus-visible:opacity-100 group-hover/older:opacity-100"
        >
          Close all
        </button>
      </div>
    );
  };

  // the end of a section: its older agents under their fold, then the suspended ones apart (an old one only once opened)
  const sectionEnd = (key: string, xs: TermSession[]) => {
    const open = olderOpen.has(key);
    const olds = xs.filter(older);
    const ended = xs.filter((x) => open ? !inPlace(x) : x.suspended && !older(x)).sort((a, b) => seen(b) - seen(a));
    const rest = ended.filter((x) => !x.suspended), suspended = ended.filter((x) => x.suspended);
    return (
      <>
        {olds.length > 0 && olderRow(key, olds)}
        {rest.map((x) => agentRow(x, grouping !== "paths"))}
        {suspended.length > 0 && (
          <div className="mt-1.5 flex flex-row items-center gap-1.5 pl-2 pr-1 text-[10.5px] tracking-[0.6px] text-ink-faint">
            <MoonIcon size={10} />
            <span>SUSPENDED</span>
            <span className="h-px flex-1 bg-line" />
            <span className="tabular-nums">{suspended.length}</span>
          </div>
        )}
        {suspended.map((x) => agentRow(x, grouping !== "paths"))}
      </>
    );
  };

  return (
    <div ref={nav} aria-label="Running agents" className="flex min-h-0 flex-1 flex-col gap-2">
      <div className="flex shrink-0 flex-row items-center px-2">
        <button
          type="button"
          onClick={onSelectAll}
          onContextMenu={openMenu("agents-header")}
          disabled={everyShell.length === 0}
          title="show every shell · right-click: close agents"
          className={`flex min-w-0 flex-1 flex-row items-center gap-1 overflow-hidden whitespace-nowrap text-left ${SECTION_LABEL} ${all ? "text-ink" : "hover:text-ink-soft"}`}
        >
          <TerminalIcon size={12} />
          AGENTS
        </button>
        {menu === "agents-header" && (
          <Popover point={menuAt ?? { x: 0, y: 0 }} onClose={() => setMenu(null)} className="w-60 p-1">
            {closeAgentsMenu(popout ? running : termSessions, "", popout ? [] : [newSection])}
          </Popover>
        )}
        {leftOver.length > 0 && (
          <span ref={leftOverButton} id="agents-left-over" className="relative">
            <LeftOverButton n={leftOver.length} onClick={() => setMenu(menu === "leftover" ? null : "leftover")} />
            {menu === "leftover" && (
              <Popover point={leftOverAt()} onClose={() => setMenu(null)} className="w-60 p-1">
                <LeftOverMenu
                  xs={leftOver}
                  done={() => setMenu(null)}
                  onSuspend={(ts) => void Promise.all(ts.map(suspendTerminal)).catch((e: Error) => setLaunchError(e.message))}
                  onResume={(ts) => void Promise.all(ts.map(resumeTerminal)).catch((e: Error) => setLaunchError(e.message))}
                />
              </Popover>
            )}
          </span>
        )}
        <button
          type="button"
          onClick={() => (popout ? popout.onNew() : setNewOpen(true))}
          title="New terminal or agent (Ctrl+T)"
          aria-label="New terminal or agent"
          id="agents-new-terminal"
          className="mr-1 flex h-5 w-5 items-center justify-center rounded text-[15px] leading-none text-ink-muted hover:bg-active-row hover:text-ink"
        >
          +
        </button>
        <GroupMenu
          id="agents-grouping"
          value={grouping}
          options={GROUPING_LABEL}
          onChange={setGrouping}
          more={[{
            key: "spacing",
            label: "ROW SPACING",
            value: spacing,
            options: SPACING_LABEL,
            onChange: (v) => setSpacing(v as Spacing),
          }, {
            key: "tint",
            label: "RUNNING AGENTS",
            value: tint,
            options: TINT_LABEL,
            onChange: (v) => setTint(v as Tint),
          }, {
            key: "shells",
            label: "PLAIN SHELLS",
            value: shells,
            options: SHELLS_LABEL,
            onChange: (v) => setShells(v as Shells),
          }]}
          preview={preview}
        />
        {newOpen && (
          <NewTerminalDialog
            board={board}
            here={selectedCard ? { cwd: selectedCard.repo_path ?? null, card: selectedCard.id } : null}
            onClose={() => setNewOpen(false)}
            onOpened={(card, project) => (card ? onSelect(card) : project ? onSelectProject(project) : onSelect(null))}
            onAgent={onSelectAgent}
          />
        )}
      </div>
      {launchError && (
        <button type="button" className="px-2 text-left text-[11.5px] text-blocked" onClick={() => setLaunchError("")}>
          {launchError} ✕
        </button>
      )}
      <AgentList items={choices}>
      {popped.has(ALL_AGENTS) && (
        <PoppedLink n={windowed(ALL_AGENTS)} onShow={() => showGroupPopout(ALL_AGENTS)} title="show the window holding the agents" />
      )}
      {choices.length === 0 && !popped.has(ALL_AGENTS) && (
        <span className="px-2 text-[11.5px] leading-snug text-ink-muted">
          No agent running. Start one with + above (Ctrl+T), or resume one below.
        </span>
      )}
      {onSelectRelay && <RelayAwaiting graph={relay} links={links} active={!!relayShown} onOpen={onSelectRelay} onDismiss={dismiss} />}
      {pins.length > 0 && (
        <div className={`flex flex-col ${gap}`} aria-label="Pinned">
          <div className={`flex flex-row items-center gap-1.5 px-2 pb-1 ${SECTION_LABEL}`}>
            <PinIcon size={12} />
            PINNED
            <span className="ml-auto pr-1 tracking-normal tabular-nums text-ink-faint">{pins.length}</span>
          </div>
          {pins.map((x) => agentRow(x, true))}
        </div>
      )}
      {sections.map(({ key, project, repo, story, tag, xs }) => (
        <div
          key={key}
          className={`flex flex-col ${gap} rounded-md${droppable(project, tag) && dropOn === key ? " bg-copper/10 ring-1 ring-copper/40" : ""}`}
          onDragEnter={droppable(project, tag) ? () => setDropOn(key) : undefined}
          onDragLeave={droppable(project, tag) ? () => setDropOn(null) : undefined}
          onDragOver={droppable(project, tag) ? (e) => (e.preventDefault(), dropOn !== key && setDropOn(key)) : undefined}
          onDrop={droppable(project, tag) ? (e) => {
            e.preventDefault();
            setDropOn(null);
            setTermDrag(null);
            if (byTagGroup) tagTo(tag);
            else moveTo(moving!, project!);
          } : undefined}
        >
          {grouping !== "none" && (
            <div className={`group/head relative mb-0.5 ${GROUP_HEAD}`} onContextMenu={openMenu(`group:${key}`)}>
              {menu === `group:${key}` && (
                <Popover point={menuAt ?? { x: 0, y: 0 }} onClose={() => setMenu(null)} className="w-60 p-1">
                  {closeAgentsMenu(
                    xs,
                    byStoryGroup
                      ? ` in ${story ? story.title : "no story"}`
                      : byTagGroup
                      ? ` in ${tag ? tagLabel(tag) : "no tag"}`
                      : ` in ${project ? projectName(board, project) : "no project"}${repo ? ` / ${repo}` : ""}`,
                    tag && keptSections.includes(tag)
                      ? [{
                        id: "remove-section",
                        label: "Remove section",
                        icon: <CloseIcon />,
                        run: () => setKeptSections((kept) => kept.filter((k) => k !== tag)),
                        group: -1,
                        title: "stop listing it while empty: the tag stays, and so do the cards that have it",
                      }]
                      : [],
                  )}
                </Popover>
              )}
              <button
                type="button"
                id={`term-group-${key}`}
                className="group/fold flex min-w-0 flex-1 flex-row items-center gap-1.5 text-left hover:text-ink-soft"
                aria-expanded={!folded.has(gkey(key))}
                title={`${folded.has(gkey(key)) ? "show this group" : "fold this group"} · right-click: close its agents`}
                onClick={() => flip(folded, setFolded, gkey(key))}
              >
                {byStoryGroup
                  ? story && storyMark(story, 12)
                  : byTagGroup
                  ? tag && <span className="h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: vocab?.get(tag)?.color ?? "#6b7280" }} />
                  : project && <EntityIcon icon={board?.projects.find((p) => p.id === project)?.icon} size={14} />}
                <span className={`truncate ${byStoryGroup ? "min-w-[64px]" : ""}`}>
                  {byStoryGroup
                    ? story ? <span className="normal-case tracking-normal text-ink-soft">{story.title}</span> : "NO STORY"
                    : byTagGroup
                    ? tag ? <span className="normal-case tracking-normal text-ink-soft">{tagLabel(tag)}</span> : "NO TAG"
                    : label(project)}
                  {repo && <span className="normal-case tracking-normal text-ink-soft">{` / ${repo}`}</span>}
                </span>
                <FoldMark folded={folded.has(gkey(key))} />
                {byStoryGroup && story && project && (
                  <span className="ml-auto min-w-0 max-w-[35%] truncate text-[10.5px] normal-case tracking-normal text-ink-faint" title={`a story of ${projectName(board, project)}`}>
                    {projectName(board, project)}
                  </span>
                )}
                {xs.some(isWaiting) && (
                  <span className={`${byStoryGroup && story && project ? "" : "ml-auto "}flex shrink-0 flex-row items-center gap-1 tracking-normal tabular-nums text-wait`} title="agents waiting on you">
                    <PresenceDot state="waiting" />{xs.filter(isWaiting).length}
                  </span>
                )}
                <span className={`${xs.some(isWaiting) || (byStoryGroup && story && project) ? "" : "ml-auto "}pr-1 tracking-normal tabular-nums text-ink-faint`}>
                  {xs.length + (project && !byStoryGroup ? windowed(project) : 0)}
                </span>
              </button>
              {project && !popout && !popped.has(project) && grouping !== "paths" && !byStoryGroup && (
                <button
                  type="button"
                  id={`term-popout-${project}`}
                  onClick={() => popOutGroup(project, shellSessions.filter((x) => projectOf(x) === project).map((x) => x.term))}
                  title="move this project's agents to a window of their own"
                  aria-label={`Open ${label(project)} in its own window`}
                  className="-my-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded text-ink-muted opacity-0 hover:bg-active-row hover:text-ink focus-visible:opacity-100 group-hover/head:opacity-100"
                >
                  <PopOutIcon size={12} />
                </button>
              )}
              {project && (
                <button
                  type="button"
                  onClick={() => setMenuFor(key)}
                  title="new terminal or agent in this project"
                  aria-label={`New terminal in ${label(project)}`}
                  className={`-my-0.5 flex h-5 w-5 shrink-0 items-center justify-center rounded text-ink-muted hover:bg-active-row hover:text-ink ${
                    menuFor === key ? "" : "opacity-0 focus-visible:opacity-100 group-hover/head:opacity-100"
                  }`}
                >
                  <PlusIcon size={12} />
                </button>
              )}
              {project && menuFor === key && (
                <NewTerminalDialog
                  board={board}
                  project={project}
                  onClose={() => setMenuFor(null)}
                  onOpened={(card, project) => (card ? onSelect(card) : project ? onSelectProject(project) : onSelect(null))}
                  onAgent={onSelectAgent}
                />
              )}
            </div>
          )}
          {project && poppedHere(project) && (
            <PoppedLink n={windowed(project)} onShow={() => showGroupPopout(project)} title="show the window holding this project's agents" />
          )}
          {!folded.has(gkey(key)) && !poppedHere(project) && (grouping === "tree"
            ? byRepo(xs.filter(inPlace)).map(([r, rs]) =>
              r === null ? rs.map((x) => agentRow(x)) : (() => {
                const fold = gkey(`${key}~${r}`);
                return (
                  <div key={r} className={`flex flex-col ${gap}`}>
                    <button
                      type="button"
                      id={`term-repo:${key ?? ""}~${r}`}
                      className="group/fold flex flex-row items-center gap-1.5 px-2 pt-0.5 text-left text-[11.5px] text-ink-faint hover:text-ink-soft"
                      aria-expanded={!folded.has(fold)}
                      title={`${folded.has(fold) ? "show" : "fold"} the agents in ${r}`}
                      onClick={() => flip(folded, setFolded, fold)}
                    >
                      <FolderIcon size={12} />
                      <span className="min-w-0 truncate">{r}</span>
                      <FoldMark folded={folded.has(fold)} />
                      {folded.has(fold) && <span className="ml-auto pr-1 tabular-nums">{rs.length}</span>}
                    </button>
                    {!folded.has(fold) && <div className={`ml-[13px] flex flex-col ${gap} border-l border-line pl-1`}>{rs.map((x) => agentRow(x))}</div>}
                  </div>
                );
              })()
            )
            : grouping === "storytree"
            ? byStory(xs.filter(inPlace)).map(([id, rs]) => {
              const page = id ? pageOf.get(id) : undefined;
              const fold = gkey(`${key}~${id ?? ""}`);
              return (
                <div key={id ?? ""} className={`flex flex-col ${gap}`}>
                  <button
                    type="button"
                    className="group/fold flex flex-row items-center gap-1.5 px-2 pt-0.5 text-left text-[11.5px] text-ink-faint hover:text-ink-soft"
                    aria-expanded={!folded.has(fold)}
                    title={`${folded.has(fold) ? "show" : "fold"} the agents of ${page ? page.title : "no story"}`}
                    onClick={() => flip(folded, setFolded, fold)}
                  >
                    {page ? storyMark(page, 10) : <span className="w-3 shrink-0" />}
                    <span className="min-w-0 truncate">{page?.title ?? "No story"}</span>
                    <FoldMark folded={folded.has(fold)} />
                    <span className="ml-auto pr-1 tabular-nums">{rs.length}</span>
                  </button>
                  {!folded.has(fold) && <div className={`ml-[13px] flex flex-col ${gap} border-l border-line pl-1`}>{rs.map((x) => agentRow(x))}</div>}
                </div>
              );
            })
            : xs.filter(inPlace).map((x) => agentRow(x)))}
          {!folded.has(gkey(key)) && !poppedHere(project) && sectionEnd(key, xs)}
          {byTagGroup && xs.length === 0 && !folded.has(gkey(key)) && (
            <span className="pb-1 pl-[22px] pr-2 text-[11px] text-ink-faint">Drop an agent here</span>
          )}
        </div>
      ))}
      {byTagGroup && !popout && (sectionName === null
        ? (
          <button
            type="button"
            id="agents-new-section"
            onClick={() => setSectionName("")}
            title="a section is a tag: an agent dropped on it gets the tag on its card"
            className="flex shrink-0 flex-row items-center gap-1.5 px-2 py-0.5 text-left text-[11.5px] text-ink-faint hover:text-ink-soft"
          >
            <PlusIcon size={11} />
            New section
          </button>
        )
        : (
          <input
            id="agents-section-name"
            autoFocus
            aria-label="New section"
            placeholder="Section name: a tag, new or existing"
            value={sectionName}
            onChange={(e) => setSectionName(e.target.value)}
            onBlur={() => setSectionName(null)}
            onKeyDown={(e) => {
              if (e.key === "Enter") void addSection();
              else if (e.key === "Escape") setSectionName(null);
              else return;
              e.preventDefault();
            }}
            className="mx-1 shrink-0 rounded-md border border-line bg-transparent px-2 py-1 text-[12px] text-ink focus:border-copper"
          />
        ))}
      {outside.length > 0 && (
        <div className={`flex flex-col ${gap}`}>
          <div className="mx-2 mb-1 border-t border-dashed border-line" />
          <button
            type="button"
            className={`group/fold flex flex-row items-center gap-1.5 px-2 pb-1 text-left ${SECTION_LABEL} hover:text-ink-soft`}
            aria-expanded={!folded.has("outside")}
            title={folded.has("outside") ? "show the agents running outside Trame" : "fold the agents running in a terminal outside Trame"}
            onClick={() => flip(folded, setFolded, "outside")}
          >
            OUTSIDE TRAME
            <FoldMark folded={folded.has("outside")} />
            <span className="ml-auto tracking-normal tabular-nums">{outside.length}</span>
          </button>
          {!folded.has("outside") && outside.map(outsideRow)}
        </div>
      )}
      {!popout && fleet.filter((d) => d.agents.length > 0).map((d) => {
        const by = new Map<string | null, RemoteAgent[]>();
        for (const a of [...d.agents].sort((a, b) => Number(!!b.waiting) - Number(!!a.waiting))) {
          by.set(remoteProject(a), [...(by.get(remoteProject(a)) ?? []), a]);
        }
        // folded per device, remembered; the waiting count stays in the header
        const fold = `device:${d.device}`;
        const waiting = d.agents.filter((a) => a.waiting).length;
        return (
          <div key={`device:${d.device}`} className={`flex flex-col ${gap}`} aria-label={`Agents on ${d.label}`}>
            <div className="mx-2 mb-1 border-t border-dashed border-line" />
            <button
              type="button"
              className={`group/fold flex flex-row items-center gap-1.5 px-2 pb-1 text-left ${SECTION_LABEL} hover:text-ink-soft`}
              aria-expanded={!folded.has(fold)}
              title={folded.has(fold)
                ? `show the agents on ${d.label}`
                : `fold the agents running in Trame on another device (${d.kind ?? "desktop"})`}
              onClick={() => flip(folded, setFolded, fold)}
            >
              <DeviceIcon kind={d.kind} />
              <span className="min-w-0 truncate">ON {d.label.toUpperCase()}</span>
              <FoldMark folded={folded.has(fold)} />
              {waiting > 0 && (
                <span className="ml-auto shrink-0 whitespace-nowrap tracking-normal tabular-nums text-wait" title="agents waiting on you">
                  {waiting} waiting
                </span>
              )}
              <span className={`${waiting > 0 ? "" : "ml-auto "}shrink-0 tracking-normal tabular-nums`}>{d.agents.length}</span>
            </button>
            {!folded.has(fold) && [...by].map(([project, as]) => (
              <div key={project ?? ""} className={`flex flex-col ${gap}`}>
                <div className="px-2 text-[10.5px] text-ink-faint">{project ? projectName(board, project) : "No project"}</div>
                {as.map((a) => remoteRow(d.device, a))}
              </div>
            ))}
          </div>
        );
      })}
      {shells === "show" && plain.length > 0 && (
        <div className={`flex flex-col ${gap}`}>
          <button
            type="button"
            className={`group/fold flex flex-row items-center gap-1.5 px-2 pb-1 text-left ${SECTION_LABEL} hover:text-ink-soft`}
            id="term-shells-toggle" aria-expanded={shellsOpen}
            title={`${shellsOpen ? "fold the shells" : "show the shells with no agent in them"} · right-click: close them`}
            onClick={() => setShellsOpen(!shellsOpen)}
            onContextMenu={openMenu("shells-header")}
          >
            SHELLS
            <FoldMark folded={!shellsOpen} />
            <span className="ml-auto pr-1 tracking-normal tabular-nums text-ink-faint">{plain.length}</span>
          </button>
          {menu === "shells-header" && (
            <Popover point={menuAt ?? { x: 0, y: 0 }} onClose={() => setMenu(null)} className="w-56 p-1">
              <ActionMenu head={{ label: `${plain.length} shell${plain.length === 1 ? "" : "s"} with no agent` }} items={shellsMenu} done={() => setMenu(null)} />
            </Popover>
          )}
          {shellsOpen && plain.map(shellRow)}
        </div>
      )}
      {!popout && (
        <>
          <RecentList board={board} selected={recent} history={history} onSelect={onSelectRecent} onHistory={onSelectHistory} />
        </>
      )}
      </AgentList>
      {moveFor && (
        <MoveDialog mover={{ shell: moveFor.term, session: moveFor.session }} provider={moveFor.agent} onRun={onSelectAgent} onClose={() => setMoveFor(null)} />
      )}
      {linkFor && (
        <LinkCardDialog
          board={board}
          term={linkFor}
          card={terms[linkFor]?.card ?? null}
          onClose={() => setLinkFor(null)}
          onLinked={(c) => c && onSelect(c)}
        />
      )}
      {hover.shown && hover.anchor && cards.has(hover.shown) && (
        <ChildCard anchor={hover.anchor} side={nav} pinned={hover.pinned} onEnter={hover.card.onMouseEnter} onLeave={hover.card.onMouseLeave} onClose={hover.close}>
          {cards.get(hover.shown)!()}
        </ChildCard>
      )}
    </div>
  );
}

const runInfo = (r: RunSummary): TermInfo => ({ id: `${RUN}${r.id}`, title: r.cwd.split("/").pop() || r.cwd, cwd: r.cwd, card: null, project: null, exited: false });

// the shell each fork was attached in from here, by job
const attached = new Map<string, string>();
// /advices advisor names → the CLI that runs them (collect.py: glm via pi, neon and gemini via agy)
export const ADVISOR_HARNESS: Record<string, string> = {
  fable: "claude",
  "vibe-large": "vibe",
  gemini: "agy",
  neon: "agy",
  glm: "pi",
  "glm-flash": "pi",
};

type Node = [string, Record<string, string | number>];
// the 12px state marks, drawn on the 24px icon grid
const STATE_MARK: Record<string, { tone: string; nodes: Node[]; label: string }> = {
  done: { tone: "text-live", label: "done", nodes: [["circle", { cx: 12, cy: 12, r: 10 }], ["path", { d: "M7.6 12.2l3 3 5.8-6" }]] },
  failed: { tone: "text-blocked", label: "an advisor failed", nodes: [["circle", { cx: 12, cy: 12, r: 10 }], ["path", { d: "M8.6 8.6l6.8 6.8M15.4 8.6l-6.8 6.8" }]] },
  idle: {
    tone: "text-ink-soft",
    label: "started, idle",
    nodes: [["circle", { cx: 12, cy: 12, r: 10 }], ["path", { d: "M12 2a10 10 0 0 1 0 20z", fill: "currentColor", stroke: "none" }]],
  },
  waiting: {
    tone: "text-wait",
    label: "waiting",
    nodes: [
      ["circle", { cx: 12, cy: 12, r: 10 }],
      ["path", { d: "M9.2 9.4a2.8 2.8 0 1 1 3.8 2.6c-.8.4-1 .8-1 1.6" }],
      ["circle", { cx: 12, cy: 17.2, r: 0.8, fill: "currentColor", stroke: "none" }],
    ],
  },
};
const SPINNER: Node[] = [["path", { d: "M12 2a10 10 0 1 1-10 10" }]];

// a fork's or advice run's state: a spinner while it runs, a check once done, a cross if it failed, a question mark when it waits on you
export function ForkState({ state }: { state: string }) {
  const mark = STATE_MARK[state];
  return (
    <Icon
      iconNode={mark?.nodes ?? SPINNER}
      size={12}
      strokeWidth={mark ? 2.6 : 3}
      aria-label={mark?.label ?? state}
      className={`h-3 w-3 shrink-0 ${mark?.tone ?? "animate-spin text-wait"}`}
    />
  );
}

export type MenuState = "idle" | "working" | "waiting" | "suspended" | "asleep";
const STATE_LABEL: Record<MenuState, string> = { idle: "Idle", working: "Working", waiting: "Needs you", suspended: "Suspended", asleep: "Not resumed" };
const STATE_DOT: Record<MenuState, string> = { idle: "bg-ink-faint", working: "bg-live", waiting: "bg-wait", suspended: "border border-dashed border-ink-faint", asleep: "border border-dashed border-ink-faint" };

// an agent row's right-click menu: its state and memory, then workspace, conversation and process actions
export function AgentMenu({ x, state, since, pinned, done, onPin, onLink, onTags, onFork, nest, onHandoff, onAgentView, onMove, noMachine, onStop, onSuspend, onResume, onRestart, onRestartWith, onArchive, onClose, keys }: {
  x: Pick<TermSession, "rss">;
  state: MenuState;
  since: string | null;
  pinned: "top" | "section" | null;
  done: () => void;
  onPin: (kind: "top" | "section") => void;
  onLink: () => void;
  onTags?: () => void; // none: it has no card to put tags on
  onFork?: () => void;
  nest?: { under: string; run: () => void }; // a detached fork: back under the agent it was forked from
  onHandoff?: () => void; // pick the agent that takes this work over
  onAgentView?: () => void;
  onMove?: () => void; // pick the machine this conversation goes on with
  noMachine?: boolean; // none of the user's other machines takes one now
  onStop: () => void;
  onSuspend: () => void;
  onResume: () => void;
  onRestart?: () => void; // stop it and start it again on the same conversation
  onRestartWith?: () => void; // Gemini: pick its flags, then stop it and start it again
  onArchive?: () => void;
  onClose: () => void;
  keys?: boolean;
}) {
  const asleep = state === "suspended" || state === "asleep";
  const items: ActionItem[] = [
    { id: "pin", label: pinned === "top" ? "Unpin from top" : "Pin to top", icon: <PinIcon />, combo: { key: "p", label: "P" }, run: () => onPin("top"), group: 0 },
    {
      id: "pin-section", label: pinned === "section" ? "Unpin from section" : "Pin in section", icon: <PinIcon />,
      combo: { key: "p", shift: true, label: "⇧P" }, run: () => onPin("section"), group: 0, title: "first in its own section, never folded with the idle ones",
    },
    { id: "link", label: "Link to card…", icon: <LinkIcon />, combo: { key: "l", label: "L" }, run: onLink, group: 0 },
    {
      id: "tags", label: "Tags…", icon: <TagIcon />, combo: { key: "t", label: "T" }, run: onTags, group: 0,
      pill: onTags ? undefined : { text: "No card", tone: "wait" }, title: onTags ? "the tags of its card" : "tags sit on the agent's card: link it to one first",
    },
    ...(onFork
      ? [{ id: "fork", label: "Fork", icon: <ForkIcon />, combo: { key: "f", shift: true, label: "⇧F" }, run: onFork, group: 1, title: "a new agent in a new shell that starts from this conversation" }]
      : []),
    ...(nest
      ? [{ id: "nest", label: "Move back under its agent", icon: <NestIcon />, combo: { key: "d", label: "D" }, run: nest.run, group: 1, title: `list this fork under "${nest.under}" again` }]
      : []),
    ...(onHandoff && !asleep
      ? [{
        id: "handoff",
        label: "Hand off to…",
        icon: <HandoffIcon />,
        combo: { key: "h", label: "H" },
        run: state === "idle" ? onHandoff : undefined,
        pill: state === "working" ? { text: "Working", tone: "live" as const } : state === "waiting" ? { text: "Needs you", tone: "wait" as const } : undefined,
        group: 1,
        title: state === "idle"
          ? "it writes a handoff document, another agent (Codex, Gemini, Pi…) starts on it in a new shell, then this one exits with its own /exit"
          : "let it finish first",
      }]
      : []),
    ...(onAgentView && !asleep
      ? [{
        id: "agentview",
        label: "Open in agent view",
        icon: <AgentViewIcon />,
        combo: { key: "m", label: "M" },
        run: state === "idle" ? onAgentView : undefined,
        pill: state === "working" ? { text: "Working", tone: "live" as const } : state === "waiting" ? { text: "Needs you", tone: "wait" as const } : undefined,
        group: 1,
        title: state === "idle"
          ? "the agent exits in this shell and the same conversation continues in Trame's agent view"
          : "let it finish first",
      }]
      : []),
    ...(onMove && !asleep
      ? [{
        id: "move",
        label: "Continue on another machine…",
        icon: <MoveMachineIcon />,
        combo: { key: "o", label: "O" },
        run: state === "idle" && !noMachine ? onMove : undefined,
        pill: noMachine
          ? { text: "None ready", tone: "wait" as const }
          : state === "working" ? { text: "Working", tone: "live" as const } : state === "waiting" ? { text: "Needs you", tone: "wait" as const } : undefined,
        group: 1,
        title: noMachine
          ? "on the other one, choose Control in Settings › Agents › Remote, and leave Trame running"
          : state === "idle"
          ? "take the conversation and this folder's work to another of your machines; you choose which first"
          : "let it finish first",
      }]
      : []),
    ...(state === "working"
      ? [{ id: "stop", label: "Stop turn", icon: <StopIcon />, combo: { key: ".", mod: true, label: `${MOD}.` }, run: onStop, tone: "stop" as const, group: 2, title: "stop its current turn, as Esc would; the shell stays" }]
      : []),
    asleep
      ? { id: "resume", label: "Resume", icon: <PlayIcon />, combo: { key: "enter", label: "↵" }, run: onResume, tone: "resume", group: 2, title: "start the agent again on this conversation" }
      : {
        id: "suspend",
        label: "Suspend",
        icon: <MoonIcon />,
        combo: { key: "s", label: "S" },
        run: state === "idle" ? onSuspend : undefined,
        pill: state === "working" ? { text: "Working", tone: "live" } : state === "waiting" ? { text: "Needs you", tone: "wait" } : undefined,
        saves: state === "idle" && x.rss ? `−${fmtMem(x.rss)}` : undefined,
        group: 2,
        title: state === "working"
          ? "finish or stop the turn first"
          : state === "waiting"
          ? "answer it first"
          : "stop the agent to free its memory; opening the tab or typing in it resumes the same conversation",
      },
    ...(onRestart && !asleep
      ? [{ id: "restart", label: "Restart", icon: <RestartIcon />, combo: { key: "r", label: "R" }, run: onRestart, group: 2, title: "exit it, even mid-turn, and resume this conversation in the same shell" }]
      : []),
    ...(onRestartWith && !asleep
      ? [{ id: "restart-with", label: "Restart with…", icon: <RestartIcon />, combo: { key: "r", shift: true, label: "⇧R" }, run: onRestartWith, group: 2, title: "stop it, even mid-turn, and start it again on this conversation: sandbox, skip permissions" }]
      : []),
    ...(onArchive
      ? [{
        id: "archive",
        label: "Close & archive",
        icon: <ArchiveIcon />,
        combo: { key: "a", shift: true, label: "⇧A" },
        run: onArchive,
        tone: "danger" as const,
        group: 2,
        title: "close the shell and archive this conversation (leaves Recent; still in All sessions)",
      }]
      : []),
    { id: "close", label: "Close shell", icon: <CloseIcon />, combo: { key: "w", mod: true, label: `${MOD}W` }, run: onClose, tone: "danger", group: 2 },
  ];
  return (
    <ActionMenu
      keys={keys}
      done={done}
      items={items}
      head={{
        dot: STATE_DOT[state],
        label: `${STATE_LABEL[state]}${since ? ` · ${since}` : ""}`,
        meta: asleep ? "0 MB RAM" : x.rss ? `${fmtMem(x.rss)} RAM` : undefined,
        metaGood: asleep,
        metaTitle: "resident memory of the agent and the processes it started",
      }}
    />
  );
}

// the AGENTS header's count of left-over agents, opening their menu
export function LeftOverButton({ n, onClick }: { n: number; onClick: () => void }) {
  return (
    <button
      type="button"
      title={`${n} left over: idle agents whose follow-ups have waited over a day; suspend or resume them`}
      aria-label={`${n} left over`}
      className={`flex flex-row items-center gap-1 whitespace-nowrap rounded px-1 ${SECTION_LABEL} tracking-normal hover:bg-hover hover:text-ink-soft`}
      onClick={onClick}
    >
      <MoonIcon size={11} />
      {String(n)}
    </button>
  );
}

// a project group's header, in the sidebar and in the agents' own window
export const GROUP_HEAD = `flex flex-row items-center gap-1.5 rounded-md bg-well px-2 py-1 ${SECTION_LABEL}`;

// in place of agents moved to a window of their own: how many, and a click to show that window
export function PoppedLink({ n, onShow, title }: { n: number; onShow: () => void; title: string }) {
  return (
    <button
      type="button"
      onClick={onShow}
      title={title}
      className="mx-2 flex flex-row items-center gap-1.5 rounded-md px-2 py-1 text-left text-[11.5px] text-ink-muted hover:bg-active-row hover:text-ink-soft"
    >
      <PopOutIcon size={12} />
      {n} in their own window · show
    </button>
  );
}

// the AGENTS header's left-over menu: their memory, then suspend the idle ones or resume the suspended ones
export function LeftOverMenu({ xs, done, onSuspend, onResume, keys }: {
  xs: Pick<TermSession, "asleep" | "rss" | "term">[];
  done: () => void;
  onSuspend: (terms: string[]) => void;
  onResume: (terms: string[]) => void;
  keys?: boolean;
}) {
  const awake = xs.filter((x) => !x.asleep);
  const asleep = xs.filter((x) => x.asleep);
  const rss = awake.reduce((sum, x) => sum + (x.rss ?? 0), 0);
  return (
    <ActionMenu
      keys={keys}
      done={done}
      head={{ label: `Left over · ${awake.length} idle`, meta: fmtMem(rss) }}
      items={[
        {
          id: "suspend",
          label: "Suspend all idle",
          icon: <MoonIcon />,
          run: awake.length ? () => onSuspend(awake.map((x) => x.term)) : undefined,
          saves: rss > 0 ? `−${fmtMem(rss)}` : undefined,
          group: 0,
          title: "stop every idle left-over agent to free its memory; each resumes on Enter in its tab",
        },
        {
          id: "resume",
          label: `Resume suspended${asleep.length ? ` (${asleep.length})` : ""}`,
          icon: <PlayIcon />,
          run: asleep.length ? () => onResume(asleep.map((x) => x.term)) : undefined,
          group: 0,
          title: "start every suspended left-over agent again",
        },
      ]}
    />
  );
}

const asleepTitle = (x: TermSession) =>
  x.suspended ? "suspended to free memory: press Enter in its tab, or Resume, to wake it" : "restored at launch: press Enter in its tab, or Resume, to wake it";
const asleepLabel = (x: TermSession) =>
  x.suspended
    ? <span className="flex flex-row items-center gap-1" title={asleepTitle(x)}><MoonIcon size={10} />suspended</span>
    : <span title={asleepTitle(x)}>not resumed</span>;
const projectName = (board: BoardData | null, id: string) => board?.projects.find((p) => p.id === id)?.name ?? "";
const seen = (x: TermSession) => x.updated_at ?? x.started_at ?? 0;
const LEFT_OVER_MS = 24 * 3600_000;
// open follow-ups, untouched for over a day
const isLeftOver = (x: TermSession, open: number) => open > 0 && seen(x) > 0 && Date.now() - seen(x) > LEFT_OVER_MS;

// the tags of an agent's card: its own to edit, and those its story or project gives it
function AgentTags({ own, all, onChange }: { own: string[]; all: string[]; onChange: (next: string[]) => void }) {
  const inherited = all.filter((tag) => !own.includes(tag));
  return (
    <div id="term-tags" className="flex flex-col gap-2">
      <span className={SECTION_LABEL}>TAGS</span>
      <TagEditor tags={own} onChange={onChange} />
      {inherited.length > 0 && (
        <div className="flex flex-col gap-1">
          <span className="text-[11px] text-ink-faint">From its story or project</span>
          <TagChips keys={inherited} />
        </div>
      )}
    </div>
  );
}

const ROW_TAGS = 3;

function AgentLine({ l, x, title, name, fu = [], repo, unseen = false, tags = [], tail }: {
  l?: Live; x?: TermSession; title?: string; name?: string; fu?: FollowUp[]; repo?: string | null; unseen?: boolean; tags?: string[]; tail: React.ReactNode;
}) {
  if (!l && !x) return null;
  const { state, detail } = activity(x, l, unseen);
  const model = shortModel(l?.a.model ?? x?.model);
  const waiting = state === "waiting";
  return (
    <>
      <AgentHeading title={title ?? (x ? sessionLabel(x) : l?.a.name ?? name ?? l!.a.session_title)}
        harness={l?.a.harness ?? x!.agent} icon={l?.a.icon} account={x?.account}
        hint={x ? `${x.agent} · ${x.id}` : name} tail={tail} />
      {detail && (
        <span className={`w-full pl-5 text-[11.5px] ${waiting ? "line-clamp-2 text-wait" : "truncate text-ink-soft"}`} title={detail}>
          {detail}
        </span>
      )}
      <span className="flex w-full flex-row items-center gap-1.5 pl-5 pt-0.5 text-[11px] text-ink-muted">
        <span className="flex min-w-0 flex-1 flex-row items-center gap-1 overflow-hidden whitespace-nowrap" title={l?.a.model ?? x?.model ?? undefined}>
          {/* the state stays whole: the folder and model give way first */}
          <span className="flex shrink-0 flex-row items-center">
          {state === "failed" ? <span className="text-blocked">failed</span>
            : waiting ? <span className="text-wait">needs you</span>
            : state === "finished" ? <span className="text-copper">new reply</span>
            : x?.asleep && !fu.length
            ? asleepLabel(x)
            : state === "working"
            ? <span className="flex flex-row items-center gap-1 text-live"><PresenceDot state="working" />working</span>
            : state === "done"
            ? <span className="text-live">✓ done</span>
            : x && fu.length
            ? (
              <span
                title={fu.map((f) => `${f.state === "done" ? "✓" : f.state === "todo" ? "☐" : "…"} ${f.item}`).join("\n")}
                className={`flex flex-row items-center gap-1.5 ${
                  isLeftOver(x, openCount(fu)) ? "rounded-full border border-wait/45 px-1.5 text-wait" : openCount(fu) ? "text-copper" : "text-ink-soft"
                }`}
              >
                {x.asleep && <span title={asleepTitle(x)}><MoonIcon size={10} /></span>}
                {openCount(fu) ? `${openCount(fu)} left` : "all done"}
                {fu.some((f) => f.state !== "todo") && <FollowBar fu={fu} />}
              </span>
            )
            : "idle"}
          </span>
          {(model || repo) && <span className="min-w-0 truncate">· {[repo, model].filter(Boolean).join(" · ")}</span>}
        </span>
        <span className="shrink-0 font-mono text-[10px] tabular-nums">
          {l ? <Elapsed since={l.a.since} state={l.state} /> : x && seen(x) > 0 && <TermAge since={seen(x)} />}
        </span>
      </span>
      {tags.length > 0 && (
        <span id={x && `term-tags-${x.term}`} className="flex w-full flex-row items-center gap-1 overflow-hidden pl-5 pt-1">
          <TagChips keys={tags.slice(0, ROW_TAGS)} />
          {tags.length > ROW_TAGS && <span className="shrink-0 text-[10px] text-ink-faint">+{tags.length - ROW_TAGS}</span>}
        </span>
      )}
    </>
  );
}

// how long ago, coarse: 4m, 2h, 3d
export const age = (since: number) => {
  const m = Math.max(1, Math.round((Date.now() - since) / 60_000));
  return m < 60 ? `${m}m` : m < 1440 ? `${Math.floor(m / 60)}h` : `${Math.floor(m / 1440)}d`;
};

// `age`, kept current while shown
export function TermAge({ since }: { since: number }) {
  const minutes = Math.max(1, Math.round((Date.now() - since) / 60_000));
  const bucket = minutes < 60 ? 1 : minutes < 1440 ? 60 : 1440;
  useRefreshAt(since + ((Math.floor(minutes / bucket) + 1) * bucket - 0.5) * 60_000);
  return age(since);
}
