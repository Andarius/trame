import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Webview } from "./components/webview";
import { Title, border, button, panel, ring } from "./gallery-shared";
import { overlayRoot, type HostRef } from "./reconciler";

const mermaid = `flowchart LR
  Draft[Draft] --> Review[Review] --> Ready[Ready]`;

const excalidraw = JSON.stringify({
  type: "excalidraw",
  version: 2,
  elements: [
    { id: "draft", type: "rectangle", x: 0, y: 0, width: 76, height: 56, strokeColor: "#9a593b", backgroundColor: "#f5dac8", fillStyle: "solid" },
    { id: "arrow", type: "arrow", x: 87, y: 28, width: 48, height: 0, points: [[0, 0], [48, 0]], endArrowhead: "arrow", strokeColor: "#69746e" },
    { id: "review", type: "ellipse", x: 146, y: 0, width: 76, height: 56, strokeColor: "#496f60", backgroundColor: "#cbe4d6", fillStyle: "solid" },
  ],
  appState: { viewBackgroundColor: "#fffdf9" },
  files: {},
}, null, 2);

const html = `<!doctype html>
<meta charset="utf-8">
<title>Checklist</title>
<style>
  html, body { margin: 0; }
  body { color: #26392f; background: #ebf4ec; font: 14px system-ui, sans-serif; }
  main { padding: 12px 14px; }
  h1 { font-size: 18px; margin: 0 0 6px; }
  ul { margin: 0 0 10px; padding-left: 18px; }
  li { line-height: 27px; }
  button { cursor: pointer; border: 1px solid #709580; border-radius: 5px; color: #26392f; background: #fff; padding: 5px 9px; }
</style>
<main>
  <h1>Checklist</h1>
  <ul id="steps"><li>Draft the plan</li></ul>
  <button type="button" id="add-step">Add a step</button>
</main>
<script>
  const list = document.querySelector('#steps');
  document.querySelector('#add-step').addEventListener('click', () => {
    const item = document.createElement('li');
    item.textContent = 'Review step ' + list.children.length;
    list.append(item);
    window.trame?.postMessage({ steps: list.children.length });
  });
</script>`;

const htmlSource = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;

const formats = [
  ["mermaid", "Mermaid"],
  ["html", "HTML"],
  ["excalidraw", "Excalidraw"],
] as const;
type Format = (typeof formats)[number][0];

const reviewChecklist = [
  ["Draft", "Summarize the proposed change and its expected outcome."],
  ["Review", "Check the examples and resolve open questions."],
  ["Verify", "Record the result and any remaining limitations."],
  ["Ready", "Share the reviewed draft with its owner."],
] as const;

