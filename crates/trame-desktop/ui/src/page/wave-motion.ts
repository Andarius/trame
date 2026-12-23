// Copyright (c) 2026 Julien Brayere
// SPDX-License-Identifier: MIT

import { useEffect, useRef, useState } from "react";

// CSS cubic-bezier(x1, y1, x2, y2): the native renderer has no transitions or keyframes, so the wave panel tweens in JS.
export function cubicBezier(x1: number, y1: number, x2: number, y2: number): (t: number) => number {
  const cx = 3 * x1, bx = 3 * (x2 - x1) - cx, ax = 1 - cx - bx;
  const cy = 3 * y1, by = 3 * (y2 - y1) - cy, ay = 1 - cy - by;
  const x = (s: number) => ((ax * s + bx) * s + cx) * s;
  const y = (s: number) => ((ay * s + by) * s + cy) * s;
  return (t) => {
    if (t <= 0) return 0;
    if (t >= 1) return 1;
    let lo = 0, hi = 1, s = t;
    for (let i = 0; i < 24 && Math.abs(x(s) - t) > 1e-5; i++) {
      if (x(s) < t) lo = s;
      else hi = s;
      s = (lo + hi) / 2;
    }
    return y(s);
  };
}

export const EASE = cubicBezier(0.2, 0.8, 0.2, 1);
export const WIDTH_MS = 320;
export const ENTER_MS = 300;

// Calls `frame` with the eased progress of each animation frame until `ms` have passed, after `delay`; returns the cancel.
function run(ms: number, frame: (progress: number) => void, delay = 0): () => void {
  const start = Date.now() + delay;
  let id = 0;
  const step = () => {
    const t = Math.min(1, Math.max(0, Date.now() - start) / ms);
    frame(EASE(t));
    if (t < 1) id = requestAnimationFrame(step);
  };
  id = requestAnimationFrame(step);
  return () => cancelAnimationFrame(id);
}

// `target` eased from where it currently shows; `animate` false (a drag) follows it exactly. The host exposes no reduced-motion setting.
export function useEased(target: number, animate: boolean, ms = WIDTH_MS): number {
  const [shown, setShown] = useState(target);
  const current = useRef(target);
  useEffect(() => {
    const from = current.current;
    const set = (value: number) => {
      current.current = value;
      setShown(value);
    };
    if (!animate || from === target) {
      set(target);
      return;
    }
    return run(ms, (p) => set(from + (target - from) * p));
  }, [target, animate, ms]);
  return shown;
}

// 0 to 1 once on mount, after `delay`: a keyed child replays it when its key changes.
export function useEnter(ms = ENTER_MS, delay = 0): number {
  const [progress, setProgress] = useState(0);
  useEffect(() => run(ms, setProgress, delay), [ms, delay]);
  return progress;
}
