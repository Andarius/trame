import React from "react";
import { createRoot } from "react-dom/client";
import { App } from "./app/App";
import { TermPopout } from "./term/TermPopout";
import { TermGroupPopout } from "./term/TermGroupPopout";
import { GROUP_POPOUT } from "./term/term-api";
import { registerRuntimePlugins } from "./plugins";
import { loadRuntimePlugins } from "./plugins/runtime";
import { applyScale, getScale } from "./ui/scale";
import { applyTheme, getTheme } from "./ui/theme";
import { BUILD_TIME } from "./build-info";
import { labelPerf, PERF_KEY, perfEnabled, startPerfRecorder } from "./perf/recorder";
import { writeStore } from "./ui/storage";

applyScale(getScale());
applyTheme(getTheme());

// A rebuild invalidates the hashed chunks a running client references; reload once to pick it up.
globalThis.addEventListener("vite:preloadError", (e) => {
  const key = "chunk-reload-at";
  const last = Number(sessionStorage.getItem(key) ?? 0);
  if (Date.now() - last < 30_000) return; // avoid a reload loop if the chunk is truly gone
  sessionStorage.setItem(key, String(Date.now()));
  e.preventDefault();
  globalThis.location.reload();
});

const root = createRoot(document.getElementById("root")!);
// a shell popped out of the dock: its window shows only that shell
const popout = new URLSearchParams(location.search).get("popout");
if (popout) {
  root.render(
    <React.StrictMode>
      {popout.startsWith(GROUP_POPOUT) ? <TermGroupPopout project={popout.slice(GROUP_POPOUT.length)} /> : <TermPopout id={popout} />}
    </React.StrictMode>,
  );
} else {
  // opt-in timing of navigations and input (Settings › Diagnostics, or ?perf=1 in a browser)
  if (new URLSearchParams(location.search).get("perf") === "1") writeStore(PERF_KEY, "1");
  labelPerf({ ui: "react", build: BUILD_TIME.toISOString() });
  if (perfEnabled()) startPerfRecorder({ atLoad: true });
  // the registry must be complete before the first render: plugin hooks need a stable order
  loadRuntimePlugins().then(registerRuntimePlugins, console.error).finally(() =>
    root.render(
      <React.StrictMode>
        <App />
      </React.StrictMode>,
    )
  );
}
