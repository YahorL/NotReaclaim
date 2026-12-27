import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';
import type { ScheduledBlock, CalendarEvent } from '../../api/types';
import { startOfWeek, dayColumns, dayAnchor, minutesToPx, GRID_COLUMN_PX } from './weekModel';
import { blockLeftCss, blockWidthCss } from './blockLayout';
import { within } from '@testing-library/react';
import { WeekGrid, HOLD_TIMEOUT_MS, REORDER_DELAY_MS, ENTER_STAGGER_MS, type WeekGridProps } from './WeekGrid';
import { KEY_COMMIT_DEBOUNCE_MS } from './InteractiveBlock';
import { LONG_PRESS_MS } from './longPress';
import { renderWithProviders, fakeApiClient } from '../../test/fakes';

const MON = startOfWeek(Date.parse('2026-01-05T12:00:00.000Z'), 'UTC'); // 2026-01-05
const days = dayColumns(MON, 7, 'UTC');
const WED_NOON = Date.parse('2026-01-07T12:00:00.000Z');

/** The value a browser (and jsdom) serialises a `calc()` string back as — percentages are rounded. */
function cssCalc(value: string): string {
  const el = document.createElement('div');
  el.style.left = value;
  return el.style.left;
}

const block = (over: Partial<ScheduledBlock> = {}): ScheduledBlock => ({
  id: 'b1', userId: 'u1', title: 'Write spec',
  startsAt: '2026-01-05T13:00:00.000Z', endsAt: '2026-01-05T14:00:00.000Z',
  taskId: 't1', habitId: null, pinned: false, engineKey: 'task:t1:0', ...over,
});
const event = (over: Partial<CalendarEvent> = {}): CalendarEvent => ({
  id: 'e1', userId: 'u1', title: 'Standup',
  startsAt: '2026-01-07T10:00:00.000Z', endsAt: '2026-01-07T10:30:00.000Z',
  googleCalendarId: 'primary', googleEventId: 'g1', source: 'google', ...over,
});

function renderGrid(props: Partial<WeekGridProps> = {}) {
  return render(
    <WeekGrid
      days={days}
      nowMs={WED_NOON}
      weekLabel="Jan 5 – 11"
      blocks={[block()]}
      events={[event()]}
      onPrev={vi.fn()}
      onToday={vi.fn()}
      onNext={vi.fn()}
      onCommit={vi.fn()}
      {...props}
    />,
  );
}

function renderGridWithProviders(props: Partial<WeekGridProps> = {}, api = fakeApiClient()) {
  return renderWithProviders(
    <WeekGrid
      days={days} nowMs={WED_NOON} weekLabel="Jan 5 – 11"
      blocks={[block()]} events={[event()]}
      onPrev={vi.fn()} onToday={vi.fn()} onNext={vi.fn()} onCommit={vi.fn()}
      {...props}
    />,
    { api },
  );
}

describe('WeekGrid click-to-create', () => {
  it('clicking empty column space opens the popover at the snapped slot', () => {
    renderGridWithProviders();
    fireEvent.click(screen.getByTestId('day-col-2'), { clientY: 0 });
    expect(screen.getByTestId('create-popover')).toBeInTheDocument();
    // jsdom: rect height 0 → fraction 0 → slot starts at the 00:00 window top
    // The slot label renders in locale 12-hour format (e.g. "12:00 AM") or 24-hour format ("00:00")
    expect(screen.getByTestId('slot-label').textContent).toMatch(/12:00 AM|00:00/);
  });

  it('the popover renders in the block layer, above the blocks', () => {
    renderGridWithProviders();
    fireEvent.click(screen.getByTestId('day-col-2'), { clientY: 0 });
    const slot = within(screen.getByTestId('block-layer')).getByTestId('col-slot-2');
    expect(slot.contains(screen.getByTestId('create-popover'))).toBe(true);
    expect(slot.className).toContain('z-30');
    // The slot passes clicks through; the popover itself takes them.
    expect(slot.className).toContain('pointer-events-none');
    expect(screen.getByTestId('create-popover').className).toContain('pointer-events-auto');
  });

  it('clicking an existing block does not open the popover', () => {
    renderGridWithProviders();
    fireEvent.click(screen.getAllByTestId('event-block')[0]!);
    expect(screen.queryByTestId('create-popover')).not.toBeInTheDocument();
  });

  it('Escape closes the popover', () => {
    renderGridWithProviders();
    fireEvent.click(screen.getByTestId('day-col-2'), { clientY: 0 });
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('create-popover')).not.toBeInTheDocument();
  });
});

