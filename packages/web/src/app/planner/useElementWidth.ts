import { useState, useLayoutEffect, useRef, type RefObject } from 'react';

/** Track an element's content-box width via ResizeObserver. Returns [ref, width]; width is -1
 *  (the "not measured yet" sentinel) until the first measurement, and stays -1 in jsdom.
 *  The element may leave and come back (the Planner's error state): the new one is observed, and
 *  the old one is let go before it can report a width of 0. */
export function useElementWidth<T extends HTMLElement>(): [RefObject<T>, number] {
  const ref = useRef<T>(null);
  const [width, setWidth] = useState(-1);
  const [el, setEl] = useState<T | null>(null);
  useLayoutEffect(() => { setEl(ref.current); });
  useLayoutEffect(() => {
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver((entries) => {
      const w = entries[0]?.contentRect.width;
      if (typeof w === 'number') setWidth(w);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [el]);
  return [ref, width];
}
