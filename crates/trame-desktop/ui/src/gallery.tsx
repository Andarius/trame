import { useState } from "react";
import { AppWindow, Aperture, Box, Columns3, Layers, List, Moon, SlidersHorizontal, Sun, Type, Wrench } from "lucide-react";
import { Gallery as Basics } from "./gallery-basics";
import { Controls } from "./gallery-controls";
import { Collection } from "./gallery-collection";
import { Kit } from "./gallery-kit";
import { LayersDemo, Board } from "./gallery-interactions";
import { Media, Styles } from "./gallery-media";
import { ring } from "./gallery-shared";
import { WebviewGallery } from "./gallery-webview";

const tabs = [
  ["Controls", Type],
  ["Kit", Wrench],
  ["Collection", List],
  ["Media", Aperture],
  ["Layers", Layers],
  ["Board", Columns3],
  ["Styles", SlidersHorizontal],
  ["Basics", Box],
  ["Webview", AppWindow],
] as const;
type Tab = (typeof tabs)[number][0];

export function Gallery({ initialTab = "Controls", initialDark = false }: { initialTab?: Tab; initialDark?: boolean }) {
  const [tab, setTab] = useState(initialTab);
  const [dark, setDark] = useState(initialDark);
  return (
    <div
      className={`${dark ? "dark" : ""} flex h-full w-full flex-col bg-canvas text-ink dark:bg-slate-900 dark:text-white`}
    >
      <div className="flex h-14 flex-row items-center justify-between border-b border-line bg-white px-7 dark:bg-slate-800">
        <div className="flex flex-row items-center gap-3">
          <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-copper text-base font-bold text-copper-ink">
            T
          </div>
          <span className="text-base font-semibold">Trame</span>
          <span className="text-sm text-ink-muted dark:text-slate-300">Component gallery</span>
        </div>
        <button
          id="theme"
          className={`flex h-8 w-8 items-center justify-center rounded-lg hover:bg-well dark:hover:bg-slate-700 ${ring}`}
          onClick={() => setDark(!dark)}
        >
          {dark ? <Sun size={16} /> : <Moon size={16} />}
        </button>
      </div>
      <div className="flex h-12 flex-row items-center gap-1 border-b border-line px-6">
        {tabs.map(([label, Icon]) => (
          <button
            id={`tab-${label}`}
            key={label}
            className={`flex h-8 flex-row items-center gap-2 rounded-lg px-3 text-sm ${ring} ${tab === label ? "bg-ink text-white" : "text-ink-soft hover:bg-tab-active dark:text-slate-300"}`}
            onClick={() => setTab(label)}
          >
            <Icon size={15} />
            {label}
          </button>
        ))}
      </div>
      <div className="flex min-h-0 flex-1 flex-col p-7">
        {tab === "Controls" ? (
          <Controls />
        ) : tab === "Kit" ? (
          <Kit />
        ) : tab === "Collection" ? (
          <Collection />
        ) : tab === "Media" ? (
          <Media />
        ) : tab === "Layers" ? (
          <LayersDemo />
        ) : tab === "Board" ? (
          <Board />
        ) : tab === "Styles" ? (
          <Styles />
        ) : tab === "Webview" ? (
          <WebviewGallery />
        ) : (
          <div className="h-full overflow-y-auto">
            <Basics />
          </div>
        )}
      </div>
    </div>
  );
}