export function WebviewGallery() {
  const [format, setFormat] = useState<Format>("mermaid");
  const [count, setCount] = useState(1);
  const [fallback, setFallback] = useState(false);
  const [overlay, setOverlay] = useState<{ left: number; top: number }>();
  const [steps, setSteps] = useState(0);
  const formatLabel = formats.find(([value]) => value === format)?.[1];
  const scroller = useRef<HostRef>(null);
  const preview = useRef<HostRef>(null);
  const overlayButton = useRef<HostRef>(null);
  const closeOverlay = () => {
    setOverlay(undefined);
    overlayButton.current?.focus();
  };

  useEffect(() => {
    if (!overlay) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeOverlay();
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [overlay]);

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      <Title title="Review workflow">Choose a preview format or inspect its source.</Title>
      <div className="flex shrink-0 flex-row items-center gap-2">
        {formats.map(([value, label]) => (
          <button
            key={value}
            id={`webview-${value}`}
            aria-pressed={format === value}
            className={`${button} ${format === value ? "border-copper" : ""}`}
            onClick={() => {
              setFormat(value);
              setSteps(0);
              scroller.current?.scrollTo({ top: 0 });
            }}
          >
            {label}
          </button>
        ))}
        <button id="webview-count" className={button} onClick={() => setCount(count === 1 ? 5 : 1)}>
          {count === 1 ? "Show 5 previews" : "Show 1 preview"}
        </button>
        <button id="webview-fallback" className={button} aria-pressed={fallback} onClick={() => setFallback(!fallback)}>
          {fallback ? "Restore preview" : "Show fallback"}
        </button>
        <button id="webview-overlay" ref={overlayButton} className={button} onClick={() => {
          const bounds = preview.current?.getBoundingClientRect();
          const viewport = scroller.current?.getBoundingClientRect();
          if (bounds && viewport) {
            setOverlay({ left: bounds.left + 12, top: Math.max(bounds.top, viewport.top) + 12 });
          }
        }}>
          Review options
        </button>
        <button id="webview-scroll" className={button} onClick={() => {
          const view = scroller.current;
          view?.scrollTo({ top: view.scrollTop > 0 ? 0 : 28 });
        }}>
          Scroll preview
        </button>
      </div>
      {format === "html" && (
        <span id="webview-message" className="shrink-0 text-xs text-ink-muted">
          {steps ? `Message received · ${steps} steps` : "Add a step inside the preview to send a message."}
        </span>
      )}
      <div id="webview-scrollport" ref={scroller} className={`flex min-h-0 max-h-80 flex-1 flex-col gap-3 overflow-y-auto ${border} ${panel} p-3`}>
        <div className="grid shrink-0 grid-cols-3 items-start gap-3">
          {Array.from({ length: count }, (_, index) => {
            const id = `webview-preview-${index + 1}`;
            const className = `${border} min-w-0 w-full overflow-hidden bg-well`;
            const ref = index === 0 ? preview : undefined;
            return format === "html" ? (
              <webview key={id} id={id} ref={ref} className={className} src={htmlSource} forceFallback={fallback} onMessage={({ message }) => {
                if (message && typeof message === "object" && "steps" in message && typeof message.steps === "number") {
                  setSteps(message.steps);
                }
              }} />
            ) : (
              <Webview
                key={id}
                id={id}
                ref={ref}
                className={className}
                height={128}
                html={format === "mermaid" ? mermaid : excalidraw}
                kind={format}
                forceFallback={fallback}
              />
            );
          })}
          {count === 1 && (
            <>
              <div className={`flex h-32 flex-col gap-2 ${border} bg-well p-4`}>
                <span className="text-sm font-semibold">Review status</span>
                <span className="text-sm text-ink-soft">Draft ready for feedback</span>
                <span className="text-xs text-ink-muted">Owner · Product team</span>
              </div>
              <div className={`flex h-32 flex-col gap-2 ${border} bg-well p-4`}>
                <span className="text-sm font-semibold">Acceptance criteria</span>
                <span className="text-sm text-ink-soft">The draft, review, and handoff each have an owner.</span>
              </div>
            </>
          )}
        </div>
        <div className={`flex shrink-0 flex-col divide-y divide-line ${border}`}>
          {reviewChecklist.map(([step, description]) => (
            <div key={step} className="flex h-14 shrink-0 flex-col justify-center gap-1 px-4">
              <span className="text-sm font-semibold">{step}</span>
              <span className="text-xs text-ink-muted">{description}</span>
            </div>
          ))}
        </div>
      </div>
      {overlay && createPortal(
        <>
          <div className="absolute inset-0 bg-ink/50" onMouseDown={closeOverlay} />
          <div id="webview-dialog" style={overlay} role="menu" className={`absolute flex w-56 flex-col gap-1 rounded-lg border border-line ${panel} p-2 shadow-md`}>
            <button
              id="webview-source-action"
              role="menuitem"
              className={`rounded px-2 py-1.5 text-sm hover:bg-well ${ring}`}
              autoFocus
              onClick={() => {
                setFallback(!fallback);
                closeOverlay();
              }}
            >
              {fallback ? `Restore ${formatLabel} preview` : `Show ${formatLabel} source`}
            </button>
            <button id="webview-dismiss-overlay" role="menuitem" className={`rounded px-2 py-1.5 text-sm hover:bg-well ${ring}`} onClick={closeOverlay}>
              Close menu
            </button>
          </div>
        </>,
        overlayRoot,
      )}
    </div>
  );
}