describe('WeekGrid', () => {
  it('places a meeting and a task block in their day columns', () => {
    renderGrid();
    const blocks = screen.getAllByTestId('event-block');
    expect(blocks.some((b) => b.getAttribute('data-kind') === 'meeting' && b.textContent?.includes('Standup'))).toBe(true);
    expect(blocks.some((b) => b.getAttribute('data-kind') === 'task' && b.textContent?.includes('Write spec'))).toBe(true);
  });

  it('highlights today', () => {
    renderGrid();
    const todayHeader = screen.getByTestId('day-header-2'); // index 2 = Wednesday
    expect(todayHeader).toHaveAttribute('data-today', 'true');
  });

  it('renders a now-line on today', () => {
    renderGrid();
    const line = screen.getByTestId('now-line');
    expect(line).toHaveAttribute('data-day-index', '2');
    expect(line.style.top).toBe('50%'); // Wed 12:00
    expect(line.style.left).toBe(`${(2 / 7) * 100}%`);
  });

  describe('the first scroll', () => {
    const at = (iso: string, zone: string, dayStartMinute = 0) => {
      const nowMs = Date.parse(iso);
      return { nowMs, zone, dayStartMinute, days: [dayAnchor(nowMs, zone, dayStartMinute)] };
    };
    const NY = 'America/New_York';

    // 64px of context above the now line, wherever the grid draws it.
    it.each([
      ['another zone', at('2026-01-07T12:00:00.000Z', NY), 7 * 60],
      ['a 03:00 day start', at('2026-01-07T12:00:00.000Z', NY, 180), 4 * 60],
      ['before a 03:00 day start (yesterday\'s column)', at('2026-01-07T06:30:00.000Z', NY, 180), 22.5 * 60],
      ['the day the clocks go forward (a 23-hour day)', at('2026-03-08T16:00:00.000Z', NY), 11 * 60],
      ['the day they go back (a 25-hour day)', at('2026-11-01T17:00:00.000Z', NY), 13 * 60],
    ])('puts now near the top: %s', (_label, props, nowPx) => {
      renderGrid(props);
      expect(screen.getByTestId('hours-scroll').scrollTop).toBeCloseTo(nowPx - 64, 5);
      expect((parseFloat(screen.getByTestId('now-line').style.top) / 100) * GRID_COLUMN_PX).toBeCloseTo(nowPx, 0);
    });

    it('happens again only when the zone or the day start changes under a grid nobody has scrolled', () => {
      const grid = (props: Partial<WeekGridProps>) => (
        <WeekGrid
          days={days} nowMs={WED_NOON} weekLabel="Jan 5 – 11" blocks={[]} events={[]}
          onPrev={vi.fn()} onToday={vi.fn()} onNext={vi.fn()} onCommit={vi.fn()} {...props}
        />
      );
      const { rerender } = render(grid({ zone: 'UTC' }));
      const scroller = screen.getByTestId('hours-scroll');
      expect(scroller.scrollTop).toBe(12 * 60 - 64);
      rerender(grid({ zone: 'UTC', nowMs: WED_NOON + 3_600_000 })); // time passing does not move it
      expect(scroller.scrollTop).toBe(12 * 60 - 64);
      rerender(grid({ zone: NY }));
      expect(scroller.scrollTop).toBe(7 * 60 - 64);
      rerender(grid({ zone: NY, dayStartMinute: 180 })); // the day start alone
      expect(scroller.scrollTop).toBe(4 * 60 - 64);
      scroller.scrollTop = 900;
      rerender(grid({ zone: NY }));
      expect(scroller.scrollTop).toBe(900);
    });

    // jsdom has no layout and takes any scrollTop. This gives the hours the browser's rule: the
    // scroll never passes the bottom, and a box that grows takes its scroll back by itself, telling
    // the page with a scroll event (at the next frame, so possibly after the settings).
    describe('in a box that caps the scroll', () => {
      const CONTENT = 1440;
      let view = 0;
      let top = 0;
      const cap = (v: number) => Math.max(0, Math.min(v, CONTENT - view));
      beforeEach(() => {
        top = 0;
        vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockImplementation(() => CONTENT);
        vi.spyOn(Element.prototype, 'clientHeight', 'get').mockImplementation(() => view);
        vi.spyOn(Element.prototype, 'scrollTop', 'get').mockImplementation(() => top);
        vi.spyOn(Element.prototype, 'scrollTop', 'set').mockImplementation((v: number) => { top = cap(v); });
      });
      afterEach(() => { vi.restoreAllMocks(); });

      const FIFTEEN = Date.parse('2026-01-07T15:00:00.000Z');
      const grid = (props: Partial<WeekGridProps> = {}) => (
        <WeekGrid
          days={days} nowMs={FIFTEEN} weekLabel="Jan 5 – 11" blocks={[]} events={[]} zone="UTC"
          onPrev={vi.fn()} onToday={vi.fn()} onNext={vi.fn()} onCommit={vi.fn()} {...props}
        />
      );
      const scrolled = () => fireEvent.scroll(screen.getByTestId('hours-scroll'));
      /** The space around the hours changes: the browser moves the scroll only if it must. */
      const resize = (to: number, tell = true) => { view = to; const was = top; top = cap(top); if (tell && top !== was) scrolled(); };
      const userTo = (to: number) => { top = cap(to); scrolled(); };
      const open = () => { view = 607; const r = render(grid()); scrolled(); expect(top).toBe(833); return r; };
      const WANTED = 12 * 60 - 64; // 15:00 under a 03:00 day start

      it.each([
        ['told before the settings', true],
        ['not told yet', false],
      ])('the box growing is not the user scrolling (%s)', (_label, tell) => {
        const { rerender } = open();
        resize(643, tell); // "Loading your days…" leaves: 833 becomes 797
        expect(top).toBe(797);
        rerender(grid({ dayStartMinute: 180 }));
        expect(top).toBe(WANTED);
      });

      it('nor is it when the box shrinks again after that', () => {
        const { rerender } = open();
        resize(643);
        resize(607); // paging: the loading line is back, and the scroll stays at 797
        rerender(grid({ dayStartMinute: 180 }));
        expect(top).toBe(WANTED);
      });

      it.each([
        ['all the way', 607, 833],
        ['part of the way', 610, 830],
      ])('nor is it when the browser then puts the scroll back down, %s', (_label, view2, back) => {
        const { rerender } = open();
        resize(643);
        view = view2;
        userTo(back); // seen in Chromium: it returns to where it was, as far as the bottom allows
        rerender(grid({ dayStartMinute: 180 }));
        expect(top).toBe(WANTED);
      });

      it('but the user stopping anywhere else in that room is', () => {
        const { rerender } = open();
        resize(643);
        resize(607);
        userTo(815);
        rerender(grid({ dayStartMinute: 180 }));
        expect(top).toBe(815);
      });

      // What counts is where the browser put the scroll (833), not the 836 it was asked for: here the
      // settings come before the page hears of the first scroll, with room below that by then.
      it('nor is the first scroll having been capped', () => {
        view = 607;
        const { rerender } = render(grid());
        resize(571);
        expect(top).toBe(833);
        rerender(grid({ dayStartMinute: 180 }));
        expect(top).toBe(WANTED);
      });

      it('but the user going down into the room that made is', () => {
        view = 607;
        const { rerender } = render(grid({ nowMs: Date.parse('2026-01-07T23:00:00.000Z') })); // asks for 1316
        expect(top).toBe(833);
        scrolled();
        resize(571);
        userTo(9999);
        rerender(grid({ nowMs: Date.parse('2026-01-07T23:00:00.000Z'), dayStartMinute: 180 }));
        expect(top).toBe(869);
      });

      it('nor is a scroll the browser rounds to its own pixels', () => {
        const { rerender } = open();
        top = 832.4;
        scrolled();
        rerender(grid({ dayStartMinute: 180 }));
        expect(top).toBe(WANTED);
      });

      it.each([
        ['up, after the box grew', () => { resize(643); userTo(700); }, 700],
        ['up a little, a pixel at a time', () => { for (let t = 832; t >= 825; t--) userTo(t); }, 825],
        ['up and back down to the very bottom', () => { userTo(400); userTo(9999); }, 833],
        ['up, before the box grew under them', () => { userTo(810); resize(643); }, 797],
      ])('the user scrolling keeps their place: %s', (_label, act_, kept) => {
        const { rerender } = open();
        act_();
        rerender(grid({ dayStartMinute: 180 }));
        expect(top).toBe(kept);
      });

      it('the user going to the very bottom from a scroll that was not capped keeps it', () => {
        view = 607;
        const { rerender } = render(grid({ nowMs: WED_NOON }));
        scrolled();
        expect(top).toBe(656);
        userTo(9999);
        rerender(grid({ nowMs: WED_NOON, dayStartMinute: 180 }));
        expect(top).toBe(833);
      });
    });
  });

  it('renders every block in ONE layer over the day columns', () => {
    renderGrid();
    const layer = screen.getByTestId('block-layer');
    const tiles = screen.getAllByTestId('event-block');
    expect(tiles).toHaveLength(2);
    expect(tiles.every((t) => layer.contains(t))).toBe(true);
    for (let i = 0; i < 7; i++) expect(within(screen.getByTestId(`day-col-${i}`)).queryByTestId('event-block')).toBeNull();
    // Hit-testing contract: the layer lets clicks through to the columns; each block opts back in.
    expect(layer.className).toContain('pointer-events-none');
    expect(tiles.every((t) => t.className.includes('pointer-events-auto'))).toBe(true);
  });

  it('positions a block horizontally in its day column via blockLayout', () => {
    renderGrid({ events: [] });
    const tile = screen.getByTestId('event-block'); // Mon 13:00 → column 0 of 7
    expect(tile).toHaveAttribute('data-day-index', '0');
    expect(tile.style.top).toBe(`${(13 / 24) * 100}%`);
    expect(tile.style.left).toBe(cssCalc(blockLeftCss(0, 0, 1)));
    expect(tile.style.width).toBe(cssCalc(blockWidthCss(100 / 7, 0, 1)));
  });

  it('a Wednesday meeting sits in the third column of the layer', () => {
    renderGrid({ blocks: [] });
    const tile = screen.getByTestId('event-block');
    expect(tile).toHaveAttribute('data-day-index', '2');
    expect(tile.style.left).toBe(cssCalc(blockLeftCss((2 / 7) * 100, 0, 1)));
  });

  it('a Google meeting is locked: lock icon, no resize handle', () => {
    renderGrid({ blocks: [] });
    const tile = screen.getByTestId('event-block');
    expect(tile).toHaveAttribute('data-locked', 'true');
    expect(tile).toHaveAttribute('data-source', 'google');
    expect(tile.querySelector('[data-icon="lock"]')).not.toBeNull();
    expect(tile.querySelector('[data-testid="resize-handle"]')).toBeNull();
  });

  it('renders the layer in time order (day, then start) whatever the ids, so Tab follows the calendar', () => {
    const z = block({ id: 'z', title: 'Z', startsAt: '2026-01-05T08:00:00.000Z', endsAt: '2026-01-05T09:00:00.000Z' });
    const a = block({ id: 'a', title: 'A', startsAt: '2026-01-09T09:00:00.000Z', endsAt: '2026-01-09T10:00:00.000Z' });
    const m = block({ id: 'm', title: 'M', startsAt: '2026-01-05T12:00:00.000Z', endsAt: '2026-01-05T13:00:00.000Z' });
    renderGrid({ blocks: [a, m, z], events: [event()] }); // Standup: Wed 10:00
    const names = screen.getAllByTestId('block-body').map((t) => t.getAttribute('aria-label')!.split(',')[0]);
    expect(names).toEqual(['Z', 'M', 'Standup', 'A']);
  });

  it('does not re-insert a node right after it moves: the DOM order catches up once things are calm', () => {
    vi.useFakeTimers();
    try {
      // A cross-day / past-a-neighbour move must not reorder the layer's children at once (React
      // would re-insert the node: focus lost, spring transition killed).
      const a = block({ id: 'a', title: 'A', startsAt: '2026-01-05T09:00:00.000Z', endsAt: '2026-01-05T10:00:00.000Z' });
      const b = block({ id: 'b', title: 'B', startsAt: '2026-01-05T11:00:00.000Z', endsAt: '2026-01-05T12:00:00.000Z' });
      const { rerender } = renderGrid({ blocks: [a, b], events: [] });
      const names = () => screen.getAllByTestId('block-body').map((t) => t.getAttribute('aria-label')!.split(',')[0]);
      const nodeA = screen.getAllByTestId('event-block')[0]!;
      expect(names()).toEqual(['A', 'B']);
      const moved = [{ ...a, startsAt: '2026-01-06T09:00:00.000Z', endsAt: '2026-01-06T10:00:00.000Z' }, b];
      rerender(<WeekGrid days={days} nowMs={WED_NOON} weekLabel="Jan 5 – 11" events={[]} blocks={moved} onPrev={vi.fn()} onToday={vi.fn()} onNext={vi.fn()} onCommit={vi.fn()} />);
      expect(names()).toEqual(['A', 'B']);
      act(() => { vi.advanceTimersByTime(REORDER_DELAY_MS + 10); });
      expect(names()).toEqual(['B', 'A']);
      expect(screen.getAllByTestId('event-block')[1]).toBe(nodeA); // moved, not re-created
    } finally {
      vi.useRealTimers();
    }
  });

  it('holds the DOM order while a block inside the layer has focus', () => {
    vi.useFakeTimers();
    try {
      const a = block({ id: 'a', title: 'A', startsAt: '2026-01-05T09:00:00.000Z', endsAt: '2026-01-05T10:00:00.000Z' });
      const b = block({ id: 'b', title: 'B', startsAt: '2026-01-05T11:00:00.000Z', endsAt: '2026-01-05T12:00:00.000Z' });
      const { rerender } = renderGrid({ blocks: [a, b], events: [] });
      const names = () => screen.getAllByTestId('block-body').map((t) => t.getAttribute('aria-label')!.split(',')[0]);
      screen.getAllByTestId('block-body')[0]!.focus();
      rerender(<WeekGrid days={days} nowMs={WED_NOON} weekLabel="Jan 5 – 11" events={[]} blocks={[{ ...a, startsAt: '2026-01-05T13:00:00.000Z', endsAt: '2026-01-05T14:00:00.000Z' }, b]} onPrev={vi.fn()} onToday={vi.fn()} onNext={vi.fn()} onCommit={vi.fn()} />);
      act(() => { vi.advanceTimersByTime(5 * REORDER_DELAY_MS); });
      expect(names()).toEqual(['A', 'B']);
      expect(document.activeElement?.getAttribute('aria-label')).toMatch(/^A,/);
      act(() => { (document.activeElement as HTMLElement).blur(); });
      act(() => { vi.advanceTimersByTime(REORDER_DELAY_MS); });
      expect(names()).toEqual(['B', 'A']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('tints today\'s column', () => {
    renderGrid();
    expect(screen.getByTestId('day-col-2')).toHaveAttribute('data-today', 'true');
    expect(screen.getByTestId('day-col-1')).not.toHaveAttribute('data-today');
  });

  it('fires nav callbacks', () => {
    const onPrev = vi.fn(); const onNext = vi.fn(); const onToday = vi.fn();
    renderGrid({ onPrev, onNext, onToday });
    fireEvent.click(screen.getByRole('button', { name: /^previous$/i }));
    fireEvent.click(screen.getByRole('button', { name: /^next$/i }));
    fireEvent.click(screen.getByRole('button', { name: /today/i }));
    expect(onPrev).toHaveBeenCalledTimes(1);
    expect(onNext).toHaveBeenCalledTimes(1);
    expect(onToday).toHaveBeenCalledTimes(1);
  });

  it('threads accent to a task block when accents map is provided', () => {
    // block() has taskId:'t1', provide accent for t1
    renderGrid({ accents: { t1: '#5b62e3' } });
    // The task block should receive the accent → borderColor inline style
    const taskBlock = screen.getAllByTestId('event-block').find(
      (b) => b.getAttribute('data-kind') === 'task',
    )!;
    expect(taskBlock.style.borderColor).toBe('rgb(91, 98, 227)');
  });

  it('no accents → task block has no inline borderColor', () => {
    renderGrid();
    const taskBlock = screen.getAllByTestId('event-block').find(
      (b) => b.getAttribute('data-kind') === 'task',
    )!;
    expect(taskBlock.style.borderColor).toBe('');
  });

  it('a Started tile offers no Unpin, even when pinned (decision 2026-11-30); a pinned never-Started one still does', () => {
    renderGrid({ events: [], blocks: [block({ pinned: true, startedAt: '2026-01-05T13:00:00.000Z' }), block({ id: 'b2', pinned: true, startsAt: '2026-01-06T13:00:00.000Z', endsAt: '2026-01-06T14:00:00.000Z' })] });
    expect(screen.getAllByRole('button', { name: 'Unpin', hidden: true })).toHaveLength(1);
  });

  it('a running tile offers no × (Stop only, decision 2026-11-30); the others keep it', () => {
    renderGrid({ events: [], onDeleteBlock: vi.fn(), runningKeys: new Set(['b:b1']), blocks: [block(), block({ id: 'b2', startsAt: '2026-01-06T13:00:00.000Z', endsAt: '2026-01-06T14:00:00.000Z' })] });
    expect(screen.getAllByRole('button', { name: /delete block/i, hidden: true })).toHaveLength(1);
  });

  it('a FUTURE task tile\'s × is labelled "Not here"; a past one keeps "Delete block" (2026-12-01)', () => {
    renderGrid({ events: [], onDeleteBlock: vi.fn(), blocks: [block(), block({ id: 'b2', startsAt: '2026-01-08T13:00:00.000Z', endsAt: '2026-01-08T14:00:00.000Z' })] });
    expect(screen.getAllByRole('button', { name: /not here/i, hidden: true })).toHaveLength(1);
    expect(screen.getAllByRole('button', { name: /delete block/i, hidden: true })).toHaveLength(1);
  });

  it('delete on a task block calls onDeleteBlock with the block id', () => {
    const onDeleteBlock = vi.fn();
    renderGrid({ onDeleteBlock });
    const btn = screen.getByRole('button', { name: /delete block/i, hidden: true });
    fireEvent.click(btn);
    expect(onDeleteBlock).toHaveBeenCalledWith('b1');
  });

  it('delete on a calendar event calls onDeleteEvent with the event id', () => {
    const onDeleteEvent = vi.fn();
    renderGrid({ onDeleteEvent });
    const btn = screen.getByRole('button', { name: /delete event/i, hidden: true });
    fireEvent.click(btn);
    expect(onDeleteEvent).toHaveBeenCalledWith('e1');
  });

  it('registers a drop zone spanning each day column', () => {
    renderGrid();
    const zone = screen.getByTestId('day-drop-0');
    expect(screen.getByTestId('day-col-0').contains(zone)).toBe(true);
    // Rect maths only: the zone must never eat the column's click-to-create tap.
    expect(zone.className).toContain('pointer-events-none');
    expect(zone.className).toContain('absolute');
    expect(zone.className).toContain('inset-0');
  });

  it('renders the drop indicator from the taskDrop prop and highlights that column', () => {
    renderGrid({ taskDrop: { dayIndex: 1, startMin: 360 } });
    const indicator = screen.getByTestId('task-drop-indicator');
    expect(indicator.style.top).toBe('25%'); // 06:00 of a 24h column
    expect(screen.getByTestId('day-col-1')).toHaveAttribute('data-drop-target', 'true');
    expect(screen.getByTestId('day-col-0')).not.toHaveAttribute('data-drop-target');
    // Drawn above the blocks: in the block layer's column-1 slot, not under it in the column.
    expect(within(screen.getByTestId('block-layer')).getByTestId('col-slot-1').contains(indicator)).toBe(true);
  });

  it('marks the tiles named in pendingKeys as saving (task block and app event)', () => {
    renderGrid({ events: [event({ source: 'app' })], pendingKeys: new Set(['b:b1', 'e:e1']) });
    const tiles = screen.getAllByTestId('event-block');
    expect(tiles.map((t) => t.getAttribute('data-pending'))).toEqual(['true', 'true']);
  });

  it('marks the tiles named in runningKeys as running', () => {
    renderGrid({ events: [], runningKeys: new Set(['b:b1']) });
    expect(screen.getByTestId('event-block')).toHaveAttribute('data-running', 'true');
    expect(screen.getByTestId('started-bar')).toBeInTheDocument();
  });

  it('draws a placeholder at the slot of a dropped task while its POST is pending, outside the tiles\' lanes', () => {
    // Overlaps the Monday 13:00–14:00 block: the real tile must keep its full width.
    renderGrid({
      events: [],
      dropPlaceholders: [{ key: 'drop:t2', title: 'Inbox zero', startMs: Date.parse('2026-01-05T13:30:00.000Z'), endMs: Date.parse('2026-01-05T14:30:00.000Z') }],
    });
    const ph = screen.getByTestId('drop-placeholder');
    expect(screen.getByTestId('block-layer').contains(ph)).toBe(true);
    expect(ph).toHaveTextContent('Inbox zero');
    expect(ph).toHaveAttribute('aria-hidden', 'true');
    expect(ph.className).toContain('pointer-events-none');
    expect(ph.className).toContain('border-dashed');
    expect(ph).toHaveAttribute('data-day-index', '0');
    expect(ph.style.top).toBe(`${(13.5 / 24) * 100}%`);
    expect(ph.style.height).toBe(`${(1 / 24) * 100}%`);
    // Not a tile: the real block keeps lane 0 of 1.
    const tile = screen.getByTestId('event-block');
    expect(tile.style.width).toBe(cssCalc(blockWidthCss(100 / 7, 0, 1)));
    expect(screen.getAllByTestId('event-block')).toHaveLength(1);
  });

  it('puts the hour grid in a scroll container, below the day header', () => {
    renderGrid();
    const scroller = screen.getByTestId('hours-scroll');
    expect(scroller.className).toMatch(/overflow-y-auto/);
    // day headers are OUTSIDE the scroll container (they stay pinned)
    expect(scroller.querySelector('[data-testid="day-header-0"]')).toBeNull();
    expect(screen.getByTestId('day-header-0')).toBeInTheDocument();
    // hour rows / day columns ARE inside the scroller
    expect(scroller.querySelector('[data-testid="day-col-0"]')).not.toBeNull();
  });

  it('renders one column per day for a 3-day window and has no horizontal-scroll wrapper', () => {
    const days = [
      new Date('2026-01-07T00:00:00.000Z').getTime(),
      new Date('2026-01-08T00:00:00.000Z').getTime(),
      new Date('2026-01-09T00:00:00.000Z').getTime(),
    ];
    renderGrid({ days }); // 3-day window starting Wed 2026-01-07
    expect(screen.getByTestId('day-col-0')).toBeInTheDocument();
    expect(screen.getByTestId('day-col-2')).toBeInTheDocument();
    expect(screen.queryByTestId('day-col-3')).toBeNull();
    // day labels follow the actual dates (today-anchored), not fixed Mon-first
    expect(screen.getByTestId('day-header-0').textContent).toMatch(/Wed/);
  });

  it('rotates the hour gutter and keeps late-night work on the previous date column (day start 03:00)', () => {
    const cols = dayColumns(Date.parse('2026-01-05T12:00:00.000Z'), 3, 'UTC', 180); // Jan 5/6/7 at 03:00
    const lateNight = block({ id: 'ln', title: 'Late night', startsAt: '2026-01-07T01:00:00.000Z', endsAt: '2026-01-07T02:00:00.000Z' });
    renderGrid({
      days: cols, dayStartMinute: 180, blocks: [lateNight], events: [],
      nowMs: Date.parse('2026-01-07T01:30:00.000Z'),
    });
    // gutter runs 3 AM → 2 AM
    const gutter = screen.getByTestId('hour-gutter').textContent!;
    expect(gutter.startsWith('3 AM4 AM5 AM')).toBe(true);
    expect(gutter.endsWith('1 AM2 AM')).toBe(true);
    // 01:00 on the 7th belongs to the 6th's column, 22h down
    const tile = within(screen.getByTestId('block-layer')).getByTestId('event-block');
    expect(tile.textContent).toMatch(/Late night/);
    expect(tile).toHaveAttribute('data-day-index', '1');
    expect(tile.style.top).toBe(`${(22 * 60 / 1440) * 100}%`);
    // ...and that column is "today" at 01:30
    expect(screen.getByTestId('day-header-1').dataset.today).toBe('true');
    expect(screen.getByTestId('day-header-1').textContent).toMatch(/6/);
    expect(screen.getByTestId('now-line')).toHaveAttribute('data-day-index', '1');
  });

  it('labels a block in the provided timezone', () => {
    const day = new Date('2026-06-18T04:00:00.000Z').getTime(); // NY midnight
    const blocks = [block({ id: 'b1', title: 'Morning', startsAt: '2026-06-18T13:00:00.000Z', endsAt: '2026-06-18T14:00:00.000Z' })];
    renderGrid({ days: [day], blocks, nowMs: Date.parse('2026-06-18T16:00:00.000Z'), zone: 'America/New_York' });
    const tile = screen.getAllByTestId('event-block').find((b) => b.textContent?.includes('Morning'))!;
    expect(tile.textContent).toMatch(/(^|[^0-9])9:00 AM/); // 13:00Z = 9am EDT, no leading zero
  });

  it('renders two overlapping blocks side-by-side at half width', () => {
    const day = new Date('2026-01-05T00:00:00.000Z').getTime();
    const blocks = [
      block({ id: 'o1', title: 'A', startsAt: '2026-01-05T09:00:00.000Z', endsAt: '2026-01-05T11:00:00.000Z' }),
      block({ id: 'o2', title: 'B', startsAt: '2026-01-05T10:00:00.000Z', endsAt: '2026-01-05T12:00:00.000Z' }),
    ];
    renderGrid({ days: [day], blocks, events: [], nowMs: Date.parse('2026-01-05T08:00:00.000Z') });
    const tiles = screen.getAllByTestId('event-block');
    expect(tiles).toHaveLength(2);
    expect(tiles.every((t) => /width:\s*calc\(50%/.test(t.getAttribute('style') || ''))).toBe(true);
  });

  // These three live here, not in the compact describe: they exercise the `coarse` pointer prop
  // and the default (fine-pointer) grid, neither of which has anything to do with the sub-md
  // compact layout.
  it('keeps a rubber-band scroll inside the hours grid', () => {
    renderGrid();
    const scroller = screen.getByTestId('hours-scroll');
    expect(scroller.className).toContain('overscroll-contain');
    // …but only on a phone: `md+` keeps native scroll chaining, so desktop is unchanged.
    expect(scroller.className).toContain('md:overscroll-auto');
  });

  // A click or tap selects the block: the Planner shows its detail card, inline at md+ and as a
  // bottom sheet below md (owner decision 2026-12-19; a phone tap used to open the drawer).
  it('below md a tap on a task block selects it too (the Planner shows the card as a sheet)', () => {
    const onSelect = vi.fn();
    renderGrid({ compact: true, coarse: true, onSelect, days: [days[0]!] });
    const tile = screen.getAllByTestId('event-block').find((b) => b.textContent?.includes('Write spec'))!;
    fireEvent.pointerDown(tile, { clientX: 40, clientY: 80, pointerId: 1 });
    fireEvent.pointerUp(tile, { clientX: 40, clientY: 80, pointerId: 1 });
    expect(onSelect).toHaveBeenCalledWith('b:b1', { keyboard: false });
  });

  describe('below md on touch, a gesture that is not a tap selects nothing', () => {
    beforeEach(() => { vi.useFakeTimers(); });
    afterEach(() => { vi.useRealTimers(); });
    const PX_PER_60MIN = minutesToPx(60);

    it('a long-press drag moves the block and does not open the card', () => {
      const onSelect = vi.fn();
      const onCommit = vi.fn();
      renderGrid({ compact: true, coarse: true, onSelect, onCommit, days: [days[0]!] });
      const tile = screen.getAllByTestId('event-block').find((b) => b.textContent?.includes('Write spec'))!;
      fireEvent.pointerDown(tile, { clientX: 40, clientY: 80, pointerId: 1 });
      act(() => { vi.advanceTimersByTime(LONG_PRESS_MS); });
      fireEvent.pointerMove(tile, { clientX: 40, clientY: 80 + PX_PER_60MIN, pointerId: 1 });
      fireEvent.pointerUp(tile, { clientX: 40, clientY: 80 + PX_PER_60MIN, pointerId: 1 });
      expect(onCommit).toHaveBeenCalledTimes(1);
      expect(onSelect).not.toHaveBeenCalled();
    });

    it('a finger that travels before the long press (a scroll) does not open the card', () => {
      const onSelect = vi.fn();
      renderGrid({ compact: true, coarse: true, onSelect, days: [days[0]!] });
      const tile = screen.getAllByTestId('event-block').find((b) => b.textContent?.includes('Write spec'))!;
      fireEvent.pointerDown(tile, { clientX: 40, clientY: 80, pointerId: 1 });
      fireEvent.pointerMove(tile, { clientX: 40, clientY: 80 + PX_PER_60MIN, pointerId: 1 });
      fireEvent.pointerUp(tile, { clientX: 40, clientY: 80 + PX_PER_60MIN, pointerId: 1 });
      expect(onSelect).not.toHaveBeenCalled();
    });
  });

  it('at md+ a click on a task block selects it', () => {
    const onSelect = vi.fn();
    renderGrid({ onSelect });
    const tile = screen.getAllByTestId('event-block').find((b) => b.textContent?.includes('Write spec'))!;
    fireEvent.pointerDown(tile, { clientX: 40, clientY: 80, pointerId: 1 });
    fireEvent.pointerUp(tile, { clientX: 40, clientY: 80, pointerId: 1 });
    expect(onSelect).toHaveBeenCalledWith('b:b1', { keyboard: false });
  });

  it('at md+ a coarse tap (iPad) selects too', () => {
    const onSelect = vi.fn();
    renderGrid({ coarse: true, onSelect });
    const tile = screen.getAllByTestId('event-block').find((b) => b.textContent?.includes('Write spec'))!;
    fireEvent.pointerDown(tile, { clientX: 40, clientY: 80, pointerId: 1 });
    fireEvent.pointerUp(tile, { clientX: 40, clientY: 80, pointerId: 1 });
    expect(onSelect).toHaveBeenCalledWith('b:b1', { keyboard: false });
  });

  it('a real drag does not select', () => {
    const onSelect = vi.fn();
    const onCommit = vi.fn();
    renderGrid({ onSelect, onCommit });
    const tile = screen.getAllByTestId('event-block').find((b) => b.textContent?.includes('Write spec'))!;
    fireEvent.pointerDown(tile, { clientX: 40, clientY: 80, pointerId: 1 });
    fireEvent.pointerMove(tile, { clientX: 40, clientY: 80 + minutesToPx(60), pointerId: 1 });
    fireEvent.pointerUp(tile, { clientX: 40, clientY: 80 + minutesToPx(60), pointerId: 1 });
    // …and the native click a browser may fire after the drag (detail 1) is ignored too.
    fireEvent.click(within(tile).getByTestId('block-body'), { detail: 1 });
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onSelect).not.toHaveBeenCalled();
  });

  it('Enter on a block body selects it, flagged as keyboard', () => {
    const onSelect = vi.fn();
    renderGrid({ onSelect });
    const body = screen.getAllByTestId('block-body').find((b) => b.getAttribute('aria-label')?.startsWith('Write spec'))!;
    fireEvent.click(body, { detail: 0 }); // what a browser fires for Enter / Space on a button
    expect(onSelect).toHaveBeenCalledWith('b:b1', { keyboard: true });
  });

  it('a click on a (static) Google meeting selects it', () => {
    const onSelect = vi.fn();
    renderGrid({ onSelect, blocks: [] });
    fireEvent.click(screen.getByTestId('block-body'), { detail: 1 });
    expect(onSelect).toHaveBeenCalledWith('e:e1', { keyboard: false });
  });

  it('every block body is reachable with Tab (a focusable button)', () => {
    renderGrid();
    const bodies = screen.getAllByTestId('block-body');
    expect(bodies).toHaveLength(2);
    for (const b of bodies) {
      expect(b.tagName).toBe('BUTTON');
      expect(b).not.toHaveAttribute('tabindex', '-1');
    }
  });

  it('outlines the selected block', () => {
    renderGrid({ selectedKey: 'b:b1' });
    const tiles = screen.getAllByTestId('event-block');
    expect(tiles.find((t) => t.textContent?.includes('Write spec'))).toHaveAttribute('data-selected', 'true');
    expect(tiles.find((t) => t.textContent?.includes('Standup'))).toHaveAttribute('data-selected', 'false');
  });

});

describe('WeekGrid held release target (no jump, rollback springs home)', () => {
  const PX_60 = minutesToPx(60);
  const base = { days, nowMs: WED_NOON, weekLabel: 'Jan 5 – 11', events: [] as CalendarEvent[], onPrev: vi.fn(), onToday: vi.fn(), onNext: vi.fn() };
  const top = (hour: number) => `${(hour / 24) * 100}%`;
  const tile = () => screen.getByTestId('event-block');
  const dragDownAnHour = () => {
    fireEvent.pointerDown(tile(), { clientX: 40, clientY: 80, pointerId: 1 });
    fireEvent.pointerMove(tile(), { clientX: 40, clientY: 80 + PX_60, pointerId: 1 });
    fireEvent.pointerUp(tile(), { clientX: 40, clientY: 80 + PX_60, pointerId: 1 });
  };

  it('the release render already shows the target slot, with no transform', () => {
    const onCommit = vi.fn();
    render(<WeekGrid {...base} blocks={[block()]} onCommit={onCommit} />);
    expect(tile().style.top).toBe(top(13));
    dragDownAnHour();
    expect(onCommit).toHaveBeenCalledWith('b1', { startsAt: '2026-01-05T14:00:00.000Z', endsAt: '2026-01-05T15:00:00.000Z', pinned: true });
    // The data has not changed yet, but the tile is already in its new slot.
    expect(tile().style.top).toBe(top(14));
    expect(tile().style.transform).toBe('');
    expect(tile()).toHaveAttribute('data-settling', 'true');
  });

  it('keeps the target once the data agrees, and after the hold window', () => {
    vi.useFakeTimers();
    try {
      const { rerender } = render(<WeekGrid {...base} blocks={[block()]} onCommit={vi.fn()} />);
      dragDownAnHour();
      rerender(<WeekGrid {...base} blocks={[block({ startsAt: '2026-01-05T14:00:00.000Z', endsAt: '2026-01-05T15:00:00.000Z', pinned: true })]} onCommit={vi.fn()} />);
      expect(tile().style.top).toBe(top(14));
      act(() => { vi.advanceTimersByTime(HOLD_TIMEOUT_MS + 10); });
      expect(tile().style.top).toBe(top(14));
    } finally {
      vi.useRealTimers();
    }
  });

  it('springs back to the data when the write never lands (rolled back / failed)', () => {
    vi.useFakeTimers();
    try {
      render(<WeekGrid {...base} blocks={[block()]} onCommit={vi.fn()} />);
      dragDownAnHour();
      expect(tile().style.top).toBe(top(14));
      act(() => { vi.advanceTimersByTime(HOLD_TIMEOUT_MS + 10); });
      expect(tile().style.top).toBe(top(13));
      expect(tile().className).toContain('[transition:top_var(--dur-move)_var(--ease-spring)');
    } finally {
      vi.useRealTimers();
    }
  });

  it('a commit the planner refuses (onCommit returns false) springs home at once, with no hold', () => {
    const onCommit = vi.fn(() => false as const);
    render(<WeekGrid {...base} blocks={[block()]} onCommit={onCommit} />);
    dragDownAnHour();
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(tile().style.top).toBe(top(13));
  });

  it('the data wins when the server put the block somewhere else', () => {
    const { rerender } = render(<WeekGrid {...base} blocks={[block()]} onCommit={vi.fn()} />);
    dragDownAnHour();
    rerender(<WeekGrid {...base} blocks={[block({ startsAt: '2026-01-05T16:00:00.000Z', endsAt: '2026-01-05T17:00:00.000Z' })]} onCommit={vi.fn()} />);
    expect(tile().style.top).toBe(top(16));
  });

  it('a cross-day release moves the same element to the new column (stable key, no re-insert)', () => {
    render(<WeekGrid {...base} blocks={[block()]} onCommit={vi.fn()} />);
    const layer = screen.getByTestId('block-layer');
    vi.spyOn(layer, 'getBoundingClientRect').mockReturnValue({ width: 840, height: 1440, top: 0, left: 0, right: 840, bottom: 1440, x: 0, y: 0, toJSON: () => ({}) } as DOMRect);
    const before = tile();
    fireEvent.pointerDown(before, { clientX: 40, clientY: 80, pointerId: 1 });
    fireEvent.pointerUp(before, { clientX: 40 + 2 * 120, clientY: 80, pointerId: 1 });
    expect(tile()).toBe(before);
    expect(tile()).toHaveAttribute('data-day-index', '2');
    expect(tile().style.left).toBe(cssCalc(blockLeftCss((2 / 7) * 100, 0, 1)));
  });
});

describe('WeekGrid keyboard moves', () => {
  const base = { days, nowMs: WED_NOON, weekLabel: 'Jan 5 – 11', events: [] as CalendarEvent[], onPrev: vi.fn(), onToday: vi.fn(), onNext: vi.fn() };
  const top = (min: number) => `${(min / 1440) * 100}%`;

  it('three ArrowDown presses preview step by step and commit ONCE, 45 minutes later; focus stays', () => {
    vi.useFakeTimers();
    try {
      const onCommit = vi.fn();
      const { rerender } = render(<WeekGrid {...base} blocks={[block()]} onCommit={onCommit} />);
      const body = screen.getByTestId('block-body');
      body.focus();
      for (let i = 1; i <= 3; i++) {
        fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
        expect(screen.getByTestId('event-block').style.top).toBe(top(13 * 60 + 15 * i));
      }
      expect(onCommit).not.toHaveBeenCalled();
      act(() => { vi.advanceTimersByTime(KEY_COMMIT_DEBOUNCE_MS); });
      expect(onCommit).toHaveBeenCalledTimes(1);
      expect(onCommit).toHaveBeenCalledWith('b1', { startsAt: '2026-01-05T13:45:00.000Z', endsAt: '2026-01-05T14:45:00.000Z', pinned: true });
      // The optimistic data lands: same element, still focused, still in place.
      rerender(<WeekGrid {...base} blocks={[block({ startsAt: '2026-01-05T13:45:00.000Z', endsAt: '2026-01-05T14:45:00.000Z', pinned: true })]} onCommit={onCommit} />);
      expect(document.activeElement).toBe(body);
      expect(screen.getByTestId('event-block').style.top).toBe(top(13 * 60 + 45));
      // And the next press still moves it.
      fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' });
      expect(screen.getByTestId('event-block').style.top).toBe(top(14 * 60));
    } finally {
      vi.useRealTimers();
    }
  });

  it('a press right after a commit survives the optimistic write of that commit (re-baselined hold)', () => {
    vi.useFakeTimers();
    try {
      const onCommit = vi.fn();
      const { rerender } = render(<WeekGrid {...base} blocks={[block()]} onCommit={onCommit} />);
      const body = screen.getByTestId('block-body');
      body.focus();
      fireEvent.keyDown(body, { key: 'ArrowDown' }); // 13:15
      act(() => { vi.advanceTimersByTime(KEY_COMMIT_DEBOUNCE_MS); });
      expect(onCommit).toHaveBeenCalledTimes(1); // T1 = 13:15 committed, data still at 13:00
      fireEvent.keyDown(body, { key: 'ArrowDown' }); // 13:30 previewed before T1's write lands
      expect(screen.getByTestId('event-block').style.top).toBe(top(13 * 60 + 30));
      // T1's optimistic write lands: the 13:30 preview must not flick back to 13:15 …
      rerender(<WeekGrid {...base} blocks={[block({ startsAt: '2026-01-05T13:15:00.000Z', endsAt: '2026-01-05T14:15:00.000Z', pinned: true })]} onCommit={onCommit} />);
      expect(screen.getByTestId('event-block').style.top).toBe(top(13 * 60 + 30));
      // … and the next press builds on it (13:45), not on the landed 13:15.
      fireEvent.keyDown(body, { key: 'ArrowDown' });
      expect(screen.getByTestId('event-block').style.top).toBe(top(13 * 60 + 45));
      act(() => { vi.advanceTimersByTime(KEY_COMMIT_DEBOUNCE_MS); });
      expect(onCommit).toHaveBeenLastCalledWith('b1', { startsAt: '2026-01-05T13:45:00.000Z', endsAt: '2026-01-05T14:45:00.000Z', pinned: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it('ArrowRight moves the focused block to the next column', () => {
    vi.useFakeTimers();
    try {
      const onCommit = vi.fn();
      render(<WeekGrid {...base} blocks={[block()]} onCommit={onCommit} />);
      const body = screen.getByTestId('block-body');
      body.focus();
      fireEvent.keyDown(body, { key: 'ArrowRight' });
      expect(screen.getByTestId('event-block')).toHaveAttribute('data-day-index', '1');
      expect(document.activeElement).toBe(body);
      fireEvent.blur(body);
      expect(onCommit).toHaveBeenCalledWith('b1', { startsAt: '2026-01-06T13:00:00.000Z', endsAt: '2026-01-06T14:00:00.000Z', pinned: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it('an app event moves with the keyboard through onCommitEvent (no pin)', () => {
    vi.useFakeTimers();
    try {
      const onCommitEvent = vi.fn();
      render(<WeekGrid {...base} blocks={[]} events={[event({ id: 'e9', title: 'Coffee', source: 'app', googleCalendarId: null, googleEventId: null })]} onCommit={vi.fn()} onCommitEvent={onCommitEvent} />);
      fireEvent.keyDown(screen.getByTestId('block-body'), { key: 'ArrowUp' });
      act(() => { vi.advanceTimersByTime(KEY_COMMIT_DEBOUNCE_MS); });
      expect(onCommitEvent).toHaveBeenCalledWith('e9', { startsAt: '2026-01-07T09:45:00.000Z', endsAt: '2026-01-07T10:15:00.000Z' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('movable bodies point at the shared keyboard instructions', () => {
    render(<WeekGrid {...base} blocks={[block()]} onCommit={vi.fn()} />);
    const body = screen.getByTestId('block-body');
    expect(body).toHaveAccessibleDescription(/Arrow keys move the block by 15 minutes or one day/);
  });
});

describe('WeekGrid Meetings / Movable filters', () => {
  const tiles = () => screen.getAllByTestId('event-block');
  const byKind = (k: string) => tiles().filter((t) => t.getAttribute('data-kind') === k);
  const appEvent = event({ id: 'e9', title: 'Coffee', source: 'app', googleCalendarId: null, googleEventId: null, startsAt: '2026-01-08T10:00:00.000Z', endsAt: '2026-01-08T11:00:00.000Z' });
  const blocked = event({ id: 'e8', title: 'Focus', source: 'app', kind: 'blocked', googleCalendarId: null, googleEventId: null, startsAt: '2026-01-09T10:00:00.000Z', endsAt: '2026-01-09T11:00:00.000Z' });

  it('toolbar toggles report their state with aria-pressed and call back', () => {
    const onToggleFilter = vi.fn();
    renderGrid({ filters: { meetings: true, movable: false }, onToggleFilter });
    expect(screen.getByRole('button', { name: 'Meetings' })).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: 'Movable' })).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(screen.getByRole('button', { name: 'Meetings' }));
    expect(onToggleFilter).toHaveBeenCalledWith('meetings');
  });

  it('without a toggle handler the legend stays a static key (no buttons)', () => {
    renderGrid();
    expect(screen.queryByRole('button', { name: 'Meetings' })).toBeNull();
    expect(within(screen.getByTestId('grid-legend')).getByText('Meetings')).toBeInTheDocument();
  });

  it('Meetings off hides every calendar event — Google, app, blocked — and only those', () => {
    renderGrid({ events: [event(), appEvent, blocked], filters: { meetings: false, movable: true }, onToggleFilter: vi.fn() });
    for (const t of [...byKind('meeting'), ...byKind('blocked')]) {
      expect(t).toHaveAttribute('data-hidden', 'true');
      expect(t).toHaveAttribute('aria-hidden', 'true');
      expect(t.className).toContain('pointer-events-none');
      expect(t.className).toContain('opacity-0');
    }
    expect(byKind('meeting')).toHaveLength(2);
    expect(byKind('task')[0]).not.toHaveAttribute('data-hidden');
    expect(byKind('task')[0]!.className).toContain('pointer-events-auto');
  });

  it('a filtered-out tile no longer claims an overlap lane: the visible one beside it takes the full column', () => {
    const overlapping = appEvent; // Thu 10:00–11:00
    const task = block({ startsAt: '2026-01-08T10:30:00.000Z', endsAt: '2026-01-08T11:30:00.000Z' });
    const { rerender } = renderGrid({ blocks: [task], events: [overlapping], filters: { meetings: true, movable: true }, onToggleFilter: vi.fn() });
    expect(byKind('task')[0]!.style.width).toBe(cssCalc(blockWidthCss(100 / 7 / 2, 1, 2)));
    rerender(
      <WeekGrid days={days} nowMs={WED_NOON} weekLabel="Jan 5 – 11" blocks={[task]} events={[overlapping]} onPrev={vi.fn()} onToday={vi.fn()} onNext={vi.fn()} onCommit={vi.fn()}
        filters={{ meetings: false, movable: true }} onToggleFilter={vi.fn()} />,
    );
    expect(byKind('task')[0]!.style.width).toBe(cssCalc(blockWidthCss(100 / 7, 0, 1)));
    expect(byKind('task')[0]!.style.left).toBe(cssCalc(blockLeftCss((3 / 7) * 100, 0, 1)));
    // The hidden tile keeps a geometry of its own (stays mounted to fade back in).
    expect(byKind('meeting')[0]).toHaveAttribute('data-hidden', 'true');
  });

  it('hidden tiles leave the tab order (body and action buttons) but stay mounted', () => {
    renderGrid({ blocks: [block({ pinned: true })], events: [appEvent], filters: { meetings: true, movable: false }, onToggleFilter: vi.fn(), onDeleteBlock: vi.fn() });
    const task = byKind('task')[0]!;
    expect(task).toHaveAttribute('data-hidden', 'true');
    for (const btn of task.querySelectorAll('button')) expect(btn).toHaveAttribute('tabindex', '-1');
    // The visible app event keeps its natural tab stop.
    expect(within(byKind('meeting')[0]!).getByTestId('block-body')).not.toHaveAttribute('tabindex');
    // Hidden = out of the accessibility tree too, so role queries skip it.
    expect(screen.queryByRole('button', { name: /^Write spec/ })).toBeNull();
  });

  it('turning a filter back on restores the tiles (same nodes, no remount)', () => {
    const { rerender } = renderGrid({ filters: { meetings: false, movable: true }, onToggleFilter: vi.fn() });
    const node = byKind('meeting')[0]!;
    rerender(
      <WeekGrid days={days} nowMs={WED_NOON} weekLabel="Jan 5 – 11" blocks={[block()]} events={[event()]}
        onPrev={vi.fn()} onToday={vi.fn()} onNext={vi.fn()} onCommit={vi.fn()} filters={{ meetings: true, movable: true }} onToggleFilter={vi.fn()} />,
    );
    expect(byKind('meeting')[0]).toBe(node);
    expect(node).not.toHaveAttribute('data-hidden');
  });
});

describe('WeekGrid entrance', () => {
  const base = { days, nowMs: WED_NOON, weekLabel: 'Jan 5 – 11', onPrev: vi.fn(), onToday: vi.fn(), onNext: vi.fn(), onCommit: vi.fn() };
  const tiles = () => screen.getAllByTestId('event-block');

  it('pops the blocks in on the first loaded range, staggered 45ms per day', () => {
    render(<WeekGrid {...base} blocks={[block()]} events={[event()]} entranceKey="r1" />);
    const task = tiles().find((t) => t.getAttribute('data-kind') === 'task')!; // Monday
    const meeting = tiles().find((t) => t.getAttribute('data-kind') === 'meeting')!; // Wednesday
    expect(task).toHaveAttribute('data-entering', 'true');
    expect(task.className).toContain('animate-ev-in');
    expect(task.style.animationDelay).toBe('0ms');
    expect(meeting.style.animationDelay).toBe(`${2 * ENTER_STAGGER_MS}ms`);
  });

  it('does not replay on a refetch of the same range, and replays on a new range', () => {
    vi.useFakeTimers();
    try {
      const { rerender } = render(<WeekGrid {...base} blocks={[block()]} events={[]} entranceKey="r1" />);
      act(() => { vi.advanceTimersByTime(2000); });
      expect(tiles()[0]).not.toHaveAttribute('data-entering');
      rerender(<WeekGrid {...base} blocks={[block({ title: 'Refetched' })]} events={[]} entranceKey="r1" />);
      expect(tiles()[0]).not.toHaveAttribute('data-entering');
      rerender(<WeekGrid {...base} blocks={[block()]} events={[]} entranceKey={null} />); // paging: loading
      rerender(<WeekGrid {...base} blocks={[block()]} events={[]} entranceKey="r2" />);
      expect(tiles()[0]).toHaveAttribute('data-entering', 'true');
    } finally {
      vi.useRealTimers();
    }
  });

  it('a filtered-out tile neither pops in nor drops in (both keyframes end at full opacity)', () => {
    render(<WeekGrid {...base} blocks={[block()]} events={[event()]} entranceKey="r1" filters={{ meetings: true, movable: false }} landing={new Map([['b:b1', 0]])} />);
    const task = tiles().find((t) => t.getAttribute('data-kind') === 'task')!;
    expect(task).toHaveAttribute('data-hidden', 'true');
    expect(task).not.toHaveAttribute('data-entering');
    expect(task).not.toHaveAttribute('data-new');
    expect(task.className).not.toMatch(/animate-(ev-in|land)/);
    expect(tiles().find((t) => t.getAttribute('data-kind') === 'meeting')).toHaveAttribute('data-entering', 'true');
  });

  it('nothing pops in while the range is still loading (null key)', () => {
    render(<WeekGrid {...base} blocks={[block()]} events={[]} entranceKey={null} />);
    expect(tiles()[0]).not.toHaveAttribute('data-entering');
  });
});

describe('WeekGrid app-created events', () => {
  const PX_PER_60MIN = minutesToPx(60);
  const appEvent = event({ id: 'e9', title: 'Coffee', source: 'app', googleCalendarId: null, googleEventId: null });
  const tileFor = (title: string) => screen.getAllByTestId('event-block').find((b) => b.textContent?.includes(title))!;

  it('renders an app-created event as an interactive block (resize handle present)', () => {
    renderGrid({ events: [appEvent] });
    expect(tileFor('Coffee').querySelector('[data-testid="resize-handle"]')).not.toBeNull();
  });

  it('a google-source event stays static (no resize handle, no drag)', () => {
    const onCommitEvent = vi.fn();
    renderGrid({ events: [event()], onCommitEvent });
    const tile = tileFor('Standup');
    expect(tile.querySelector('[data-testid="resize-handle"]')).toBeNull();
    fireEvent.pointerDown(tile, { clientX: 50, clientY: 100, pointerId: 1 });
    fireEvent.pointerUp(tile, { clientX: 50, clientY: 100 + PX_PER_60MIN, pointerId: 1 });
    expect(onCommitEvent).not.toHaveBeenCalled();
  });

  it('dragging an app event down an hour commits the new ISO times via onCommitEvent', () => {
    const onCommitEvent = vi.fn();
    renderGrid({ events: [appEvent], onCommitEvent });
    const tile = tileFor('Coffee');
    fireEvent.pointerDown(tile, { clientX: 50, clientY: 100, pointerId: 1 });
    fireEvent.pointerMove(tile, { clientX: 50, clientY: 100 + PX_PER_60MIN, pointerId: 1 });
    fireEvent.pointerUp(tile, { clientX: 50, clientY: 100 + PX_PER_60MIN, pointerId: 1 });
    expect(onCommitEvent).toHaveBeenCalledWith('e9', {
      startsAt: '2026-01-07T11:00:00.000Z', endsAt: '2026-01-07T11:30:00.000Z',
    });
  });

  it('below md, tapping an app event (no drag) selects it', () => {
    const onSelect = vi.fn();
    const onCommitEvent = vi.fn();
    renderGrid({ events: [appEvent], onSelect, onCommitEvent, compact: true });
    const tile = tileFor('Coffee');
    fireEvent.pointerDown(tile, { clientX: 50, clientY: 100, pointerId: 1 });
    fireEvent.pointerUp(tile, { clientX: 50, clientY: 100, pointerId: 1 });
    expect(onSelect).toHaveBeenCalledWith('e:e9', { keyboard: false });
    expect(onCommitEvent).not.toHaveBeenCalled();
  });

  it('delete on an app event still calls onDeleteEvent with the event id', () => {
    const onDeleteEvent = vi.fn();
    renderGrid({ events: [appEvent], blocks: [], onDeleteEvent });
    fireEvent.click(screen.getByRole('button', { name: /delete event/i, hidden: true }));
    expect(onDeleteEvent).toHaveBeenCalledWith('e9');
  });
});

describe('WeekGrid blocked time', () => {
  const PX_PER_60MIN = minutesToPx(60);
  const blockedEvent = event({
    id: 'e7', title: 'Gym', kind: 'blocked', source: 'app', googleCalendarId: null, googleEventId: null,
  });
  const tileFor = (title: string) => screen.getAllByTestId('event-block').find((b) => b.textContent?.includes(title))!;

  it('renders a blocked entry muted, not as a blue meeting', () => {
    renderGrid({ events: [blockedEvent], blocks: [] });
    const tile = tileFor('Gym');
    expect(tile).toHaveAttribute('data-kind', 'blocked');
    expect(tile).toHaveAttribute('data-locked', 'false');
    expect(tile.querySelector('[data-icon="lock"]')).toBeNull();
  });

  it('a blocked entry stays interactive: drag commits new times via onCommitEvent', () => {
    const onCommitEvent = vi.fn();
    renderGrid({ events: [blockedEvent], blocks: [], onCommitEvent });
    const tile = tileFor('Gym');
    expect(tile.querySelector('[data-testid="resize-handle"]')).not.toBeNull();
    fireEvent.pointerDown(tile, { clientX: 50, clientY: 100, pointerId: 1 });
    fireEvent.pointerMove(tile, { clientX: 50, clientY: 100 + PX_PER_60MIN, pointerId: 1 });
    fireEvent.pointerUp(tile, { clientX: 50, clientY: 100 + PX_PER_60MIN, pointerId: 1 });
    expect(onCommitEvent).toHaveBeenCalledWith('e7', {
      startsAt: '2026-01-07T11:00:00.000Z', endsAt: '2026-01-07T11:30:00.000Z',
    });
  });

  it('below md, tapping a blocked entry selects it, and with a mouse its × deletes it', () => {
    const onSelect = vi.fn();
    const onDeleteEvent = vi.fn();
    renderGrid({ events: [blockedEvent], blocks: [], onSelect, onDeleteEvent, compact: true });
    const tile = tileFor('Gym');
    fireEvent.pointerDown(tile, { clientX: 50, clientY: 100, pointerId: 1 });
    fireEvent.pointerUp(tile, { clientX: 50, clientY: 100, pointerId: 1 });
    expect(onSelect).toHaveBeenCalledWith('e:e7', { keyboard: false });
    fireEvent.click(screen.getByRole('button', { name: /delete event/i, hidden: true }));
    expect(onDeleteEvent).toHaveBeenCalledWith('e7');
  });
});

describe('WeekGrid compact (below md)', () => {
  it('uses the 44px gutter when compact and the 64px gutter otherwise', () => {
    const { unmount } = renderGrid({ days: [days[0]!], compact: true });
    expect(screen.getByTestId('day-header-row').style.gridTemplateColumns).toMatch(/^44px /);
    unmount();
    renderGrid({ days: [days[0]!] });
    expect(screen.getByTestId('day-header-row').style.gridTemplateColumns).toMatch(/^64px /);
  });

  it('sizes the hours-scroll from the flex chain, not a chrome constant', () => {
    renderGrid();
    const scroller = screen.getByTestId('hours-scroll');
    expect(scroller.className).toContain('flex-1');
    expect(scroller.className).toContain('min-h-[240px]');
    // Load-bearing negative assertion: this used to be `max-h-[calc(100dvh - Npx)]`, and every
    // chrome change (mobile top bar, tab bar, a wrapped toolbar, the unscheduled banner) made
    // the constant wrong on some viewport. Measured 136.5px of grid under the tab bar at
    // 390×844. Sizing now flows from Planner's `h-full` down the flex chain — if this fails,
    // the fix is to repair the chain, NOT to bump a new constant back in.
    expect(scroller.className).not.toContain('max-h-[calc(');
    expect(scroller.getAttribute('style')).toBeNull();
  });

  it('keeps the flex chain that gives the hours-scroll its height', () => {
    const { container } = renderGrid();
    const root = container.firstElementChild as HTMLElement;
    expect(root.className).toContain('min-h-0');
    expect(root.className).toContain('flex-1');
    // The card wrapper (parent of the day header) must pass the height through, and the
    // toolbar / day header must not absorb it.
    const card = screen.getByTestId('day-header-row').parentElement as HTMLElement;
    expect(card.className).toContain('min-h-0');
    expect(card.className).toContain('flex-1');
    expect(screen.getByTestId('day-header-row').className).toContain('shrink-0');
  });

  it('keeps the desktop toolbar on one row', () => {
    renderGrid();
    const toolbar = screen.getByText('Today').parentElement as HTMLElement;
    // Compact is allowed to wrap; md must not (a wrapped desktop toolbar measured 86px/2 rows).
    expect(toolbar.className).toContain('flex-wrap');
    expect(toolbar.className).toContain('md:flex-nowrap');
    // Nowrap makes the row's items shrinkable instead of wrappable, so the ones that must keep
    // their geometry say so; the legend is the only element left to give (it clips to one line).
    // (Re-plan moved to the summary card above the grid; UnscheduledCard pins its shrink-0.)
    expect(screen.queryByRole('button', { name: /re-plan/i })).toBeNull();
    expect(screen.getByText('Today').className).toContain('shrink-0');
    // lg+: the label keeps its width; md–lg it may truncate but never below 6rem (a 900px window
    // otherwise pushed the panel toggle out of the card).
    expect(screen.getByText('Jan 5 – 11')).toHaveClass('lg:shrink-0', 'md:min-w-[6rem]');
    const legend = screen.getByTestId('grid-legend');
    expect(legend.className).toContain('min-w-0');
    expect(legend.className).toContain('overflow-hidden');
    expect(legend.className).toContain('max-h-[36px]');
  });

  it('hides the legend below md', () => {
    renderGrid();
    const legend = screen.getByTestId('grid-legend');
    expect(legend.className).toContain('hidden');
    expect(legend.className).toContain('md:flex');
  });

  it('compact swaps the panel toggle for a Tasks sheet button', () => {
    const onTogglePanel = vi.fn();
    renderGrid({ compact: true, onTogglePanel, panelHidden: false });
    expect(screen.queryByTestId('panel-hide')).toBeNull();
    const toggle = screen.getByTestId('panel-sheet-toggle');
    fireEvent.click(toggle);
    expect(onTogglePanel).toHaveBeenCalledTimes(1);
  });

  it('desktop keeps the panel hide/show toggle', () => {
    renderGrid({ onTogglePanel: vi.fn(), panelHidden: false });
    expect(screen.getByTestId('panel-hide')).toBeInTheDocument();
    expect(screen.queryByTestId('panel-sheet-toggle')).toBeNull();
  });

  // Below md the create form is a dismissible Sheet, so the column-anchored align no longer
  // applies (popoverAlign itself stays covered in weekModel.test).
  it('opens the create form inside a dismissible sheet, hoisted out of the day column', () => {
    renderGridWithProviders({ days: [days[0]!], compact: true });
    fireEvent.click(screen.getByTestId('day-col-0'), { clientY: 0 });
    const dialog = screen.getByRole('dialog', { name: 'New entry' });
    expect(within(dialog).getByTestId('create-popover')).toBeInTheDocument();
    // Hoisted: a backdrop rendered inside the column would bubble its dismissing click straight
    // back into the column's click-to-create handler.
    expect(within(screen.getByTestId('day-col-0')).queryByTestId('create-popover')).toBeNull();
    // Portalled out of the (glass) grid root: in light its backdrop-filter would otherwise be the
    // containing block of the sheet's `fixed` backdrop and shrink it to the panel.
    expect(screen.getByTestId('sheet-backdrop').parentElement).toBe(document.body);
  });

  it('a backdrop tap dismisses the create sheet without re-opening it at another slot', () => {
    // The user's report, end to end: the form opened at a slot and could not be closed, because
    // its own outside-dismiss unmounted it before the tap's click, which then hit the column
    // underneath and re-opened it at a different slot.
    const createCalendarEvent = vi.fn(async () => ({ id: 'e-never' }));
    renderGridWithProviders({ days: [days[0]!], compact: true }, fakeApiClient({ createCalendarEvent } as never));
    fireEvent.click(screen.getByTestId('day-col-0'), { clientY: 0 });
    expect(screen.getByTestId('create-popover')).toBeInTheDocument();
    fireEvent.pointerDown(screen.getByTestId('sheet-backdrop'));
    fireEvent.click(screen.getByTestId('sheet-backdrop'));
    expect(screen.queryByTestId('create-popover')).toBeNull();
    expect(screen.queryByTestId('sheet-backdrop')).toBeNull();
    expect(createCalendarEvent).not.toHaveBeenCalled();
  });

  it('the create sheet closes on its ✕ and on Escape', () => {
    renderGridWithProviders({ days: [days[0]!], compact: true });
    fireEvent.click(screen.getByTestId('day-col-0'), { clientY: 0 });
    fireEvent.click(screen.getByTestId('sheet-close'));
    expect(screen.queryByTestId('create-popover')).toBeNull();
    fireEvent.click(screen.getByTestId('day-col-0'), { clientY: 0 });
    // Escape is the DIALOG's own keystroke (it holds focus), never the document's — a document
    // listener would dismiss a sheet sitting under a stacked modal.
    fireEvent.keyDown(screen.getByTestId('sheet'), { key: 'Escape' });
    expect(screen.queryByTestId('create-popover')).toBeNull();
  });

  it('swiping the day header left pages forward and right pages back', () => {
    const onNext = vi.fn();
    const onPrev = vi.fn();
    renderGrid({ compact: true, onNext, onPrev });
    const header = screen.getByTestId('day-header-row');
    fireEvent.touchStart(header, { touches: [{ clientX: 300, clientY: 20 }] });
    fireEvent.touchEnd(header, { changedTouches: [{ clientX: 120, clientY: 24 }] });
    expect(onNext).toHaveBeenCalledTimes(1);
    fireEvent.touchStart(header, { touches: [{ clientX: 120, clientY: 20 }] });
    fireEvent.touchEnd(header, { changedTouches: [{ clientX: 300, clientY: 24 }] });
    expect(onPrev).toHaveBeenCalledTimes(1);
  });

  it('a mostly-vertical drag on the header does not page', () => {
    const onNext = vi.fn();
    const onPrev = vi.fn();
    renderGrid({ compact: true, onNext, onPrev });
    const header = screen.getByTestId('day-header-row');
    fireEvent.touchStart(header, { touches: [{ clientX: 300, clientY: 20 }] });
    fireEvent.touchEnd(header, { changedTouches: [{ clientX: 240, clientY: 320 }] });
    expect(onNext).not.toHaveBeenCalled();
    expect(onPrev).not.toHaveBeenCalled();
  });

});

// Owner decision 2026-12-19: no × on a touch screen. A tap opens the detail card (inline at md+,
// a bottom sheet below md), whose Delete covers every kind.
describe('WeekGrid tile × on touch', () => {
  const tiles = () => ({
    task: tileTitled('Write spec'),
    habit: tileTitled('Stretch'),
    app: tileTitled('Coffee'),
    google: tileTitled('Standup'),
  });
  function tileTitled(title: string) {
    return screen.getAllByTestId('event-block').find((b) => b.textContent?.includes(title))!;
  }
  const hasX = (tile: HTMLElement) => within(tile).queryByRole('button', { name: /delete|not here/i, hidden: true }) !== null;
  const renderTiles = (props: Partial<WeekGridProps>) => renderGrid({
    blocks: [
      block(),
      block({ id: 'h1', title: 'Stretch', taskId: null, habitId: 'hab1', engineKey: 'habit:hab1:0', startsAt: '2026-01-08T09:00:00.000Z', endsAt: '2026-01-08T09:30:00.000Z' }),
    ],
    events: [
      event(),
      event({ id: 'e9', title: 'Coffee', source: 'app', googleCalendarId: null, googleEventId: null, startsAt: '2026-01-09T10:00:00.000Z', endsAt: '2026-01-09T10:30:00.000Z' }),
    ],
    onDeleteBlock: vi.fn(), onDeleteEvent: vi.fn(),
    ...props,
  });

  it('a fine pointer keeps the hover × on every kind', () => {
    renderTiles({});
    const t = tiles();
    expect([hasX(t.task), hasX(t.habit), hasX(t.app), hasX(t.google)]).toEqual([true, true, true, true]);
  });

  it('at md+ a coarse pointer shows no × on any tile', () => {
    renderTiles({ coarse: true });
    const t = tiles();
    expect([hasX(t.task), hasX(t.habit), hasX(t.app), hasX(t.google)]).toEqual([false, false, false, false]);
  });

  it('below md a coarse pointer shows no × on any tile either', () => {
    renderTiles({ coarse: true, compact: true });
    const t = tiles();
    expect([hasX(t.task), hasX(t.habit), hasX(t.app), hasX(t.google)]).toEqual([false, false, false, false]);
  });

  it('below md a fine pointer (a narrow desktop window) keeps the hover ×', () => {
    renderTiles({ compact: true });
    const t = tiles();
    expect([hasX(t.task), hasX(t.habit), hasX(t.app), hasX(t.google)]).toEqual([true, true, true, true]);
  });
});
