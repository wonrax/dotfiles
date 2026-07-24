import { useEffect, useSyncExternalStore } from "react";

const useMedia = (query: string) =>
  useSyncExternalStore(
    (changed) => {
      const m = matchMedia(query);
      m.addEventListener("change", changed);
      return () => m.removeEventListener("change", changed);
    },
    () => matchMedia(query).matches,
  );

/** too small for panes side by side: a phone held either way, or a narrow window */
export const usePhone = () => useMedia("(max-width: 767px), (max-height: 480px)");
/** a finger rather than a mouse */
export const useTouch = () => useMedia("(pointer: coarse)");

/**
 * Keeps the app as tall as what the on-screen keyboard leaves. iOS slides the
 * keyboard over the page without resizing it and then scrolls the whole page up
 * to show the field, which carries the header off the screen.
 */
export function useKeyboardInset() {
  useEffect(() => {
    const view = visualViewport;
    if (!view) return;
    const root = document.documentElement;
    const fit = () => {
      // pinch-zoomed in, the visual viewport is small for another reason
      if (view.scale > 1.01) return;
      const covered = Math.max(0, innerHeight - view.height);
      root.style.setProperty("--app-h", `${view.height}px`);
      root.style.setProperty("--kb", `${covered}px`);
      root.toggleAttribute("data-keyboard", covered > 120);
      if (covered) scrollTo(0, 0);
    };
    fit();
    view.addEventListener("resize", fit);
    view.addEventListener("scroll", fit);
    return () => {
      view.removeEventListener("resize", fit);
      view.removeEventListener("scroll", fit);
    };
  }, []);
}
