// Insights → Time → Deep dive: five telemetry sub-tabs over the same time model.
import { useMemo } from "react";
import { usePreference } from "../controls";
import { useTrackSubView } from "../../app/view-usage";
import { Fragmentation } from "./deep-frag";
import { Lifecycles } from "./deep-life";
import { MainVsInterruptions } from "./deep-main";
import { Portfolio } from "./deep-portfolio";
import { Rhythm } from "./deep-rhythm";
import { derive } from "./deep-ui";
import { TabBar, type ViewProps } from "./kit";

type Tab = "portfolio" | "main" | "fragmentation" | "rhythm" | "lifecycles";
const TABS: { value: Tab; label: string }[] = [
  { value: "portfolio", label: "Time portfolio" },
  { value: "main", label: "Main story vs interruptions" },
  { value: "fragmentation", label: "Daily fragmentation" },
  { value: "rhythm", label: "Rhythm & cadence" },
  { value: "lifecycles", label: "Lifecycles & leverage" },
];

export function DeepDive(props: ViewProps) {
  const [tab, setTab] = usePreference<Tab>("trame:insightsTimeDeepTab", "portfolio", (saved) => TABS.find((t) => t.value === saved)?.value ?? "portfolio");
  useTrackSubView(`time:deep:${tab}`);
  const d = useMemo(() => derive(props.model), [props.model]);
  const p = { ...props, d };
  return <div className="flex flex-col gap-4">
    <TabBar tabs={TABS} value={tab} onChange={setTab} />
    {tab === "portfolio" ? <Portfolio {...p} />
      : tab === "main" ? <MainVsInterruptions {...p} />
      : tab === "fragmentation" ? <Fragmentation {...p} />
      : tab === "rhythm" ? <Rhythm {...p} />
      : <Lifecycles {...p} />}
  </div>;
}
