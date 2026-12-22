// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Code2, SlidersHorizontal } from "lucide-react";
import {
  getSettings,
  getStats,
  patchSettings,
  type BoardData,
  type PageDetail,
  type ProjectRange,
  type ProjectViewConfig,
  type ProjectViewsSettings,
  type ProjectWidgetId,
} from "../api";
import { CheckRow, Footer, IconButton, label as modalLabel, Modal } from "../modals/modal-ui";
import { useTrackSubView } from "../app/view-usage";
import type { HostRef } from "../reconciler";
import { createPortal, overlayRoot } from "../reconciler/portal";
import { SegToggle } from "../screens/controls";
import { SECTION_LABEL } from "../term/controls";
import { sessionTagKeys, storyOf } from "../tree";
import { pageSessions, useFinishedPrs } from "./PageSessions";
import {
  AgingRule,
  InProgressWidget,
  InsightsHeatmapWidget,
  InsightsModelsWidget,
  InsightsSpendWidget,
  InsightsTagsWidget,
  InsightsTopCardsWidget,
  KpisStrip,
  NotesDocsWidget,
  OldestWidget,
  OpenStoriesWidget,
  OpenTicketsWidget,
  ProjectGraphView,
  ProjectTimelineView,
  ProjectTimeView,
  ReposWidget,
  TriageChip,
  TriageDrawer,
  UntaggedChip,
  useTriageState,
  type WidgetCtx,
} from "./project-widgets";
import {
  buildProjectWorkItems,
  DEFAULT_PROJECT_VIEWS,
  isWidgetEnabled,
  parseProjectViewJson,
  PROJECT_RANGES,
  PROJECT_WIDGETS,
  projectRangePeriod,
  resolveProjectView,
  sliceProjectStats,
  toggleWidget,
  type AgeBucket,
  type ResolvedProjectView,
} from "./project-view-model";

type Props = {
  page: PageDetail;
  board?: BoardData | null;
  headerSlot: ReactNode;
  notesSlot: ReactNode;
  onOpenPage: (id: string) => void;
  onOpenSession: (id: string) => void;
  onOpenBoard?: (q: string) => void;
  onChanged: () => void;
  onNewStory: () => void;
};

type SaveScope = "project" | "default";
type ProjectTab = "overview" | "time" | "timeline" | "graph";
type TabDef = { id: ProjectTab; label: string; count?: number };

