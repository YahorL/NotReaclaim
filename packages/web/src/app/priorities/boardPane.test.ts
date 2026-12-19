import { describe, it, expect, vi } from 'vitest';
import { boardPaneClass, holdScrollAcrossSnap } from './boardPane';

describe('boardPaneClass', () => {
  it('snaps the pane to the columns while idle', () => {
    const cls = boardPaneClass(false);
    expect(cls).toContain('snap-x');
    expect(cls).toContain('snap-mandatory');
    expect(cls).toContain('md:snap-none'); // no snapping under a mouse
    expect(cls).not.toContain(' snap-none');
  });

  it('turns snapping off for the duration of a drag', () => {
    // Mandatory snapping re-snaps every dnd-kit edge-auto-scroll tick: measured 2 scroll events
    // in 4s with snap on vs ~80 with it off, i.e. the pane teleports a column at a time.
    const cls = boardPaneClass(true);
    expect(cls).toContain('snap-none');
    expect(cls).not.toContain('snap-mandatory');
    expect(cls).not.toContain('snap-x');
  });

  it('keeps the scroll gutter and the phone-only overscroll containment in both states', () => {
    for (const cls of [boardPaneClass(false), boardPaneClass(true)]) {
      expect(cls).toContain('scroll-pl-4');
      expect(cls).toContain(' px-4 '); // the snap gutter matches the phone padding
      expect(cls).toContain('overscroll-contain');
      expect(cls).toContain('md:overscroll-auto');
    }
  });
});

describe('holdScrollAcrossSnap', () => {
  it('reads the offset before the flip and writes it back after', () => {
    const pane = { scrollLeft: 1240 };
    const order: string[] = [];
    const deferred: Array<() => void> = [];
    holdScrollAcrossSnap(
      pane,
      () => { order.push('flip'); pane.scrollLeft = 0; }, // the browser's re-snap, simulated
      (fn) => { order.push('scheduled'); deferred.push(fn); },
    );
    expect(order).toEqual(['flip', 'scheduled']);
    expect(pane.scrollLeft).toBe(0);
    deferred.forEach((fn) => fn());
    expect(pane.scrollLeft).toBe(1240);
  });

  it('still flips when there is no pane to hold, and schedules nothing', () => {
    const flip = vi.fn();
    const schedule = vi.fn();
    holdScrollAcrossSnap(null, flip, schedule);
    expect(flip).toHaveBeenCalledTimes(1);
    expect(schedule).not.toHaveBeenCalled();
  });
});
