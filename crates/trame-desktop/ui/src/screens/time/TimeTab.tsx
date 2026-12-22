// Insights → Time: where the estimated work on cards went, as an overview and a deep dive.
import { useMemo, useState } from "react";
import type { BoardData, getStats } from "../../api";
import { Select } from "../../modals/modal-ui";
import { pagesById, projectOf, sessionTagKeys, storyOf } from "../../tree";
import { usePreference } from "../controls";
import { useTrackSubView } from "../../app/view-usage";
import { DeepDive } from "./DeepDive";
import { Note, Seg, shortLabel } from "./kit";
import { type CardMeta, kindOf, timeModel } from "./model";
import { Overview } from "./Overview";

type Stats = Awaited<ReturnType<typeof getStats>>;
const VIEWS = [{ value: "overview", label: "Overview", id: "time-view-overview" }, { value: "deep", label: "Deep dive", id: "time-view-deep" }] as const;

export function TimeTab({ data, board, from, through, onOpenSession, width, projectId }: {
  data: Stats; board: BoardData | null; from: string; through: string; onOpenSession: (id: string) => void; width: number; projectId?: string;
}) {
  const [view, setView] = usePreference<"overview" | "deep">("trame:insightsTimeView", "overview", (saved) => saved === "deep" ? "deep" : "overview");
  useTrackSubView(`time:${view}`);
  const [project, setProject] = usePreference<string>("trame:insightsTimeProject", "all", (saved) => saved);
  const [main, setMain] = useState<string | null>(null);
  const { cards, projects } = useMemo(() => {
    const byId = pagesById(board?.pages ?? []);
    const cards = new Map<string, CardMeta & { project: string | null }>();
    for (const s of board?.sessions ?? []) {
      const story = storyOf(s, byId);
      cards.set(s.id, {
        title: s.title, story: story?.id ?? `card:${s.id}`, storyTitle: story?.title ?? s.title,
        kind: kindOf(sessionTagKeys(s, byId)).kind, project: projectOf(s, byId) ?? s.client_id,
      });
    }
    return { cards, projects: new Map(board?.projects.map((p) => [p.id, p.name])) };
  }, [board]);
  const tokens = useMemo(() => {
    const out = new Map<string, number>();
    for (const u of data.cards) if (u.d >= from && u.d <= through) out.set(u.s, (out.get(u.s) ?? 0) + u.tokens);
    return out;
  }, [data, from, through]);
  // projects ranked by worked hours, for the filter
  const ranked = useMemo(() => {
    const per = new Map<string, number>();
    for (const { s, a, b } of data.sittings) {
      const p = cards.get(s)?.project;
      if (p) per.set(p, (per.get(p) ?? 0) + b - a);
    }
    return [...per].sort((x, y) => y[1] - x[1]).slice(0, 4).map(([id]) => id);
  }, [data, cards]);
  const options = [{ value: "all", label: "All" }, ...ranked.map((id) => ({ value: id, label: projects.get(id) ?? "Project" }))];
  const chosen = projectId ?? (options.some((o) => o.value === project) ? project : "all");
  const model = useMemo(() => {
    const scoped = chosen === "all" ? cards : new Map([...cards].filter(([, c]) => c.project === chosen));
    return timeModel({ sittings: data.sittings, cards: scoped, tokens, from, through, main });
  }, [data, cards, tokens, from, through, main, chosen]);
  const mainTitle = shortLabel(model.main?.title ?? "Main story", 28);
  const props = { model, wide: width >= 850, onOpenSession, mainTitle };
  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-row flex-wrap items-center gap-2">
        <Seg options={[...VIEWS]} value={view} onChange={setView} />
        {!projectId && options.length > 2 && <Seg options={options} value={chosen} onChange={(p) => { setProject(p); setMain(null); }} />}
        {model.stories.length > 0 && <div className="flex flex-row items-center gap-1.5 text-[11.5px] text-ink-muted">
          <span>Main story</span>
          <Select value={model.main?.id ?? ""} onChange={setMain} className="w-[240px] rounded-md border border-chipline px-2 py-1 text-[11.5px] text-ink"
            options={model.stories.slice(0, 40).map((s) => ({ value: s.id, label: s.title }))} />
        </div>}
      </div>
      <Note>Estimated from worklog entries and agent joins on cards: entries at most 30 min apart form one block, plus 10 min after the last; bulk triage (4+ cards touched within 2 min) is left out. Days and hours are local time.</Note>
      {model.blocks.length === 0
        ? <span className="py-6 text-sm text-ink-muted/60">No work on cards in this period.</span>
        : view === "overview" ? <Overview {...props} /> : <DeepDive {...props} />}
    </div>
  );
}
