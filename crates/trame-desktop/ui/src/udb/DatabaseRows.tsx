import { type ReactNode, useState } from "react";

const OVERSCAN = 3;
const ROWS_PER_UPDATE = 4;

export function DatabaseRows({ id, count, rowHeight, height, width, pinned = -1, empty, renderRow }: {
  id?: string; count: number; rowHeight: number; height: number; width?: number; pinned?: number;
  empty?: ReactNode; renderRow: (index: number) => ReactNode;
}) {
  const [anchor, setAnchor] = useState(0);
  const batchHeight = ROWS_PER_UPDATE * rowHeight;
  const top = Math.min(anchor, Math.max(0, count * rowHeight - height));
  const start = Math.max(0, Math.floor(top / rowHeight) - OVERSCAN);
  const end = Math.min(count, Math.ceil((top + height) / rowHeight) + OVERSCAN);
  const indices = Array.from({ length: end - start }, (_, index) => start + index);
  if (pinned >= 0 && pinned < start) indices.unshift(pinned);
  if (pinned >= end && pinned < count) indices.push(pinned);

  const children: ReactNode[] = [];
  let next = 0;
  for (const index of indices) {
    if (index > next) children.push(<div key={`gap-${next}`} className="shrink-0" style={{ height: (index - next) * rowHeight }} />);
    children.push(renderRow(index));
    next = index + 1;
  }
  if (next < count) children.push(<div key="gap-end" className="shrink-0" style={{ height: (count - next) * rowHeight }} />);

  return <div id={id} className={`flex shrink-0 flex-col overflow-y-auto ${width === undefined ? "" : "min-w-full"}`} style={{ height, width }}
    onScroll={({ scrollTop }) => {
      const nextAnchor = Math.round(scrollTop / batchHeight) * batchHeight;
      if (nextAnchor !== anchor) setAnchor(nextAnchor);
    }}>
    {count ? children : empty}
  </div>;
}
