import { useState, type ReactNode } from "react";

function Card({ title, description, children }: {
  title: string;
  description: string;
  children: ReactNode;
}) {
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-6 rounded-xl border border-line bg-panel p-5">
      <div className="flex flex-col gap-2" style={{ minHeight: 76 }}>
        <span className="text-lg font-semibold text-ink">{title}</span>
        <span className="text-sm text-ink-soft">{description}</span>
      </div>
      {children}
    </div>
  );
}

function Counter() {
  const [count, setCount] = useState(0);
  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-row items-center justify-between rounded-lg bg-well px-3 py-2">
        <span className="text-sm text-ink-muted">Clicks</span>
        <span className="text-base font-bold text-ink">{count}</span>
      </div>
      <button
        className="flex items-center justify-center rounded-lg bg-copper py-2 cursor-pointer hover:bg-copper/80"
        onClick={() => setCount((current) => current + 1)}
      >
        <span className="text-sm font-semibold text-copper-ink">Increment</span>
      </button>
    </div>
  );
}

export function Gallery() {
  return (
    <div className="flex h-full w-full flex-col bg-canvas">
      <div className="flex flex-row items-center justify-between border-b border-line bg-sidebar px-8 py-4">
        <div className="flex flex-row items-center gap-3">
          <div className="flex h-7 w-7 items-center justify-center rounded-lg bg-copper">
            <span className="text-sm font-bold text-copper-ink">T</span>
          </div>
          <span className="text-base font-semibold text-ink">Trame</span>
        </div>
        <span className="font-mono text-xs tracking-wide text-ink-muted">GPUI + Hermes</span>
      </div>

      <div className="flex flex-col gap-7 px-8 py-8">
        <div className="flex flex-col gap-2">
          <span className="text-3xl font-bold text-ink">Native UI gallery</span>
          <span className="text-base text-ink-soft">React 19 components rendered in a GPUI window.</span>
        </div>

        <div className="flex flex-row gap-4">
          <Card title="State and events" description="A native click updates React state and the text node below.">
            <Counter />
          </Card>

          <Card title="Flex layout" description="Nested rows and columns arrange content inside a card.">
            <div className="relative flex flex-col gap-2 rounded-lg bg-well p-3">
              <div className="absolute right-3 top-3 z-10 rounded-full bg-chip-active-bg px-2 py-1">
                <span className="text-xs font-semibold text-live">Flex</span>
              </div>
              <span className="text-sm font-medium text-ink">Stack</span>
              <div className="flex flex-row items-center gap-2">
                <div className="h-1.5 w-1.5 rounded-full bg-copper" />
                <span className="text-xs text-ink-soft">Child row</span>
              </div>
              <div className="flex flex-row items-center gap-2">
                <div className="h-1.5 w-1.5 rounded-full bg-active" />
                <span className="text-xs text-ink-soft">Child row</span>
              </div>
            </div>
          </Card>

          <Card title="Pointer styles" description="GPUI applies the hover class when the pointer enters.">
            <div className="flex items-center justify-center rounded-lg border border-chipline bg-well py-3 hover:bg-tab-active">
              <span className="text-sm font-medium text-ink">Hover this panel</span>
            </div>
          </Card>
        </div>
      </div>
    </div>
  );
}
