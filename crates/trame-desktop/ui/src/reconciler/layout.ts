import { useLayoutEffect as register, type DependencyList, type EffectCallback } from "react";

const pending = new Set<() => void>();
const observers = new Set<() => void>();

export function observeLayout(observer: () => void) {
  observers.add(observer);
  return () => { observers.delete(observer); };
}

export function useLayoutEffect(effect: EffectCallback, deps?: DependencyList) {
  register(() => {
    let cleanup: ReturnType<EffectCallback>;
    const run = () => {
      cleanup = effect();
    };
    pending.add(run);
    return () => {
      pending.delete(run);
      if (typeof cleanup === "function") cleanup();
    };
  }, deps);
}

export function flushLayoutEffects(isCurrent: () => boolean) {
  for (const effect of [...pending]) {
    if (!isCurrent()) break;
    if (pending.delete(effect)) effect();
  }
  for (const observer of observers) {
    if (!isCurrent()) break;
    observer();
  }
}