/** Modal to inspect and edit the declarative JSON layout config directly. */
function EditJsonModal({
  resolved,
  scope,
  onScope,
  onSave,
  onResetOverride,
  onClose,
}: {
  resolved: ResolvedProjectView;
  scope: SaveScope;
  onScope: (s: SaveScope) => void;
  onSave: (cfg: ProjectViewConfig, scope: SaveScope) => Promise<void>;
  onResetOverride: () => Promise<void>;
  onClose: () => void;
}) {
  const [text, setText] = useState(() => JSON.stringify(resolved.editable, null, 2));
  const [busy, setBusy] = useState(false);
  const parsed = useMemo(() => parseProjectViewJson(text), [text]);

  const submit = async () => {
    if (!parsed.ok || busy) return;
    setBusy(true);
    try {
      await onSave(parsed.value, scope);
      onClose();
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal
      id="project-view-json-modal"
      width={620}
      busy={busy}
      onClose={onClose}
      onSubmit={() => void submit()}
      header={
        <>
          <Code2 size={14} className="text-copper" />
          <span className={modalLabel}>PROJECT VIEW JSON</span>
          <span className="flex-1" />
          <SegToggle
            value={scope}
            onChange={onScope}
            options={[
              { value: "project", label: "This project" },
              { value: "default", label: "Global default" },
            ]}
          />
          <IconButton title="Close" onClick={onClose}>✕</IconButton>
        </>
      }
      footer={
        <div className="flex w-full flex-col gap-2">
          <Footer
            id="project-view-json-save"
            hint={parsed.ok ? "Stored in settings.json under projectViews" : parsed.error}
            action="Apply JSON"
            disabled={!parsed.ok}
            busy={busy}
            onClose={onClose}
            onSubmit={() => void submit()}
          />
        </div>
      }
    >
      <span className="text-xs text-ink-muted">
        Slots: top, deck, main, side, bottom · Ranges: 7, 30, 90, 365 · Omit slots to use Mission defaults.
      </span>
      <textarea
        id="project-view-json-input"
        aria-label="Project view JSON configuration"
        value={text}
        onChange={(e) => setText(e.target.value)}
        className="min-h-[260px] w-full rounded-lg border border-chipline bg-block p-3 font-mono text-[12px] leading-relaxed text-ink outline-none focus-visible:border-copper"
      />
      {!parsed.ok && <span className="text-xs text-blocked">{parsed.error}</span>}
      <div className="flex flex-row items-center gap-2">
        <button
          type="button"
          onClick={() =>
            setText(
              JSON.stringify(
                {
                  shell: resolved.shell,
                  range: resolved.range,
                  stalledDays: resolved.stalledDays,
                  triageCollapsed: resolved.triageCollapsed,
                },
                null,
                2,
              ),
            )
          }
          className="rounded border border-line px-2 py-1 text-[11px] text-ink-muted hover:bg-hover hover:text-ink"
        >
          Reset slots to preset
        </button>
        {resolved.hasOverride && (
          <button
            type="button"
            onClick={() => void onResetOverride().then(onClose)}
            className="rounded border border-line px-2 py-1 text-[11px] text-copper hover:bg-hover"
          >
            Clear project override
          </button>
        )}
      </div>
    </Modal>
  );
}

/** Header tab bar (Overview · Time · Timeline · Graph) + range, Display, JSON controls. */
function CommandToolbar({
  resolved,
  tabs,
  activeTab,
  onSelectTab,
  showRange,
  scope,
  onScope,
  onSelectRange,
  onToggleWidget,
  onSetStalled,
  onSetTriageCollapsed,
  onResetOverride,
  onOpenJson,
}: {
  resolved: ResolvedProjectView;
  tabs: TabDef[];
  activeTab: ProjectTab;
  onSelectTab: (tab: ProjectTab) => void;
  showRange: boolean;
  scope: SaveScope;
  onScope: (s: SaveScope) => void;
  onSelectRange: (range: ProjectRange) => void;
  onToggleWidget: (widget: ProjectWidgetId) => void;
  onSetStalled: (days: number) => void;
  onSetTriageCollapsed: (collapsed: boolean) => void;
  onResetOverride: () => void;
  onOpenJson: () => void;
}) {
  const [menuPos, setMenuPos] = useState<{ left: number; top: number } | null>(null);
  const displayBtn = useRef<HostRef>(null);

  return (
    <div className="flex min-w-0 flex-row flex-wrap items-end justify-between gap-x-4 gap-y-2">
      <div id="project-view-tabs" role="tablist" className="flex flex-row items-center gap-4">
        {tabs.map((t) => {
          const selected = activeTab === t.id;
          return (
            <button
              key={t.id}
              id={`project-tab-${t.id}`}
              type="button"
              role="tab"
              aria-selected={selected}
              onClick={() => onSelectTab(t.id)}
              className={`-mb-px flex flex-row items-center gap-1.5 border-b-2 pb-2.5 pt-1 text-[12.5px] font-medium ${
                selected ? "border-copper text-ink" : "border-transparent text-ink-muted hover:text-ink-soft"
              }`}
            >
              <span>{t.label}</span>
              {t.count !== undefined && (
                <span className={`font-mono text-[11px] ${selected ? "text-copper" : "text-ink-faint"}`}>
                  {t.count}
                </span>
              )}
            </button>
          );
        })}
      </div>
      <div className="flex flex-row items-center gap-2 pb-2">
        {showRange && (
          <SegToggle
            value={resolved.range}
            onChange={onSelectRange}
            options={PROJECT_RANGES.map((r) => ({ value: r.value, label: r.label }))}
          />
        )}
        <button
          id="project-display-btn"
          ref={displayBtn}
          type="button"
          aria-haspopup="menu"
          aria-expanded={Boolean(menuPos)}
          onClick={() => {
            const rect = displayBtn.current?.getBoundingClientRect();
            setMenuPos(menuPos || !rect ? null : { left: Math.max(12, rect.right - 290), top: rect.bottom + 6 });
          }}
          className={`flex flex-row items-center gap-1.5 rounded-md border px-2.5 py-1 text-[11.5px] ${
            resolved.hasOverride ? "border-copper/60 bg-copper/10 text-copper" : "border-line text-ink-soft hover:border-chipline hover:text-ink"
          }`}
        >
          <SlidersHorizontal size={12} />
          <span>Display</span>
        </button>
        <button
          id="project-json-btn"
          type="button"
          onClick={onOpenJson}
          title="Edit layout JSON in settings.json"
          className="flex flex-row items-center gap-1 rounded-md border border-line px-2 py-1 text-[11.5px] text-ink-muted hover:border-chipline hover:text-ink"
        >
          <Code2 size={12} />
          <span>JSON</span>
        </button>
      </div>

      {menuPos &&
        createPortal(
          <>
            <div className="absolute inset-0" onClick={() => setMenuPos(null)} />
            <div
              id="project-display-menu"
              role="menu"
              style={menuPos}
              className="absolute z-50 flex w-[290px] flex-col gap-2.5 rounded-xl border border-overlay-border bg-panel-modal p-3 shadow-lg"
            >
              <div className="flex flex-row items-center justify-between gap-2">
                <span className={SECTION_LABEL}>SAVE CHANGES TO</span>
                <SegToggle
                  value={scope}
                  onChange={onScope}
                  options={[
                    { value: "project", label: "This project" },
                    { value: "default", label: "Default" },
                  ]}
                />
              </div>

              <div className="flex flex-row items-center justify-between gap-2">
                <span className="text-xs text-ink-soft">Stalled after</span>
                <div className="flex flex-row gap-1">
                  {[3, 7, 14, 30].map((d) => (
                    <button
                      key={d}
                      type="button"
                      onClick={() => onSetStalled(d)}
                      className={`rounded border px-1.5 py-0.5 font-mono text-[10.5px] ${
                        resolved.stalledDays === d ? "border-copper text-copper" : "border-line text-ink-muted hover:text-ink"
                      }`}
                    >
                      {d}d
                    </button>
                  ))}
                </div>
              </div>

              <CheckRow
                on={resolved.triageCollapsed}
                label="Collapse finished PRs by default"
                onChange={onSetTriageCollapsed}
              />

              <div className="flex flex-col gap-1 border-t border-line pt-2">
                <span className={SECTION_LABEL}>VIEW TABS</span>
                {PROJECT_WIDGETS.filter((w) => w.group === "Views").map((w) => (
                  <CheckRow
                    key={w.id}
                    on={isWidgetEnabled(resolved, w.id)}
                    label={w.label}
                    onChange={() => onToggleWidget(w.id)}
                  />
                ))}
              </div>

              <div className="flex flex-col gap-1 border-t border-line pt-2">
                <span className={SECTION_LABEL}>CORE WIDGETS</span>
                {PROJECT_WIDGETS.filter((w) => w.group === "Core").map((w) => (
                  <CheckRow
                    key={w.id}
                    on={isWidgetEnabled(resolved, w.id)}
                    label={w.label}
                    onChange={() => onToggleWidget(w.id)}
                  />
                ))}
              </div>

              <div className="flex flex-col gap-1 border-t border-line pt-2">
                <span className={SECTION_LABEL}>INSIGHTS WIDGETS</span>
                {PROJECT_WIDGETS.filter((w) => w.group === "Insights").map((w) => (
                  <CheckRow
                    key={w.id}
                    on={isWidgetEnabled(resolved, w.id)}
                    label={w.label}
                    onChange={() => onToggleWidget(w.id)}
                  />
                ))}
              </div>

              <div className="flex flex-row items-center justify-between gap-2 border-t border-line pt-2">
                <button
                  type="button"
                  onClick={() => {
                    setMenuPos(null);
                    onOpenJson();
                  }}
                  className="text-[11px] text-copper hover:underline"
                >
                  Edit layout JSON…
                </button>
                {resolved.hasOverride && (
                  <button
                    type="button"
                    onClick={() => {
                      setMenuPos(null);
                      onResetOverride();
                    }}
                    className="text-[11px] text-ink-muted hover:text-ink"
                  >
                    Use default
                  </button>
                )}
              </div>
            </div>
          </>,
          overlayRoot,
        )}
    </div>
  );
}

function renderCellWidget(id: ProjectWidgetId, ctx: WidgetCtx): ReactNode {
  switch (id) {
    case "open-us":
      return <OpenStoriesWidget key={id} ctx={ctx} filterBucket frameless />;
    case "open-tickets":
      return <OpenTicketsWidget key={id} ctx={ctx} filterBucket frameless />;
    case "oldest":
      return <OldestWidget key={id} ctx={ctx} filterBucket frameless />;
    case "in-progress":
      return <InProgressWidget key={id} ctx={ctx} frameless />;
    case "notes-docs":
      return <NotesDocsWidget key={id} ctx={ctx} frameless />;
    case "repos":
      return <ReposWidget key={id} ctx={ctx} />;
    case "insights.heatmap":
      return <InsightsHeatmapWidget key={id} ctx={ctx} frameless />;
    case "insights.spend":
      return <InsightsSpendWidget key={id} ctx={ctx} frameless />;
    case "insights.models":
      return <InsightsModelsWidget key={id} ctx={ctx} frameless />;
    case "insights.top-cards":
      return <InsightsTopCardsWidget key={id} ctx={ctx} frameless />;
    case "insights.tags":
      return <InsightsTagsWidget key={id} ctx={ctx} frameless />;
    default:
      return null;
  }
}

/** Unified Typographic Command Sheet project page workspace (zero box-soup). */
export function ProjectWorkspace({
  page,
  board,
  headerSlot,
  notesSlot,
  onOpenPage,
  onOpenSession,
  onOpenBoard,
  onChanged,
  onNewStory,
}: Props) {
  const [viewSettings, setViewSettings] = useState<ProjectViewsSettings>(DEFAULT_PROJECT_VIEWS);
  const [scope, setScope] = useState<SaveScope>("project");
  const [activeTabRaw, setActiveTab] = useState<ProjectTab>("overview");
  const [jsonOpen, setJsonOpen] = useState(false);
  const [ageBucket, setAgeBucket] = useState<AgeBucket | "all">("all");
  const [layoutTier, setLayoutTier] = useState<"wide" | "medium" | "narrow">("wide");
  const [rawStats, setRawStats] = useState<Awaited<ReturnType<typeof getStats>> | null>(null);
  const [statsLoading, setStatsLoading] = useState(true);

  useEffect(() => {
    setActiveTab("overview");
  }, [page.id]);

  useEffect(() => {
    let active = true;
    void getSettings()
      .then((s) => {
        if (!active) return;
        if (s.projectViews) {
          setViewSettings(s.projectViews);
          setScope(s.projectViews.overrides?.[page.id] ? "project" : "default");
        }
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [page.id]);

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    const load = async () => {
      try {
        const next = await getStats();
        if (!active) return;
        setRawStats(next);
        setStatsLoading(false);
        if (next.prs.pending || next.devices.pending) timer = setTimeout(() => void load(), 8000);
      } catch {
        if (active) setStatsLoading(false);
      }
    };
    void load();
    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [page.id]);

  const resolved = useMemo(() => resolveProjectView(viewSettings, page.id), [viewSettings, page.id]);

  const saveConfig = async (cfg: ProjectViewConfig, target: SaveScope = scope) => {
    const next: ProjectViewsSettings =
      target === "default"
        ? { default: cfg, overrides: { ...viewSettings.overrides } }
        : { default: viewSettings.default, overrides: { ...viewSettings.overrides, [page.id]: cfg } };
    setViewSettings(next);
    const saved = await patchSettings({ projectViews: next }).catch(() => null);
    if (saved?.projectViews) setViewSettings(saved.projectViews);
  };

  const resetOverride = async () => {
    const overrides = { ...viewSettings.overrides };
    delete overrides[page.id];
    const next: ProjectViewsSettings = { default: viewSettings.default, overrides };
    setViewSettings(next);
    const saved = await patchSettings({ projectViews: next }).catch(() => null);
    if (saved?.projectViews) setViewSettings(saved.projectViews);
  };

  const { byId, displayed, statuses } = useMemo(() => pageSessions(page, board), [page, board]);
  const current = useMemo(() => displayed.filter((s) => !statuses.get(s.status)?.terminal), [displayed, statuses]);
  const doneSessions = useMemo(() => displayed.filter((s) => statuses.get(s.status)?.terminal), [displayed, statuses]);
  const finishedStates = useFinishedPrs(current);
  const recentlyFinished = useMemo(() => current.filter(({ id }) => finishedStates.has(id)), [current, finishedStates]);
  const openSessions = useMemo(() => current.filter(({ id }) => !finishedStates.has(id)), [current, finishedStates]);

  const storyById = useMemo(
    () => new Map(page.children.filter((c) => c.kind === "story").map((c) => [c.id, c])),
    [page.children],
  );
  const storyBySession = useMemo(() => {
    const map = new Map<string, string>();
    for (const s of displayed) {
      const st = storyOf(s, byId);
      if (st && storyById.has(st.id)) map.set(s.id, st.id);
    }
    return map;
  }, [displayed, byId, storyById]);

  const projectSessionIds = useMemo(() => new Set(displayed.map((s) => s.id)), [displayed]);
  const stats = useMemo(
    () => (rawStats ? sliceProjectStats(rawStats, page.id, projectSessionIds, Number(resolved.range)) : null),
    [rawStats, page.id, projectSessionIds, resolved.range],
  );
  const rangePeriod = useMemo(
    () => (rawStats ? projectRangePeriod(rawStats.today, Number(resolved.range)) : null),
    [rawStats, resolved.range],
  );
  const untaggedCount = useMemo(
    () => displayed.filter((s) => sessionTagKeys(s, byId).length === 0).length,
    [displayed, byId],
  );

  const workItems = useMemo(
    () =>
      buildProjectWorkItems({
        page,
        board,
        openSessions,
        allSessions: displayed,
        statuses,
        storyBySession,
        cardUsage: stats?.cardUsage,
      }),
    [page, board, openSessions, displayed, statuses, storyBySession, stats?.cardUsage],
  );

  const ctx: WidgetCtx = {
    page,
    board,
    byId,
    statuses,
    displayed,
    openSessions,
    doneSessions,
    recentlyFinished,
    finishedStates,
    storyById,
    storyBySession,
    stories: workItems.stories,
    tickets: workItems.tickets,
    cards: workItems.cards,
    allItems: workItems.all,
    stats,
    rawStats,
    rangePeriod,
    statsLoading,
    stalledDays: resolved.stalledDays,
    range: resolved.range,
    triageCollapsed: resolved.triageCollapsed,
    ageBucket,
    onAgeBucket: setAgeBucket,
    onOpenPage,
    onOpenSession,
    onOpenBoard,
    onChanged,
    onNewStory,
    notesSlot,
  };

  const triage = useTriageState(ctx);
  const wide = layoutTier === "wide";
  const medium = layoutTier !== "narrow";

  const showTriage = isWidgetEnabled(resolved, "triage");
  const showKpis = isWidgetEnabled(resolved, "kpis");
  const showAging = isWidgetEnabled(resolved, "age-radar");
  const deckWidgets = resolved.slots.deck ?? [];
  const mainWidgets = resolved.slots.main ?? [];
  const intelWidgets = resolved.slots.side ?? [];
  const showGraph = isWidgetEnabled(resolved, "graph");
  const showTimeline = isWidgetEnabled(resolved, "timeline");
  const showTime = isWidgetEnabled(resolved, "time");
  const hasWorkSurface = deckWidgets.length > 0 || mainWidgets.length > 0;
  const hasIntelSurface = intelWidgets.length > 0;
  const tabs: TabDef[] = [
    { id: "overview", label: "Overview" },
    ...(showTime ? [{ id: "time" as const, label: "Time" }] : []),
    ...(showTimeline ? [{ id: "timeline" as const, label: "Timeline" }] : []),
    ...(showGraph ? [{ id: "graph" as const, label: "Graph", count: openSessions.length }] : []),
  ];
  const activeTab: ProjectTab = tabs.some((t) => t.id === activeTabRaw) ? activeTabRaw : "overview";
  useTrackSubView(activeTab !== "overview" ? `project:deep:${activeTab}` : null);
  const hasStatusChips = (showTriage && triage.visible.length > 0) || (untaggedCount > 0 && Boolean(onOpenBoard));

  return (
    <div
      id="project-workspace"
      onLayout={(box) => {
        const next = box.width >= 920 ? "wide" : box.width >= 620 ? "medium" : "narrow";
        setLayoutTier((prev) => (prev === next ? prev : next));
      }}
      className="flex min-h-0 w-full flex-1 flex-col"
    >
      {/* Pinned Project Header + Top-Level View Tabs */}
      <div className="shrink-0 border-b border-line">
        <div className="mx-auto flex w-full max-w-[1260px] flex-col gap-2.5 px-7 pt-5">
          {headerSlot}
          <CommandToolbar
            resolved={resolved}
            tabs={tabs}
            activeTab={activeTab}
            onSelectTab={setActiveTab}
            showRange={activeTab === "overview" || activeTab === "time"}
            scope={scope}
            onScope={setScope}
            onSelectRange={(range) => void saveConfig({ ...resolved.editable, range })}
            onToggleWidget={(widget) => void saveConfig(toggleWidget(resolved, widget))}
            onSetStalled={(stalledDays) => void saveConfig({ ...resolved.editable, stalledDays })}
            onSetTriageCollapsed={(triageCollapsed) => void saveConfig({ ...resolved.editable, triageCollapsed })}
            onResetOverride={() => void resetOverride()}
            onOpenJson={() => setJsonOpen(true)}
          />
        </div>
      </div>

      {/* Tab Body */}
      {activeTab === "overview" && (
        <div id="project-overview-scroll" className="min-h-0 flex-1 overflow-y-auto">
          <div className="mx-auto flex w-full max-w-[1260px] flex-col gap-5 px-7 py-5">
            {(hasStatusChips || showAging || (showTriage && triage.expanded)) && (
              <div className="flex min-w-0 flex-col gap-3">
                {hasStatusChips && (
                  <div className="flex min-w-0 flex-row flex-wrap items-center gap-2">
                    {showTriage && (
                      <TriageChip
                        count={triage.visible.length}
                        expanded={triage.expanded}
                        onToggle={() => triage.setExpanded((v) => !v)}
                      />
                    )}
                    <UntaggedChip count={untaggedCount} projectTitle={page.title} onOpenBoard={onOpenBoard} />
                  </div>
                )}
                {showAging && <AgingRule ctx={ctx} />}
                {showTriage && triage.expanded && (
                  <TriageDrawer
                    ctx={ctx}
                    visible={triage.visible}
                    busy={triage.busy}
                    onCloseOne={(id) => void triage.closeOne(id)}
                    onCloseAll={() => void triage.closeAll()}
                    onHide={() => triage.setExpanded(false)}
                  />
                )}
              </div>
            )}

            {/* Borderless Typographic KPI Hairline Strip */}
            {showKpis && (
              <KpisStrip
                ctx={ctx}
                cols={wide ? 6 : medium ? 3 : 2}
                onOpenTime={showTime ? () => setActiveTab("time") : undefined}
              />
            )}

            {/* ONE Unified Work Surface (3 hairline preview columns + paginated In Progress) */}
            {hasWorkSurface && (
              <div id="project-work-surface" className="flex min-w-0 flex-col overflow-hidden rounded-xl border border-line bg-panel">
                {deckWidgets.length > 0 && (
                  <div
                    className={`grid ${mainWidgets.length > 0 ? "border-b border-line" : ""} ${
                      wide && deckWidgets.length === 3
                        ? "grid-cols-3"
                        : medium && deckWidgets.length >= 2
                          ? "grid-cols-2"
                          : "grid-cols-1"
                    }`}
                  >
                    {deckWidgets.map((w, i) => {
                      const isLastCol = wide
                        ? i === deckWidgets.length - 1
                        : medium
                          ? i % 2 === 1 || i === deckWidgets.length - 1
                          : true;
                      const needsBottom = !wide && i < deckWidgets.length - 1;
                      return (
                        <div
                          key={w}
                          className={`min-w-0 p-4 ${!isLastCol ? "border-r border-line-soft" : ""} ${needsBottom ? "border-b border-line-soft" : ""}`}
                        >
                          {renderCellWidget(w, ctx)}
                        </div>
                      );
                    })}
                  </div>
                )}
                {mainWidgets.map((w, i) => (
                  <div key={w} className={`min-w-0 p-4 ${i > 0 ? "border-t border-line-soft" : ""}`}>
                    {renderCellWidget(w, ctx)}
                  </div>
                ))}
              </div>
            )}

            {/* ONE Unified Intelligence Footer Strip */}
            {hasIntelSurface && (
              <div id="project-intel-surface" className="flex min-w-0 flex-col overflow-hidden rounded-xl border border-line bg-well">
                <div
                  className={`grid ${
                    wide && intelWidgets.length >= 3
                      ? "grid-cols-3"
                      : medium && intelWidgets.length >= 2
                        ? "grid-cols-2"
                        : "grid-cols-1"
                  }`}
                >
                  {intelWidgets.map((w, i) => {
                    const cols = wide && intelWidgets.length >= 3 ? 3 : medium && intelWidgets.length >= 2 ? 2 : 1;
                    const isLastInRow = (i + 1) % cols === 0 || i === intelWidgets.length - 1;
                    const needsBottom = i + cols < intelWidgets.length;
                    return (
                      <div
                        key={w}
                        className={`min-w-0 p-4 ${!isLastInRow ? "border-r border-line-soft" : ""} ${needsBottom ? "border-b border-line-soft" : ""}`}
                      >
                        {renderCellWidget(w, ctx)}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        </div>
      )}

      {activeTab === "time" && <ProjectTimeView ctx={ctx} />}
      {activeTab === "timeline" && <ProjectTimelineView ctx={ctx} />}
      {activeTab === "graph" && <ProjectGraphView ctx={ctx} onClose={() => setActiveTab("overview")} />}

      {jsonOpen && (
        <EditJsonModal
          resolved={resolved}
          scope={scope}
          onScope={setScope}
          onSave={saveConfig}
          onResetOverride={resetOverride}
          onClose={() => setJsonOpen(false)}
        />
      )}
    </div>
  );
}
