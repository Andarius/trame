import { Aperture, Bell, Bookmark, Compass, Feather, Folder } from "lucide-react";
import ridges from "./gallery-ridges.png";
import { Title, panel, rowNames } from "./gallery-shared";

const symbols = [
  [Compass, "Compass"],
  [Feather, "Feather"],
  [Bookmark, "Bookmark"],
  [Bell, "Bell"],
  [Folder, "Folder"],
  [Aperture, "Aperture"],
] as const;
export function Media() {
  return (
    <div className="flex flex-col gap-5">
      <Title title="Images and icons">
        A raster landscape and scalable vector paths share the native layout.
      </Title>
      <div className="flex flex-row gap-5">
        <div className="flex flex-1 flex-col gap-3">
          <img
            id="cover"
            src={ridges}
            alt="Layered mountain ridges at sunset"
            className="h-44 w-full rounded-xl object-cover"
          />
          <span className="text-sm font-semibold">Cover</span>
        </div>
        <div className="flex w-56 flex-col gap-3">
          <img
            id="contain"
            src={ridges}
            alt="The full landscape"
            className="h-44 w-full rounded-xl bg-well object-contain"
          />
          <span className="text-sm font-semibold">Contain</span>
        </div>
      </div>
      <div id="icons" className={`grid grid-cols-6 gap-3 rounded-xl border border-line ${panel} p-3`}>
        {symbols.map(([Icon, label], i) => (
          <div key={label} className="flex flex-col items-center justify-center gap-1">
            <Icon size={26} color={i % 2 ? "#995638" : "#386478"} strokeWidth={1.5 + i / 6} />
            <span className="text-xs text-ink-muted">{label}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

export function Styles() {
  return (
    <div className="flex flex-col gap-4">
      <Title title="Layout and typography">
        Scroll the samples to check pinned labels, wrapping and clipping.
      </Title>
      <div className="grid grid-cols-2 gap-4">
        <div id="sticky-scroll" className={`h-40 overflow-y-auto rounded-lg border border-line ${panel}`}>
          <div id="sticky-heading" className="sticky top-0 bg-ink px-3 py-2 text-sm font-semibold text-white">
            Sticky heading
          </div>
          <div className="flex flex-col divide-y divide-line">
            {rowNames.map((name, i) => (
              <div key={name} id={i === 0 ? "sticky-first" : undefined} className="px-3 py-2 text-sm">
                {name}
              </div>
            ))}
          </div>
        </div>
        <div className={`flex flex-col space-y-2 rounded-lg border border-line ${panel} p-4`}>
          <span className="font-semibold">Text flow</span>
          <span id="clamp" className="line-clamp-2 text-sm text-ink-muted dark:text-slate-300">
            This sample takes two lines. The remaining words are clipped at the edge of the second line, even
            as the container changes width. Resize the window to see where the final word lands.
          </span>
          <span className="whitespace-pre-wrap font-mono text-xs">{"First line\n    Indented line"}</span>
        </div>
      </div>
      <div className={`flex flex-col gap-2 rounded-lg border border-line ${panel} p-4`}>
        <span className="font-semibold">Horizontal scroll</span>
        <div id="horizontal-scroll" className="w-full overflow-x-auto">
          <div className="flex flex-row space-x-2" style={{ width: 1600 }}>
            {[...rowNames, ...rowNames].map((name, i) => (
              <div
                key={i}
                id={i === 0 ? "horizontal-first" : undefined}
                className="flex-none rounded bg-well px-3 py-2 text-xs text-ink-soft"
              >
                {name}
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
