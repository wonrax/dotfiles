import { type RefObject, useEffect, useRef, useState } from "react";

/**
 * Items that were in view and how far each was from the top of the pane, the
 * best to go by first. Several, because the first may be gone: a stretch of
 * calls is named by its first, which reading further back changes.
 */
type Place = { anchor: string; offset: number }[];

/**
 * Where each view was left, for as long as the page is open. By item rather
 * than by pixels: a log grows at its end, loads backwards at its start, and
 * its markdown settles a frame late, any of which moves every pixel below.
 */
const places = new Map<string, Place>();

const placeOf = (pane: HTMLElement): Place => {
  const box = pane.getBoundingClientRect();
  const found = new Map<string, number>();
  let around: Place[number] | undefined;
  for (let down = 4; down < box.height; down += down < 120 ? 24 : 100) {
    const at = document.elementFromPoint(box.left + box.width / 2, box.top + down)?.closest<HTMLElement>("[data-anchor]");
    if (!at || !pane.contains(at)) continue;
    const anchor = at.dataset.anchor!, offset = at.getBoundingClientRect().top - box.top;
    // a whole visit says little about where in it the reader is
    if (anchor.startsWith("visit-")) around ??= { anchor, offset };
    else found.set(anchor, offset);
    if (found.size === 4) break;
  }
  return [...[...found].map(([anchor, offset]) => ({ anchor, offset })), ...(around ? [around] : [])];
};

/** moves the pane so that the place is where it was; false when nothing of it is there */
const returnTo = (pane: HTMLElement, place: Place): boolean => {
  for (const { anchor, offset } of place) {
    const at = pane.querySelector(`[data-anchor="${CSS.escape(anchor)}"]`);
    if (!at) continue;
    const moved = at.getBoundingClientRect().top - pane.getBoundingClientRect().top - offset;
    if (Math.abs(moved) >= 1) pane.scrollTop += moved;
    return true;
  }
  return false;
};

/** tells the pane around `el` that it is about to be moved on purpose, so it stops following */
export const letGo = (el: Element | null | undefined) =>
  el?.closest("[data-scroll-root]")?.dispatchEvent(new Event("letgo"));

/**
 * A pane that opens at its newest end and stays there as it grows, until the
 * reader scrolls up. Then it holds what is being read still, whatever loads
 * above or grows below, and a view left like that opens where it was left.
 *
 * Only the reader's own input lets go of the end. Scroll events alone cannot
 * tell: swapping one view's content for another's moves the pane too, and the
 * event arrives once the new content is already longer than the old.
 */
export function useFollow(
  pane: RefObject<HTMLElement | null>,
  content: RefObject<HTMLElement | null>,
  /** which view this is; null for one that opens at its top */
  view: string | null,
) {
  const [away, setAway] = useState(false);
  const pinned = useRef(true);

  useEffect(() => {
    const el = pane.current, inner = content.current;
    if (!el || !inner) return;
    setAway(false);
    if (!view) {
      el.scrollTop = 0;
      return;
    }
    let place = places.get(view);
    let touched = false, top = el.scrollTop;
    pinned.current = !place;

    const settle = () => {
      if (pinned.current) el.scrollTop = el.scrollHeight;
      else if (place) returnTo(el, place);
      top = el.scrollTop;
    };
    settle();
    const ro = new ResizeObserver(settle);
    ro.observe(inner);
    ro.observe(el);
    // Not there after a while means further back than this view has read, and
    // the newest end is the next best.
    const arrived = place && setTimeout(() => {
      if (touched || !place || returnTo(el, place)) return;
      places.delete(view);
      pinned.current = true;
      settle();
    }, 3000);

    const input = () => (touched = true);
    const release = () => {
      touched = true;
      pinned.current = false;
      place = undefined;
    };
    const onScroll = () => {
      const gap = el.scrollHeight - el.scrollTop - el.clientHeight;
      if (touched && el.scrollTop < top - 1 && gap > 4) pinned.current = false;
      else if (touched && gap < 40) pinned.current = true;
      top = el.scrollTop;
      setAway(!pinned.current && gap > 80);
      if (pinned.current) places.delete(view);
      else if (touched) places.set(view, place = placeOf(el));
    };
    const inputs = ["wheel", "touchstart", "pointerdown", "keydown"] as const;
    for (const type of inputs) el.addEventListener(type, input, { passive: true });
    el.addEventListener("letgo", release);
    el.addEventListener("scroll", onScroll, { passive: true });
    return () => {
      ro.disconnect();
      clearTimeout(arrived);
      for (const type of inputs) el.removeEventListener(type, input);
      el.removeEventListener("letgo", release);
      el.removeEventListener("scroll", onScroll);
    };
  }, [pane, content, view]);

  const toLatest = () => {
    const el = pane.current;
    if (!el) return;
    pinned.current = true;
    if (view) places.delete(view);
    el.scrollTop = el.scrollHeight;
    setAway(false);
  };
  return { away, toLatest };
}
