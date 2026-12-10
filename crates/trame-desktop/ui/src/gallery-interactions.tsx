import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import {
  ArrowUpRight,
  Check,
  ChevronDown,
  Circle,
  GripVertical,
  Layers,
  MousePointer2,
  SlidersHorizontal,
} from "lucide-react";
import { createPortal } from "react-dom";
import { overlayRoot, type HostRef } from "./reconciler";
import { Title, button, panel, ring } from "./gallery-shared";

export function LayersDemo() {
  const anchor = useRef<HostRef>(null);
  const trigger = useRef<HostRef>(null);
  const tipTrigger = useRef<HostRef>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [menu, setMenu] = useState<{ x: number; y: number } | null>(null);
  const [modal, setModal] = useState(false);
  const [tip, setTip] = useState<{ x: number; y: number } | null>(null);
  const [choice, setChoice] = useState("Name");
  const [ready, setReady] = useState(false);
  useLayoutEffect(() => {
    const r = anchor.current!.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) throw new Error("Missing initial layout-effect anchor bounds");
    setReady(true);
  }, []);
  useEffect(() => {
    const escape = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (modal) {
        setModal(false);
        trigger.current?.focus();
      }
      if (menu) {
        setMenu(null);
        anchor.current?.focus();
      }
      setTip(null);
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [menu, modal]);
  useEffect(() => () => clearTimeout(timer.current), []);
  const overlay = (child: ReactNode) => createPortal(child, overlayRoot);
  return (
    <div className="flex flex-col gap-5">
      <Title title="Floating layers">
        Open an anchored menu, hover for a tooltip, or right-click the panel.
      </Title>
      <div
        id="context-zone"
        className={`group flex flex-col items-start gap-5 rounded-xl border border-line ${panel} p-6`}
        onContextMenu={(e) => {
          e.preventDefault();
          setMenu({ x: e.clientX, y: e.clientY });
        }}
      >
        <div className="flex flex-row items-center gap-2">
          <SlidersHorizontal size={18} className="text-ink-soft" />
          <span className="font-semibold group-hover:text-blue-700">View options</span>
        </div>
        <div className="flex flex-row items-center gap-3">
          <button
            ref={anchor}
            id="menu-trigger"
            disabled={!ready}
            className={button}
            onClick={() => {
              const r = anchor.current!.getBoundingClientRect();
              setMenu({ x: r.left, y: r.bottom + 5 });
            }}
          >
            Sort by {choice}
            <ChevronDown size={16} />
          </button>
          <button id="modal-trigger" ref={trigger} className={button} onClick={() => setModal(true)}>
            Open dialog
            <ArrowUpRight size={16} />
          </button>
          <button
            id="tooltip-trigger"
            ref={tipTrigger}
            className={button}
            onMouseEnter={() => {
              timer.current = setTimeout(() => {
                const r = tipTrigger.current!.getBoundingClientRect();
                setTip({ x: r.left, y: r.bottom + 5 });
              }, 350);
            }}
            onMouseLeave={() => {
              clearTimeout(timer.current);
              setTip(null);
            }}
          >
            <MousePointer2 size={16} />
            Hover
          </button>
        </div>
      </div>
      {tip &&
        overlay(
          <div
            id="tooltip"
            className="absolute rounded bg-ink px-3 py-2 text-xs text-white pointer-events-none"
            style={{ left: tip.x, top: tip.y }}
          >
            Secondary click opens the sort menu
          </div>,
        )}
      {menu &&
        overlay(
          <>
            <div id="menu-outside" className="absolute inset-0" onMouseDown={() => setMenu(null)} />
            <div
              id="sort-menu"
              className={`absolute flex w-44 flex-col gap-1 rounded-lg border border-chipline ${panel} p-2 shadow-md`}
              style={{ left: menu.x, top: menu.y }}
            >
              {["Name", "Recently updated", "Created"].map((item) => (
                <button
                  id={`sort-${item}`}
                  key={item}
                  className={`flex flex-row items-center justify-between rounded px-2 py-2 hover:bg-well ${ring}`}
                  onClick={() => {
                    setChoice(item);
                    setMenu(null);
                    anchor.current?.focus();
                  }}
                >
                  {item}
                  {choice === item && <Check size={15} />}
                </button>
              ))}
            </div>
          </>,
        )}
      {modal &&
        overlay(
          <>
            <div id="backdrop" className="absolute inset-0 bg-ink/50" onMouseDown={() => setModal(false)} />
            <div className="absolute inset-0 flex items-center justify-center pointer-events-none">
              <div
                id="dialog"
                className={`pointer-events-auto flex w-96 flex-col gap-4 rounded-xl border border-line ${panel} p-6 shadow-md`}
              >
                <Layers size={24} color="#995638" />
                <span className="text-xl font-semibold">Reset view options?</span>
                <span className="text-sm text-ink-soft">
                  This restores the default sort order for this gallery.
                </span>
                <div className="flex flex-row justify-end gap-2">
                  <button
                    autoFocus
                    className={button}
                    onClick={() => {
                      setModal(false);
                      trigger.current?.focus();
                    }}
                  >
                    Cancel
                  </button>
                  <button
                    id="confirm"
                    className={`${button} bg-copper`}
                    onClick={() => {
                      setChoice("Name");
                      setModal(false);
                      trigger.current?.focus();
                    }}
                  >
                    Reset
                  </button>
                </div>
              </div>
            </div>
          </>,
        )}
    </div>
  );
}

export function Board() {
  const [side, setSide] = useState(0);
  const [drag, setDrag] = useState(false);
  const [over, setOver] = useState(-1);
  return (
    <div className="flex flex-col gap-5">
      <Title title="Drag between columns">
        Move the card to another column. Press Escape to cancel a drag.
      </Title>
      <div className="flex flex-row gap-4">
        {["Backlog", "In progress"].map((label, i) => (
          <div
            id={`column-${i}`}
            key={label}
            className={`flex h-56 flex-1 flex-col gap-4 rounded-xl border p-4 ${over === i ? "border-blue-500 bg-blue-50" : "border-line bg-well dark:bg-slate-800"}`}
            onDragEnter={() => setOver(i)}
            onDragLeave={() => setOver(-1)}
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => {
              if (e.dataTransfer.getData("text/plain") === "review") setSide(i);
              setOver(-1);
            }}
          >
            <div className="flex flex-row items-center gap-2">
              <Circle size={12} color={i ? "#407eb8" : "#a27958"} />
              <span className="text-sm font-semibold">{label}</span>
            </div>
            {side === i && (
              <div
                id="card"
                draggable
                dragPreview="Review native layout"
                className={`flex flex-row items-center gap-3 rounded-lg border border-chipline ${panel} p-4 ${drag ? "opacity-50" : ""}`}
                onDragStart={(e) => {
                  e.dataTransfer.setData("text/plain", "review");
                  setDrag(true);
                }}
                onDragEnd={() => {
                  setDrag(false);
                  setOver(-1);
                }}
              >
                <GripVertical size={16} />
                <span className="text-sm font-medium">Review native layout</span>
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
