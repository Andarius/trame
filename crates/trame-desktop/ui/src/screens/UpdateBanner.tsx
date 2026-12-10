// Adapted from Trame app/web/src/app/UpdateBanner.tsx (licenses/trame-MIT.txt).
import { openInBrowser, updateLabel, type UpdateInfo } from "../api";
import { dismissUpdate, runUpdate, useUpdate } from "../app/update";

const elapsed = (s: number) => s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, "0")}s`;

function RebuildProgress({ building }: { building: NonNullable<UpdateInfo["building"]> }) {
  const last = building.lastSecs ?? null;
  const left = last ? last - building.elapsedSecs : null;
  return (
    <div className="flex min-w-0 flex-col gap-0.5 text-[11px]">
      <span className="text-ink-soft">
        {`${building.phase}… ${elapsed(building.elapsedSecs)}${left === null ? "" : left > 0 ? ` · about ${elapsed(left)} left` : " · longer than last time"}`}
      </span>
      {last && (
        <span className="h-1 overflow-hidden rounded-full bg-well" title={`the last rebuild took ${elapsed(last)}`}>
          <span className="block h-full rounded-full bg-copper" style={{ width: `${Math.min(97, (building.elapsedSecs / last) * 100)}%` }} />
        </span>
      )}
      {building.line && <span className="truncate font-mono text-[10.5px] text-ink-muted" title={building.line}>{building.line}</span>}
    </div>
  );
}

export function UpdateBanner() {
  const { info: update, state, error, dismissed } = useUpdate();
  if (!update || !(update.available || update.applied) || dismissed) return null;
  // only missing plugins, no release to take: the banner is about getting them back
  const missing = update.missing?.length && !update.plugins?.length && !(update.latest && update.latest !== update.current)
    ? update.missing.map((r) => r.split("/").pop()).join(", ")
    : "";
  const later = (
    <button type="button" className="rounded-md px-2 py-1 text-[11.5px] text-ink-muted hover:text-ink-soft" onClick={dismissUpdate}>
      Later
    </button>
  );
  const busy = state === "busy" || !!update.building;
  return (
    <div className="absolute bottom-4 right-4 z-[60] flex w-[320px] flex-col gap-2.5 rounded-xl border border-overlay-border bg-panel-modal p-3.5 shadow-2xl">
      {state === "done" ? (
        <>
          <span className="text-[12.5px] font-medium text-ink">
            ✓ {missing ? "Rebuilt with your plugins" : `Updated to ${updateLabel(update)}`}
          </span>
          <span className="text-[11.5px] leading-relaxed text-ink-muted">
            {update.rebuild ? "Rebuilt with your plugins" : "Downloaded in the background"} — restart Trame to run it.
          </span>
          <div className="flex items-center justify-end gap-2">
            {later}
            <button type="button" className="rounded-md bg-copper px-2.5 py-1 text-[11.5px] font-medium text-copper-ink hover:brightness-110" onClick={runUpdate}>
              Restart now
            </button>
          </div>
        </>
      ) : (
        <>
          <div className="flex flex-row gap-1 text-[12.5px] font-medium text-ink">
            <span className="text-copper">↑</span>
            <span>{missing ? `Plugins missing: ${missing}` : `${updateLabel(update)} available`}</span>
          </div>
          <span className="text-[11.5px] text-ink-muted">
            You're on v{update.current}.{" "}
            <button type="button" className="text-ink-muted underline decoration-chipline underline-offset-2 hover:text-ink-soft"
              onClick={() => void openInBrowser(update.releaseUrl)}>
              Release notes
            </button>
            {missing
              ? " This install lacks the plugins you added; rebuilding brings them back (a few minutes)."
              : update.rebuild && " Updating rebuilds Trame with your plugins (a few minutes)."}
          </span>
          {update.building && <RebuildProgress building={update.building} />}
          {error && <span className="text-[11.5px] text-blocked">{error}</span>}
          <div className="flex items-center justify-end gap-2">
            {later}
            <button type="button" disabled={busy} onClick={runUpdate}
              className="rounded-md bg-copper px-2.5 py-1 text-[11.5px] font-medium text-copper-ink hover:brightness-110 disabled:opacity-60">
              {busy ? (update.rebuild ? "Rebuilding…" : "Updating…") : missing ? "Rebuild now" : update.canSelfUpdate ? "Update now" : "Open release"}
            </button>
          </div>
        </>
      )}
    </div>
  );
}
