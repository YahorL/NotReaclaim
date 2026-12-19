/**
 * Class string for the Priorities board's horizontally scrolling pane.
 *
 * Snapping and dnd-kit's edge auto-scroll cannot both own the scroll offset. With
 * `snap-mandatory` on, every auto-scroll tick the drag applies is immediately re-snapped by the
 * compositor to the nearest column start, so the pane teleports a whole column at a time instead
 * of creeping: measured on a 390px phone, a drag held at the pane's right edge produced **2**
 * scroll events in 4s with snap on, versus ~80 (per-frame deltas) with snap off. Between the
 * jumps the pointer is nowhere near the column it just skipped, so the neighbouring column is
 * effectively undroppable.
 *
 * So snapping is dropped for the duration of a drag and restored on drop/cancel — the pane
 * re-settles onto the nearest column, which reads as a gentle correction rather than a jump.
 * `scroll-pl-4` keeps the pane's own left padding (`px-4` below md) as the snap gutter, so the first column
 * lands with its inset intact instead of flush against the viewport edge.
 *
 * Desktop (`md+`) is unchanged: it never snapped (`md:snap-none`) and keeps native overscroll
 * chaining (`md:overscroll-auto`); the containment is a phone rubber-band fix.
 */
export function boardPaneClass(dragging: boolean): string {
  // md+: `px-1` lines the columns up with the header and toolbar (the shell frame pads the page).
  const base = 'min-h-0 flex-1 overflow-auto overscroll-contain scroll-pl-4 px-4 pb-10 md:px-1 md:pb-1 md:overscroll-auto';
  return dragging ? `${base} snap-none` : `${base} snap-x snap-mandatory md:snap-none`;
}

/**
 * Re-engage snapping without losing the place the drag ended at.
 *
 * Turning `snap-mandatory` back on does not snap to the nearest column — the browser resnaps to
 * the snap target it had *selected* before snapping was dropped, i.e. the offset the pane held
 * when the drag STARTED. Drag a card two columns along and the pane yanks itself back, leaving
 * the card the user just dropped off-screen behind them.
 *
 * Writing the held offset back after the flip forces a fresh resolution from where the pane
 * actually is, so it settles onto the column under the drop instead. `schedule` exists because
 * the write has to land after the class change is in the DOM (a `requestAnimationFrame` in the
 * app, a collected callback in tests); the read is taken before `flip`, while the pane is still
 * un-snapped. The settle itself is a live check (a real phone): jsdom does not scroll.
 */
export function holdScrollAcrossSnap(
  pane: { scrollLeft: number } | null,
  flip: () => void,
  schedule: (write: () => void) => void,
): void {
  if (!pane) { flip(); return; }
  const held = pane.scrollLeft;
  flip();
  schedule(() => { pane.scrollLeft = held; });
}
