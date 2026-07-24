import { useSyncExternalStore } from "react";

/**
 * One clock for the whole page. Anything that prints a time relative to now
 * ("3m", "running · 1m 12s", "runs again in 4m") calls this, so it re-renders
 * with the clock instead of only when something else happens to re-render it.
 */
let now = Date.now();
const listeners = new Set<() => void>();
let timer: number | undefined;

const subscribe = (fn: () => void) => {
  listeners.add(fn);
  timer ??= window.setInterval(() => {
    now = Date.now();
    for (const l of listeners) l();
  }, 1000);
  return () => {
    listeners.delete(fn);
    if (!listeners.size && timer !== undefined) {
      clearInterval(timer);
      timer = undefined;
    }
  };
};

export const useNow = () => useSyncExternalStore(subscribe, () => now);
