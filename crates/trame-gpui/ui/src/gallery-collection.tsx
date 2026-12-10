import { memo, useCallback, useMemo, useRef, useState } from "react";
import type { HostRef } from "./reconciler";
import { Title, Button, border, panel, rowNames } from "./gallery-shared";

const Records = memo(function Records({
  view,
  last,
  onScroll,
}: {
  view: React.RefObject<HostRef | null>;
  last: React.RefObject<HostRef | null>;
  onScroll: (event: { scrollTop: number }) => void;
}) {
  const rows = useMemo(
    () =>
      Array.from({ length: 2000 }, (_, i) => (
        <div
          key={i}
          ref={i === 1999 ? last : undefined}
          id={i === 1999 ? "last-row" : undefined}
          className="flex h-8 flex-row items-center gap-4 border-b border-line px-4"
        >
          <span className="w-12 font-mono text-xs text-ink-muted">{String(i + 1).padStart(4, "0")}</span>
          <span className="text-sm">{rowNames[i % rowNames.length]}</span>
        </div>
      )),
    [],
  );
  return (
    <div className={`flex flex-col ${border} ${panel} overflow-hidden`}>
      <div className="flex h-8 flex-row items-center gap-4 bg-well px-4 text-xs font-semibold text-ink-soft">
        <span className="w-12">Row</span>
        <span>Record</span>
      </div>
      <div id="records" ref={view} virtualRowHeight={32} onScroll={onScroll} className="h-60 overflow-y-auto">
        {rows}
      </div>
    </div>
  );
});
export function Collection() {
  const [offset, setOffset] = useState(0);
  const view = useRef<HostRef>(null);
  const last = useRef<HostRef>(null);
  const onScroll = useCallback((e: { scrollTop: number }) => setOffset(Math.round(e.scrollTop)), []);
  return (
    <div className="flex flex-col gap-4">
      <Title title="Scroll collection">Browse 2,000 fixed-height records with a wheel or touchpad.</Title>
      <div className="flex flex-row items-center gap-2">
        <Button id="first" onClick={() => view.current?.scrollTo({ top: 0 })}>
          First row
        </Button>
        <Button id="jump" onClick={() => view.current?.scrollTo({ top: 32000 })}>
          Row 1,001
        </Button>
        <Button id="last" onClick={() => last.current?.scrollIntoView()}>
          Last row
        </Button>
        <span className="ml-2 font-mono text-xs text-ink-muted">{offset} px</span>
      </div>
      <Records view={view} last={last} onScroll={onScroll} />
    </div>
  );
}
