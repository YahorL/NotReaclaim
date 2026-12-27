import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { focusManager } from '@tanstack/react-query';
import type { ScheduledBlock, CalendarEvent, SchedulePreview, Task, Category, Habit } from '../../api/types';
import { renderWithProviders, fakeApiClient } from '../../test/fakes';
import { Planner, REPLAN_MIN_SPIN_MS } from './Planner';
import { ToastProvider } from '../shell/ToastProvider';
import { PlannerWriteFeedback } from '../shell/PlannerWriteFeedback';
import { ENDED_SLOT_TEXT } from '../planner/endedSlot';
import { minutesToPx } from '../planner/weekModel';
import { DROP_STAGGER_MS, LAND_MS } from '../planner/replanDiff';
import { ENTER_STAGGER_MS, HOLD_TIMEOUT_MS } from '../planner/WeekGrid';
import { ApiError } from '../../api/client';
import { PENDING_DELAY_MS } from '../lib/useDelayed';
import { installMatchMedia, type FakeMatchMedia } from '../../test/matchMedia';
import { advance, settle } from '../../test/settle';

// Every test here renders the whole page, which is CPU time and nothing else: 0.3-0.7 s on an idle
// machine, past the default 5 s on a very busy one. Tests about time itself run on fake timers.
vi.setConfig({ testTimeout: 15_000 });

const NOW = Date.parse('2026-01-07T12:00:00.000Z'); // Wednesday

const blocks: ScheduledBlock[] = [{
  id: 'b1', userId: 'u1', title: 'Write spec',
  startsAt: '2026-01-07T13:00:00.000Z', endsAt: '2026-01-07T14:00:00.000Z',
  taskId: 't1', habitId: null, pinned: false, engineKey: 'task:t1:0',
}];
const events: CalendarEvent[] = [{
  id: 'e1', userId: 'u1', title: 'Standup',
  startsAt: '2026-01-07T10:00:00.000Z', endsAt: '2026-01-07T10:30:00.000Z',
  googleCalendarId: 'primary', googleEventId: 'g1', source: 'google',
}];
const preview: SchedulePreview = {
  blocks: [],
  unscheduled: [{ sourceType: 'task', sourceId: 't9', title: 'Tax filing', reason: 'no free time before due', remainingMs: 3600000 }],
};

function makeApi(over = {}) {
  return fakeApiClient({
    getSchedule: vi.fn(async () => blocks),
    getCalendarEvents: vi.fn(async () => events),
    getSchedulePreview: vi.fn(async () => preview),
    replan: vi.fn(async () => ({ created: 1, updated: 0, deleted: 0, pinned: 0, removed: 0 })),
    updateScheduledBlock: vi.fn(async () => blocks[0]!),
    listTasks: vi.fn(async () => [] as Task[]),
    listCategories: vi.fn(async () => [] as Category[]),
    listHabits: vi.fn(async () => [] as Habit[]),
    ...over,
  } as never);
}

describe('Planner', () => {
  // The desktop panel-hide toggle is persisted; never let one test's hide leak into the next.
  beforeEach(() => { localStorage.removeItem('nr.plannerPanelHidden'); });

  it('renders blocks and meetings', async () => {
    const api = makeApi(); // listTasks → [] so the task panel is empty (no duplicate titles)
    renderWithProviders(<Planner now={() => NOW} />, { api });
    // Scoped to the grid: the Next-up card names the next task block too.
    await waitFor(() => expect(within(screen.getByTestId('block-layer')).getByText('Write spec')).toBeInTheDocument());
    expect(within(screen.getByTestId('block-layer')).getByText('Standup')).toBeInTheDocument();
    expect(screen.getByTestId('planner-task-panel')).toBeInTheDocument();
    expect(screen.getByTestId('next-up-card')).toBeInTheDocument();
  });

  it('clicking Re-plan calls api.replan', async () => {
    const replan = vi.fn(async () => ({ created: 0, updated: 0, deleted: 0, pinned: 0, removed: 0 }));
    const api = makeApi({ replan });
    renderWithProviders(<Planner now={() => NOW} />, { api });
    await waitFor(() => expect(within(screen.getByTestId('block-layer')).getByText('Write spec')).toBeInTheDocument());
    // Re-plan lives on the summary card above the grid.
    fireEvent.click(within(screen.getByTestId('unscheduled-warning')).getByRole('button', { name: /re-plan/i }));
    await waitFor(() => expect(replan).toHaveBeenCalledTimes(1));
  });

  /**
   * Presses Re-plan and plays it out on fake time (see settle), up to where the button is at rest
   * again: by then the page has rendered the replan's answer, and the "without Google" note with it if
   * there is one to show. The same steps for the two tests below, so the one that expects no note
   * looks at a moment when the other one has it.
   */
  async function replanAnswering(answer: object) {
    const replan = vi.fn(async () => answer);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      renderWithProviders(<Planner now={() => NOW} />, { api: makeApi({ replan }) });
      await settle();
      expect(within(screen.getByTestId('block-layer')).getByText('Write spec')).toBeInTheDocument();
      fireEvent.click(within(screen.getByTestId('unscheduled-warning')).getByRole('button', { name: /re-plan/i }));
      await settle();
      expect(replan).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('replan-button')).toHaveTextContent('Re-planning…');
      await advance(REPLAN_MIN_SPIN_MS);
      expect(screen.getByTestId('replan-button')).toHaveTextContent(/^Re-plan$/);
      expect(screen.queryByText(/re-plan failed/i)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  }

  it('a Re-plan made without Google (unreachable) succeeds and says so calmly — not "Re-plan failed"', async () => {
    await replanAnswering({ created: 1, updated: 0, deleted: 0, pinned: 0, removed: 0, googleDeferred: true });
    const note = screen.getByTestId('replan-google-deferred');
    expect(note).toHaveAttribute('role', 'status');
    expect(note).toHaveTextContent("Google Calendar can't be reached — changes will sync when it's back");
  });

  it('a Re-plan that used Google shows no such note', async () => {
    await replanAnswering({ created: 0, updated: 0, deleted: 0, pinned: 0, removed: 0 });
    expect(screen.queryByTestId('replan-google-deferred')).toBeNull();
  });

  it('navigating to the next week refetches with a new range', async () => {
    // NOW = 2026-01-07T12:00:00Z (Wednesday); TZ=UTC. useElementWidth starts at -1 and jsdom has
    // no ResizeObserver, so it stays -1 → daysThatFit(-1) = 7 (full week window).
    // initial from=2026-01-07T00:00:00.000Z, to=2026-01-14T00:00:00.000Z
    // after Next: from=2026-01-14T00:00:00.000Z, to=2026-01-21T00:00:00.000Z
    const getSchedule = vi.fn(async () => blocks);
    const api = makeApi({ getSchedule });
    renderWithProviders(<Planner now={() => NOW} />, { api });
    // Only the grid's ranged fetches: the Next-up card also reads the unranged schedule.
    const ranged = () => (getSchedule.mock.calls as unknown[][]).filter((c) => c[0] !== undefined);
    await waitFor(() => expect(ranged()).toHaveLength(1));
    expect(ranged()[0]![0]).toBe('2026-01-07T00:00:00.000Z');
    expect(ranged()[0]![1]).toBe('2026-01-14T00:00:00.000Z');
    fireEvent.click(screen.getByRole('button', { name: /^next$/i }));
    await waitFor(() => expect(ranged()).toHaveLength(2));
    expect(ranged()[1]![0]).toBe('2026-01-14T00:00:00.000Z');
    expect(ranged()[1]![1]).toBe('2026-01-21T00:00:00.000Z');
  });

  it('block label shows "Task: subtask" when task has an open subtask', async () => {
    const taskWithSubtask: Task = {
      id: 't1', userId: 'u1', title: 'Write spec', priority: 2, sortOrder: 0,
      durationMs: 3_600_000, dueBy: '2026-01-10T17:00:00.000Z', minChunkMs: 1, maxChunkMs: 1,
      categoryId: null, status: 'pending', completedAt: null, createdAt: '', updatedAt: '',
      subtasks: [{ id: 's1', taskId: 't1', title: 'outline', done: false, sortOrder: 0 }],
    };
    const api = makeApi({ listTasks: vi.fn(async () => [taskWithSubtask]) });
    renderWithProviders(<Planner now={() => NOW} />, { api });
    await waitFor(() => expect(screen.getByText('Write spec: outline')).toBeInTheDocument());
  });

  it('hides and re-shows the right task panel', async () => {
    const api = makeApi();
    renderWithProviders(<Planner now={() => NOW} />, { api });
    await waitFor(() => expect(screen.getByTestId('planner-task-panel')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('panel-hide'));
    expect(screen.queryByTestId('planner-task-panel')).toBeNull();
    fireEvent.click(screen.getByTestId('panel-show'));
    expect(screen.getByTestId('planner-task-panel')).toBeInTheDocument();
  });

  it('selecting an app-created event and pressing Open event opens the edit drawer, prefilled', async () => {
    const appEvent: CalendarEvent = {
      id: 'e9', userId: 'u1', title: 'Coffee',
      startsAt: '2026-01-07T15:00:00.000Z', endsAt: '2026-01-07T15:30:00.000Z',
      googleCalendarId: null, googleEventId: null, source: 'app',
    };
    const api = makeApi({ getCalendarEvents: vi.fn(async () => [appEvent]) });
    renderWithProviders(<Planner now={() => NOW} />, { api });
    await waitFor(() => expect(screen.getByText('Coffee')).toBeInTheDocument());
    expect(screen.queryByTestId('event-drawer')).toBeNull();
    const tile = screen.getAllByTestId('event-block').find((b) => b.textContent?.includes('Coffee'))!;
    fireEvent.pointerDown(tile, { clientX: 40, clientY: 80, pointerId: 1 });
    fireEvent.pointerUp(tile, { clientX: 40, clientY: 80, pointerId: 1 });
    // md+: the click selects; the detail card's Open event opens the drawer.
    expect(screen.queryByTestId('event-drawer')).toBeNull();
    fireEvent.click(within(screen.getByTestId('block-detail-card')).getByRole('button', { name: 'Open event' }));
    expect(screen.getByTestId('event-drawer')).toBeInTheDocument();
    expect(screen.getByTestId('event-title')).toHaveValue('Coffee');
    expect(screen.getByTestId('event-start')).toHaveValue('2026-01-07T15:00'); // TZ=UTC settings default
  });

  it('saving a time edit from the event drawer PATCHes the new start and closes the drawer', async () => {
    // Regression: the drawer is keyed on the event's times, and the update mutation patches the
    // cached event optimistically — so closing on the mutation's onSuccess never fired (the key
    // change unmounted the drawer, and its mutation observer, first). Save closes synchronously.
    const appEvent: CalendarEvent = {
      id: 'e9', userId: 'u1', title: 'Coffee',
      startsAt: '2026-01-07T15:00:00.000Z', endsAt: '2026-01-07T15:30:00.000Z',
      googleCalendarId: null, googleEventId: null, source: 'app',
    };
    const updateCalendarEvent = vi.fn(async () => appEvent);
    const api = makeApi({ getCalendarEvents: vi.fn(async () => [appEvent]), updateCalendarEvent });
    renderWithProviders(<Planner now={() => NOW} />, { api });
    await waitFor(() => expect(screen.getByText('Coffee')).toBeInTheDocument());
    const tile = screen.getAllByTestId('event-block').find((b) => b.textContent?.includes('Coffee'))!;
    fireEvent.pointerDown(tile, { clientX: 40, clientY: 80, pointerId: 1 });
    fireEvent.pointerUp(tile, { clientX: 40, clientY: 80, pointerId: 1 });
    fireEvent.click(screen.getByTestId('detail-open'));
    // pull the start earlier (the end stays 15:30, so the range stays valid and Save is enabled)
    fireEvent.change(screen.getByTestId('event-start'), { target: { value: '2026-01-07T14:00' } });
    fireEvent.click(screen.getByTestId('event-save'));
    expect(screen.queryByTestId('event-drawer')).toBeNull();
    await waitFor(() => expect(updateCalendarEvent).toHaveBeenCalledWith('e9', { startsAt: '2026-01-07T14:00:00.000Z' }));
  });

  it('renders the schedule range query for the settings timezone', async () => {
    // with NY zone, today's column start is NY midnight (04:00Z in EDT; but NOW is Jan, so EST UTC-5 → 05:00Z)
    const getSchedule = vi.fn(async () => blocks);
    const api = makeApi({ getSchedule, getSettings: async () => ({ id:'s', userId:'u1', timezone:'America/New_York', workingHours:[], horizonDays:14, defaultMinChunkMs:1, defaultMaxChunkMs:1, meetingBufferMs:0, taskBufferMs:0, createdAt:'', updatedAt:'' } as never) });
    // Fake timers (see settle): the settings answer, the re-anchored render and its fetch play out in order.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      renderWithProviders(<Planner now={() => NOW} />, { api });
      await settle();
      // The planner re-anchored once the settings landed: the NY-zone from must be 05:00Z (EST UTC-5)
      const calls = getSchedule.mock.calls as unknown[][];
      expect(calls.some((c) => c[0] === '2026-01-07T05:00:00.000Z')).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  describe('the first scroll to now, when the settings land after the grid is up', () => {
    // The tests' browser zone is UTC, so the grid first opens at 12:00; the user's zone reads 07:00.
    async function openThenSettings(settings: { timezone: string; dayStartMinute: number }, meanwhile?: (scroller: HTMLElement) => void) {
      let land!: () => void;
      const getSettings = () => new Promise<never>((resolve) => { land = () => resolve(settings as never); });
      renderWithProviders(<Planner now={() => NOW} />, { api: makeApi({ getSettings }) });
      const scroller = screen.getByTestId('hours-scroll');
      expect(scroller.scrollTop).toBe(12 * 60 - 64);
      meanwhile?.(scroller);
      await act(async () => land());
      await waitFor(() => expect(screen.getByTestId('hour-gutter').textContent).toMatch(settings.dayStartMinute === 180 ? /^3 AM/ : /^12 AM/));
      await waitFor(() => expect(screen.getByTestId('now-line').style.top).not.toBe('50%'));
      return scroller;
    }

    it.each([
      ['midnight', 0, 7 * 60 - 64],
      ['a 03:00 day start', 180, 4 * 60 - 64],
    ])('follows settings.timezone (%s)', async (_label, dayStartMinute, top) => {
      expect((await openThenSettings({ timezone: 'America/New_York', dayStartMinute })).scrollTop).toBe(top);
    });

    it('follows a 03:00 day start when the zone was right all along', async () => {
      expect((await openThenSettings({ timezone: 'UTC', dayStartMinute: 180 })).scrollTop).toBe(9 * 60 - 64);
    });

    it('stays where the user has already scrolled to', async () => {
      const scroller = await openThenSettings({ timezone: 'America/New_York', dayStartMinute: 0 }, (el) => { el.scrollTop = 1000; });
      expect(scroller.scrollTop).toBe(1000);
    });
  });

  it('anchors the planner to the configured day start (01:30 sits on the previous date column)', async () => {
    const LATE = Date.parse('2026-01-07T01:30:00.000Z');
    const getSchedule = vi.fn(async () => [] as ScheduledBlock[]);
    const api = makeApi({
      getSchedule,
      getCalendarEvents: vi.fn(async () => [] as CalendarEvent[]),
      getSettings: async () => ({ id: 's', userId: 'u1', timezone: 'UTC', workingHours: [], horizonDays: 14, defaultMinChunkMs: 1, defaultMaxChunkMs: 1, meetingBufferMs: 0, taskBufferMs: 0, dayStartMinute: 180, createdAt: '', updatedAt: '' } as never),
    });
    // Fake timers (see settle): the settings answer, the re-anchored render and its fetch play out
    // in order. With real time they could take longer than waitFor's 1 s on a loaded machine.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      renderWithProviders(<Planner now={() => LATE} />, { api });
      await settle();
      const calls = getSchedule.mock.calls as unknown[][];
      expect(calls.some((c) => c[0] === '2026-01-06T03:00:00.000Z' && c[1] === '2026-01-13T03:00:00.000Z')).toBe(true);
      // the first column is Jan 6 (yesterday's date) and it is "today" at 01:30
      expect(screen.getByTestId('day-header-0').dataset.today).toBe('true');
      expect(screen.getByTestId('day-header-0').textContent).toMatch(/6/);
      // and the hour gutter starts at the day-start hour
      expect(screen.getByTestId('hour-gutter').textContent!.startsWith('3 AM')).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('warns above the grid about what could not be scheduled, naming tasks and habits', async () => {
    const habit: Habit = {
      id: 'h1', userId: 'u1', title: 'Run', priority: 2, chunkMs: 1_800_000, perPeriod: 4,
      periodType: 'week', preferredStartMinute: null, preferredEndMinute: null, eligibleDays: [1, 3, 5],
      status: 'active', createdAt: '', updatedAt: '',
    };
    const api = makeApi({
      listHabits: vi.fn(async () => [habit]),
      getSchedulePreview: vi.fn(async (): Promise<SchedulePreview> => ({
        blocks: [],
        unscheduled: [
          { sourceType: 'task', sourceId: 't9', title: 'Tax filing', reason: 'no free time before due', remainingMs: 3_600_000 },
          { sourceType: 'habit', sourceId: 'h1', title: 'Run', reason: 'could not place all habit occurrences in free time', remainingMs: 3_600_000 },
        ],
      })),
    });
    renderWithProviders(<Planner now={() => NOW} />, { api });
    const card = await screen.findByTestId('unscheduled-warning');
    await waitFor(() => expect(within(card).getByTestId('unscheduled-count')).toHaveTextContent('2'));
    expect(card).toHaveTextContent("Couldn't schedule everything");
    const chips = within(card).getAllByTestId('unscheduled-chip');
    expect(chips.map((c) => c.textContent)).toEqual(['Tax filing1h left', 'Run2 missed']); // 1h remaining / 30m chunk
  });

  it('shows the "everything fits" state when the preview schedules everything', async () => {
    const api = makeApi({ getSchedulePreview: vi.fn(async (): Promise<SchedulePreview> => ({ blocks: [], unscheduled: [] })) });
    renderWithProviders(<Planner now={() => NOW} />, { api });
    await waitFor(() => expect(within(screen.getByTestId('block-layer')).getByText('Write spec')).toBeInTheDocument());
    const card = screen.getByTestId('unscheduled-warning');
    expect(within(card).getByTestId('unscheduled-count')).toHaveTextContent('0');
    expect(card).toHaveTextContent(/Everything fits/);
    expect(within(card).queryByTestId('unscheduled-chip')).toBeNull();
    // Re-plan keeps its home in the card.
    expect(within(card).getByTestId('replan-button')).toBeInTheDocument();
  });

  it('shows the Next-up card with Start for the next task block', async () => {
    const startBlock = vi.fn(async () => ({} as never));
    const api = makeApi({ startBlock });
    renderWithProviders(<Planner now={() => NOW} />, { api });
    const card = await screen.findByTestId('next-up-card');
    await waitFor(() => expect(within(card).getByTestId('next-task')).toHaveTextContent('Write spec'));
    fireEvent.click(within(card).getByTestId('next-task-start'));
    await waitFor(() => expect(startBlock).toHaveBeenCalledWith('b1'));
  });

  it('keeps the Next-up card when the task panel is hidden', async () => {
    renderWithProviders(<Planner now={() => NOW} />, { api: makeApi() });
    await waitFor(() => expect(screen.getByTestId('planner-task-panel')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('panel-hide'));
    expect(screen.getByTestId('next-up-card')).toBeInTheDocument();
  });

  it('+N more on the summary card brings the hidden task panel back on All tasks', async () => {
    const many: SchedulePreview = { blocks: [], unscheduled: ['a', 'b', 'c', 'd'].map((id) => ({ sourceType: 'task' as const, sourceId: id, title: id, reason: 'x', remainingMs: 3_600_000 })) };
    renderWithProviders(<Planner now={() => NOW} />, { api: makeApi({ getSchedulePreview: vi.fn(async () => many) }) });
    await waitFor(() => expect(screen.getByTestId('planner-task-panel')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('panel-hide'));
    fireEvent.click(await screen.findByTestId('unscheduled-more'));
    expect(screen.getByTestId('planner-task-panel')).toBeInTheDocument();
    // …switched to All tasks, where every at-risk task carries its warning.
    expect(screen.getByRole('tab', { name: 'All tasks' })).toHaveAttribute('aria-selected', 'true');
  });

  it('task block is tinted when its category has a color', async () => {
    // blocks[0] has taskId:'t1'; task has categoryId:'cat-1'; category has color:'#5b62e3'
    const task: Task = {
      id: 't1', userId: 'u1', title: 'Write spec', priority: 2, sortOrder: 0,
      durationMs: 3_600_000, dueBy: '2026-01-10T17:00:00.000Z', minChunkMs: 1, maxChunkMs: 1,
      categoryId: 'cat-1', status: 'pending', completedAt: null, createdAt: '', updatedAt: '',
    };
    const category: Category = { id: 'cat-1', userId: 'u1', name: 'Deep Work', windows: null, color: '#5b62e3', isDefault: false };
    const api = fakeApiClient({
      getSchedule: vi.fn(async () => blocks),
      getCalendarEvents: vi.fn(async () => events),
      getSchedulePreview: vi.fn(async () => preview),
      replan: vi.fn(async () => ({ created: 0, updated: 0, deleted: 0, pinned: 0, removed: 0 })),
      updateScheduledBlock: vi.fn(async () => blocks[0]!),
      listTasks: vi.fn(async () => [task]),
      listCategories: vi.fn(async () => [category]),
      listHabits: vi.fn(async () => [] as Habit[]),
    } as never);
    renderWithProviders(<Planner now={() => NOW} />, { api });
    // 'Write spec' now also shows in the task panel, so wait on the block instead of getByText
    await waitFor(() => expect(screen.getAllByTestId('event-block').length).toBeGreaterThan(0));
    const taskBlock = screen.getAllByTestId('event-block').find(
      (b) => b.getAttribute('data-kind') === 'task',
    )!;
    // Movable task → borderColor tinted
    expect(taskBlock.style.borderColor).toBe('rgb(91, 98, 227)');
  });

  it('tells screen readers the truth about the drag surface', async () => {
    renderWithProviders(<Planner now={() => NOW} />, { api: makeApi() });
    await waitFor(() => expect(screen.getByTestId('day-col-0')).toBeInTheDocument());
    // dnd-kit renders its instructions into a visually hidden node; the stock text tells the
    // user to press the space bar, and this surface has no KeyboardSensor.
    expect(screen.getByText(/pointer or touch only/i)).toBeInTheDocument();
    expect(screen.queryByText(/press the space bar/i)).toBeNull();
  });

  it('re-seeds the edit drawer when another task is edited while it stays mounted', async () => {
    // Keyboard activation of another card's Edit (a click with no pointerdown) never trips the
    // drawer's outside-dismiss, so the drawer stays mounted while the edited task changes.
    const mk = (id: string, title: string, dueBy: string): Task => ({
      id, userId: 'u1', title, priority: 2, sortOrder: 0, durationMs: 3_600_000, dueBy,
      minChunkMs: 1_800_000, maxChunkMs: 3_600_000, categoryId: null, status: 'pending',
      completedAt: null, createdAt: '', updatedAt: '',
    });
    const updateTask = vi.fn(async () => mk('b', 'B task', '2026-01-12T15:00:00.000Z'));
    const api = makeApi({
      getSchedule: vi.fn(async () => [] as ScheduledBlock[]),
      listTasks: vi.fn(async () => [mk('a', 'A task', '2026-01-10T17:00:00.000Z'), mk('b', 'B task', '2026-01-12T15:00:00.000Z')]),
      updateTask,
    });
    renderWithProviders(<Planner now={() => NOW} />, { api });
    await waitFor(() => expect(screen.getByRole('button', { name: 'Edit A task' })).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Edit A task' }));
    expect(within(screen.getByTestId('task-drawer')).getByDisplayValue('A task')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Edit B task' }));
    const drawer = screen.getByTestId('task-drawer');
    expect(within(drawer).getByDisplayValue('B task')).toBeInTheDocument();
    fireEvent.click(within(drawer).getByTestId('save'));
    await waitFor(() => expect(updateTask).toHaveBeenCalledWith('b', expect.objectContaining({
      title: 'B task', dueBy: '2026-01-12T15:00:00.000Z',
    })));
  });
});

describe('Planner block selection', () => {
  beforeEach(() => { localStorage.removeItem('nr.plannerPanelHidden'); });
  const task: Task = {
    id: 't1', userId: 'u1', title: 'Write spec', priority: 2, sortOrder: 0,
    durationMs: 3_600_000, dueBy: '2026-01-10T17:00:00.000Z', minChunkMs: 1, maxChunkMs: 1,
    categoryId: null, status: 'pending', completedAt: null, createdAt: '', updatedAt: '',
  };
  const tileOf = (title: string) => within(screen.getByTestId('block-layer')).getAllByTestId('event-block').find((b) => b.textContent?.includes(title))!;
  const tap = (el: HTMLElement) => {
    fireEvent.pointerDown(el, { clientX: 40, clientY: 80, pointerId: 1 });
    fireEvent.pointerUp(el, { clientX: 40, clientY: 80, pointerId: 1 });
  };

  it('click selects a task block → detail card; Open task opens the TaskDrawer', async () => {
    renderWithProviders(<Planner now={() => NOW} />, { api: makeApi({ listTasks: vi.fn(async () => [task]) }) });
    await waitFor(() => expect(tileOf('Write spec')).toBeTruthy());
    tap(tileOf('Write spec'));
    const card = screen.getByTestId('block-detail-card');
    expect(tileOf('Write spec')).toHaveAttribute('data-selected', 'true');
    expect(within(card).getByRole('heading', { name: 'Write spec' })).toBeInTheDocument();
    expect(within(card).getByTestId('detail-chip')).toHaveTextContent('Task · Auto-scheduled');
    expect(within(card).getByTestId('detail-time')).toHaveTextContent('1:00 PM – 2:00 PM');
    expect(within(card).getByTestId('detail-duration')).toHaveTextContent('1h');
    expect(within(card).getByTestId('detail-task-extras')).toHaveTextContent('High priority');
    fireEvent.click(within(card).getByRole('button', { name: 'Open task' }));
    expect(screen.getByTestId('task-drawer')).toBeInTheDocument();
  });

  it('✕ closes the card and deselects', async () => {
    renderWithProviders(<Planner now={() => NOW} />, { api: makeApi() });
    await waitFor(() => expect(tileOf('Write spec')).toBeTruthy());
    tap(tileOf('Write spec'));
    fireEvent.click(screen.getByRole('button', { name: 'Close details' }));
    expect(screen.queryByTestId('block-detail-card')).toBeNull();
    expect(tileOf('Write spec')).toHaveAttribute('data-selected', 'false');
  });

  it('Escape closes the card', async () => {
    renderWithProviders(<Planner now={() => NOW} />, { api: makeApi() });
    await waitFor(() => expect(tileOf('Write spec')).toBeTruthy());
    tap(tileOf('Write spec'));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByTestId('block-detail-card')).toBeNull();
  });

  it('a drag does not select', async () => {
    renderWithProviders(<Planner now={() => NOW} />, { api: makeApi() });
    await waitFor(() => expect(tileOf('Write spec')).toBeTruthy());
    const tile = tileOf('Write spec');
    fireEvent.pointerDown(tile, { clientX: 40, clientY: 80, pointerId: 1 });
    fireEvent.pointerMove(tile, { clientX: 40, clientY: 200, pointerId: 1 });
    fireEvent.pointerUp(tile, { clientX: 40, clientY: 200, pointerId: 1 });
    expect(screen.queryByTestId('block-detail-card')).toBeNull();
  });

  // Its tile's × deletes it, and on touch the tile has no × (2026-12-19): the card must offer it.
  it('a Google meeting card has no Open / Unpin, and its Delete deletes the event', async () => {
    const deleteCalendarEvent = vi.fn(async () => undefined);
    renderWithProviders(<Planner now={() => NOW} />, { api: makeApi({ deleteCalendarEvent }) });
    await waitFor(() => expect(tileOf('Standup')).toBeTruthy());
    fireEvent.click(within(tileOf('Standup')).getByTestId('block-body'), { detail: 1 });
    const card = screen.getByTestId('block-detail-card');
    expect(within(card).getByTestId('detail-chip')).toHaveTextContent('Meeting · Locked');
    expect(within(card).queryByTestId('detail-open')).toBeNull();
    expect(within(card).queryByTestId('detail-unpin')).toBeNull();
    expect(card).toHaveTextContent('Synced from Google Calendar');
    // Irreversible, and it may cancel the meeting for the other attendees: it asks first.
    expect(within(card).getByTestId('detail-delete')).toHaveTextContent('Delete from Google Calendar');
    fireEvent.click(within(card).getByTestId('detail-delete'));
    const dialog = screen.getByRole('alertdialog');
    expect(dialog).toHaveTextContent('Standup');
    expect(dialog).toHaveTextContent(/other attendees/i);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    expect(deleteCalendarEvent).not.toHaveBeenCalled();
    expect(screen.getByTestId('block-detail-card')).toBeInTheDocument();
    fireEvent.click(within(card).getByTestId('detail-delete'));
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Delete from Google Calendar' }));
    expect(screen.queryByTestId('block-detail-card')).toBeNull();
    await waitFor(() => expect(deleteCalendarEvent).toHaveBeenCalledWith('e1'));
  });

  it("a Google meeting tile's hover × asks the same confirmation", async () => {
    const deleteCalendarEvent = vi.fn(async () => undefined);
    renderWithProviders(<Planner now={() => NOW} />, { api: makeApi({ deleteCalendarEvent }) });
    await waitFor(() => expect(tileOf('Standup')).toBeTruthy());
    fireEvent.click(within(tileOf('Standup')).getByRole('button', { name: /delete event/i, hidden: true }));
    expect(deleteCalendarEvent).not.toHaveBeenCalled();
    fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Delete from Google Calendar' }));
    await waitFor(() => expect(deleteCalendarEvent).toHaveBeenCalledWith('e1'));
  });

  it("an app event's tile × still deletes at once (nothing on Google to cancel for others)", async () => {
    const deleteCalendarEvent = vi.fn(async () => undefined);
    const appEvent: CalendarEvent = { ...events[0]!, id: 'e9', title: 'Coffee', source: 'app', googleCalendarId: null, googleEventId: null };
    renderWithProviders(<Planner now={() => NOW} />, { api: makeApi({ deleteCalendarEvent, getCalendarEvents: vi.fn(async () => [appEvent]) }) });
    await waitFor(() => expect(tileOf('Coffee')).toBeTruthy());
    fireEvent.click(within(tileOf('Coffee')).getByRole('button', { name: /delete event/i, hidden: true }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
    await waitFor(() => expect(deleteCalendarEvent).toHaveBeenCalledWith('e9'));
  });

  // M1: a selection made at md+ must not pop up as a sheet when the layout turns compact while a
  // drawer is open (a tablet rotated to portrait): two stacked sheets.
  it('turning compact with a drawer open clears the selection, so no card sheet stacks under the drawer', async () => {
    const mm = installMatchMedia({ '(max-width: 767.98px)': false });
    try {
      renderWithProviders(<Planner now={() => NOW} />, { api: makeApi({ listTasks: vi.fn(async () => [task]) }) });
      await waitFor(() => expect(tileOf('Write spec')).toBeTruthy());
      tap(tileOf('Write spec'));
      fireEvent.click(within(screen.getByTestId('block-detail-card')).getByRole('button', { name: 'Open task' }));
      expect(screen.getByTestId('task-drawer')).toBeInTheDocument();
      act(() => { mm.set('(max-width: 767.98px)', true); });
      expect(screen.queryByRole('dialog', { name: 'Block details' })).toBeNull();
      const drawer = screen.getByRole('dialog', { name: 'Edit task' });
      // The card sheet never mounted under the drawer, so it never took focus out of it.
      await waitFor(() => expect(drawer.contains(document.activeElement)).toBe(true));
    } finally {
      mm.restore();
    }
  });

  it('Delete on the card deletes the block and closes the card', async () => {
    const deleteScheduledBlock = vi.fn(async () => undefined);
    renderWithProviders(<Planner now={() => NOW} />, { api: makeApi({ deleteScheduledBlock }) });
    await waitFor(() => expect(tileOf('Write spec')).toBeTruthy());
    tap(tileOf('Write spec'));
    fireEvent.click(screen.getByTestId('detail-delete'));
    expect(screen.queryByTestId('block-detail-card')).toBeNull();
    await waitFor(() => expect(deleteScheduledBlock).toHaveBeenCalledWith('b1'));
  });

  describe('a PAST task block: × means "Remove from record", after a confirmation (decision 2026-11-30)', () => {
    const past = [{ ...blocks[0]!, startsAt: '2026-01-07T09:00:00.000Z', endsAt: '2026-01-07T10:00:00.000Z' }];

    it('the card says "Remove from record"; Cancel removes nothing, the confirm removes the block', async () => {
      const deleteScheduledBlock = vi.fn(async () => undefined);
      renderWithProviders(<Planner now={() => NOW} />, { api: makeApi({ getSchedule: vi.fn(async () => past), deleteScheduledBlock }) });
      await waitFor(() => expect(tileOf('Write spec')).toBeTruthy());
      tap(tileOf('Write spec'));
      fireEvent.click(screen.getByTestId('detail-delete'));
      expect(screen.getByTestId('detail-delete')).toBeTruthy(); // nothing happened yet: the card stays
      const dialog = screen.getByRole('alertdialog');
      expect(dialog).toHaveTextContent('Remove from record');
      fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
      expect(screen.queryByRole('alertdialog')).toBeNull();
      expect(deleteScheduledBlock).not.toHaveBeenCalled();
      fireEvent.click(screen.getByTestId('detail-delete'));
      fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Remove from record' }));
      await waitFor(() => expect(deleteScheduledBlock).toHaveBeenCalledWith('b1'));
      expect(screen.queryByTestId('block-detail-card')).toBeNull();
    });

    it('focus: Cancel returns to the opener; after the removal (the opener is gone with the card) focus lands on the planner grid, never <body>', async () => {
      const deleteScheduledBlock = vi.fn(async () => undefined);
      renderWithProviders(<Planner now={() => NOW} />, { api: makeApi({ getSchedule: vi.fn(async () => past), deleteScheduledBlock }) });
      await waitFor(() => expect(tileOf('Write spec')).toBeTruthy());
      tap(tileOf('Write spec'));
      const opener = screen.getByTestId('detail-delete');
      opener.focus();
      fireEvent.click(opener);
      fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Cancel' }));
      expect(document.activeElement).toBe(opener);
      opener.focus();
      fireEvent.click(opener);
      fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Remove from record' }));
      await waitFor(() => expect(deleteScheduledBlock).toHaveBeenCalledWith('b1'));
      await waitFor(() => expect(document.activeElement).toBe(screen.getByTestId('planner-grid-pane')));
    });

    it.each([
      ['its end still ahead', '2026-01-07T11:50:00.000Z', '2026-01-07T12:05:00.000Z'],
      ['its snapped start still ahead too', '2026-01-07T12:05:00.000Z', '2026-01-07T12:20:00.000Z'],
      ['its end passed', '2026-01-07T11:30:00.000Z', '2026-01-07T11:56:00.000Z'],
    ])('a stopped block, %s: not running, no Stop, and × / Delete is "Remove from record" with the same confirmation', async (_label, startsAt, endsAt) => {
      const stopped = { ...blocks[0]!, startsAt, endsAt, startedAt: '2026-01-07T11:52:00.000Z', stoppedAt: '2026-01-07T11:55:00.000Z', pinned: true };
      const deleteScheduledBlock = vi.fn(async () => undefined);
      renderWithProviders(<Planner now={() => NOW} />, { api: makeApi({ getSchedule: vi.fn(async () => [stopped]), deleteScheduledBlock }) });
      await waitFor(() => expect(tileOf('Write spec')).toBeTruthy());
      expect(tileOf('Write spec')).not.toHaveAttribute('data-running');
      expect(within(tileOf('Write spec')!).getByRole('button', { name: /delete block/i, hidden: true })).toBeTruthy();
      tap(tileOf('Write spec'));
      expect(screen.queryByTestId('detail-stop')).toBeNull();
      expect(screen.queryByTestId('detail-unpin')).toBeNull();
      expect(screen.getByTestId('detail-chip')).toHaveTextContent('Task · Stopped');
      expect(screen.getByTestId('detail-delete')).toHaveTextContent('Remove from record');
      fireEvent.click(screen.getByTestId('detail-delete'));
      expect(deleteScheduledBlock).not.toHaveBeenCalled();
      fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Remove from record' }));
      await waitFor(() => expect(deleteScheduledBlock).toHaveBeenCalledWith('b1'));
    });

    it('the tile × asks the same confirmation', async () => {
      const deleteScheduledBlock = vi.fn(async () => undefined);
      renderWithProviders(<Planner now={() => NOW} />, { api: makeApi({ getSchedule: vi.fn(async () => past), deleteScheduledBlock }) });
      await waitFor(() => expect(tileOf('Write spec')).toBeTruthy());
      fireEvent.click(within(tileOf('Write spec')!).getByRole('button', { name: /delete block/i, hidden: true }));
      fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Remove from record' }));
      await waitFor(() => expect(deleteScheduledBlock).toHaveBeenCalledWith('b1'));
    });

    it('a PAST habit block is deleted at once, with no confirmation (habits are not part of "remove from record")', async () => {
      const deleteScheduledBlock = vi.fn(async () => undefined);
      const pastHabit = [{ ...past[0]!, taskId: null, habitId: 'h1', engineKey: 'habit:h1:0', title: 'Morning walk' }];
      renderWithProviders(<Planner now={() => NOW} />, { api: makeApi({ getSchedule: vi.fn(async () => pastHabit), deleteScheduledBlock }) });
      await waitFor(() => expect(tileOf('Morning walk')).toBeTruthy());
      fireEvent.click(within(tileOf('Morning walk')!).getByRole('button', { name: /delete block/i, hidden: true }));
      expect(screen.queryByRole('alertdialog')).toBeNull();
      await waitFor(() => expect(deleteScheduledBlock).toHaveBeenCalledWith('b1'));
    });

    it('a FUTURE block: × means "Not here" — no confirmation, removed, toast "Moved elsewhere" with Undo (2026-12-01)', async () => {
      const deleteScheduledBlock = vi.fn(async () => undefined);
      const undoNotHere = vi.fn(async () => undefined);
      renderWithProviders(<ToastProvider><Planner now={() => NOW} /></ToastProvider>, { api: makeApi({ deleteScheduledBlock, undoNotHere }) });
      await waitFor(() => expect(tileOf('Write spec')).toBeTruthy());
      fireEvent.click(within(tileOf('Write spec')!).getByRole('button', { name: /not here/i, hidden: true }));
      expect(screen.queryByRole('alertdialog')).toBeNull();
      await waitFor(() => expect(deleteScheduledBlock).toHaveBeenCalledWith('b1'));
      const toast = await screen.findByTestId('toast');
      expect(toast).toHaveTextContent('Moved elsewhere');
      fireEvent.click(within(toast).getByRole('button', { name: 'Undo' }));
      await waitFor(() => expect(undoNotHere).toHaveBeenCalledWith('b1'));
    });

    it('a FUTURE habit occurrence: × also shows "Moved elsewhere" with Undo', async () => {
      const deleteScheduledBlock = vi.fn(async () => undefined);
      const undoNotHere = vi.fn(async () => undefined);
      const habitBlock = [{ ...blocks[0]!, taskId: null, habitId: 'h1', engineKey: 'habit:h1:x', title: 'Morning walk' }];
      renderWithProviders(<ToastProvider><Planner now={() => NOW} /></ToastProvider>, { api: makeApi({ getSchedule: vi.fn(async () => habitBlock), deleteScheduledBlock, undoNotHere }) });
      await waitFor(() => expect(tileOf('Morning walk')).toBeTruthy());
      fireEvent.click(within(tileOf('Morning walk')!).getByRole('button', { name: /not here/i, hidden: true }));
      const toast = await screen.findByTestId('toast');
      expect(toast).toHaveTextContent('Moved elsewhere');
      fireEvent.click(within(toast).getByRole('button', { name: 'Undo' }));
      await waitFor(() => expect(undoNotHere).toHaveBeenCalledWith('b1'));
    });

    it('a failed Undo says so (404, 500 or no answer): "Couldn\'t put it back in the plan"', async () => {
      const deleteScheduledBlock = vi.fn(async () => undefined);
      const undoNotHere = vi.fn(async () => { throw new ApiError(404, 'not_found', 'NotHereSlot b1 not found'); });
      renderWithProviders(<ToastProvider><Planner now={() => NOW} /></ToastProvider>, { api: makeApi({ deleteScheduledBlock, undoNotHere }) });
      await waitFor(() => expect(tileOf('Write spec')).toBeTruthy());
      fireEvent.click(within(tileOf('Write spec')!).getByRole('button', { name: /not here/i, hidden: true }));
      fireEvent.click(within(await screen.findByTestId('toast')).getByRole('button', { name: 'Undo' }));
      await waitFor(() => expect(screen.getByTestId('toast')).toHaveTextContent("Couldn't put it back in the plan"));
      expect(screen.getByTestId('toast')).toHaveAttribute('data-icon', 'warning');
    });

    it('after the toast: × lands in "Skipped (n)" under the summary row, in settings.timezone, undoable from there (2026-12-02)', async () => {
      const skipped = { id: 'b1', taskId: 't1', habitId: null, title: 'Write spec', startsAt: '2026-01-07T13:00:00.000Z', endsAt: '2026-01-07T14:00:00.000Z', createdAt: '2026-01-07T12:00:00.000Z' };
      const getNotHere = vi.fn().mockResolvedValueOnce([]).mockResolvedValue([skipped]);
      const deleteScheduledBlock = vi.fn(async () => undefined);
      const undoNotHere = vi.fn(async () => undefined);
      const getSettings = vi.fn(async () => ({ requireStartToTrack: false, timezone: 'America/New_York', dayStartMinute: 0 }));
      const getSchedule = vi.fn(async () => blocks);
      // Fake timers (see settle): the settings answer, the re-anchored render and its fetch play out in order.
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        renderWithProviders(<ToastProvider><Planner now={() => NOW} /></ToastProvider>, { api: makeApi({ getSchedule, getNotHere, deleteScheduledBlock, undoNotHere, getSettings }) });
        await settle();
        // Settings landed: the grid re-anchors in New York (its range starts at NY midnight, 05:00Z).
        expect((getSchedule.mock.calls as unknown[][]).some((c) => c[0] === '2026-01-07T05:00:00.000Z')).toBe(true);
        expect(tileOf('Write spec')).toBeTruthy();
        expect(screen.queryByTestId('skipped-slots')).toBeNull(); // nothing skipped yet: no row
        fireEvent.click(within(tileOf('Write spec')!).getByRole('button', { name: /not here/i, hidden: true }));
        await settle();
        const toggle = screen.getByRole('button', { name: 'Skipped (1)' });
        expect(screen.getByTestId('planner-summary').nextElementSibling).toBe(screen.getByTestId('skipped-slots'));
        fireEvent.click(toggle);
        fireEvent.click(screen.getByRole('button', { name: 'Undo: Write spec, Wed, Jan 7 · 8:00 AM – 9:00 AM' }));
        await settle();
        expect(undoNotHere).toHaveBeenCalledWith('b1');
      } finally {
        vi.useRealTimers();
      }
    });

    it('the card of a FUTURE block offers "Not here"', async () => {
      const deleteScheduledBlock = vi.fn(async () => undefined);
      renderWithProviders(<Planner now={() => NOW} />, { api: makeApi({ deleteScheduledBlock }) });
      await waitFor(() => expect(tileOf('Write spec')).toBeTruthy());
      tap(tileOf('Write spec'));
      expect(screen.getByTestId('detail-delete')).toHaveTextContent('Not here');
      fireEvent.click(screen.getByTestId('detail-delete'));
      expect(screen.queryByRole('alertdialog')).toBeNull();
      await waitFor(() => expect(deleteScheduledBlock).toHaveBeenCalledWith('b1'));
    });
  });

  it('a Started block\'s card offers no Unpin (decision 2026-11-30)', async () => {
    const startedEnded = [{ ...blocks[0]!, pinned: true, startedAt: '2026-01-07T09:00:00.000Z', startsAt: '2026-01-07T09:00:00.000Z', endsAt: '2026-01-07T10:00:00.000Z' }];
    renderWithProviders(<Planner now={() => NOW} />, { api: makeApi({ getSchedule: vi.fn(async () => startedEnded) }) });
    await waitFor(() => expect(tileOf('Write spec')).toBeTruthy());
    tap(tileOf('Write spec'));
    expect(screen.queryByTestId('detail-unpin')).toBeNull();
    expect(screen.getByTestId('detail-delete')).toHaveTextContent('Remove from record');
  });

  it('Unpin on a pinned block\'s card unpins it', async () => {
    const pinned = [{ ...blocks[0]!, pinned: true }];
    const updateScheduledBlock = vi.fn(async () => pinned[0]!);
    renderWithProviders(<Planner now={() => NOW} />, { api: makeApi({ getSchedule: vi.fn(async () => pinned), updateScheduledBlock }) });
    await waitFor(() => expect(tileOf('Write spec')).toBeTruthy());
    tap(tileOf('Write spec'));
    expect(screen.getByTestId('detail-chip')).toHaveTextContent('Task · Pinned');
    fireEvent.click(screen.getByTestId('detail-unpin'));
    await waitFor(() => expect(updateScheduledBlock).toHaveBeenCalledWith('b1', { pinned: false }));
  });

  it('with the panel hidden the card still shows (floating over the grid)', async () => {
    renderWithProviders(<Planner now={() => NOW} />, { api: makeApi() });
    await waitFor(() => expect(tileOf('Write spec')).toBeTruthy());
    fireEvent.click(screen.getByTestId('panel-hide'));
    tap(tileOf('Write spec'));
    expect(screen.getByTestId('block-detail-card')).toBeInTheDocument();
    expect(screen.queryByTestId('planner-task-panel')).toBeNull();
  });
});

describe('Planner Re-plan drop-in', () => {
  const b2: ScheduledBlock = { id: 'b2', userId: 'u1', title: 'Tax filing', startsAt: '2026-01-08T09:00:00.000Z', endsAt: '2026-01-08T10:00:00.000Z', taskId: 't9', habitId: null, pinned: false, engineKey: 'task:t9:0' };
  const b3: ScheduledBlock = { ...b2, id: 'b3', title: 'Later one', startsAt: '2026-01-09T09:00:00.000Z', endsAt: '2026-01-09T10:00:00.000Z', engineKey: 'task:t9:1' };
  const tileOf = (title: string) => within(screen.getByTestId('block-layer')).getAllByTestId('event-block').find((b) => b.textContent?.includes(title));

  function replanApi(extra: ScheduledBlock[]) {
    let replanned = false;
    const replan = vi.fn(async () => { replanned = true; return { created: extra.length, updated: 0, deleted: 0, pinned: 0, removed: 0 }; });
    const api = makeApi({ replan, getSchedule: vi.fn(async () => (replanned ? [...blocks, ...extra] : blocks)) });
    return { api, replan };
  }

  it('newly placed blocks drop in (data-new + staggered land); blocks that were there do not', async () => {
    const { api, replan } = replanApi([b3, b2]);
    // Fake timers: the flags are gone 1.18 s after the refetch lands, which a loaded machine can let
    // pass before it looks. Played out in rounds of fake time instead (see settle).
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      renderWithProviders(<Planner now={() => NOW} />, { api });
      await settle();
      expect(tileOf('Write spec')).toBeTruthy();
      fireEvent.click(screen.getByTestId('replan-button'));
      await settle(); // the replan answers and its schedule refetch lands, somewhere in these 100 ms
      expect(replan).toHaveBeenCalledTimes(1);
      expect(tileOf('Tax filing')).toHaveAttribute('data-new', 'true');
      expect(tileOf('Tax filing')!.className).toContain('animate-land');
      expect(tileOf('Tax filing')!.style.animationDelay).toBe('0ms');
      expect(tileOf('Later one')).toHaveAttribute('data-new', 'true');
      expect(tileOf('Later one')!.style.animationDelay).toBe('180ms');
      expect(tileOf('Write spec')).not.toHaveAttribute('data-new');
      expect(tileOf('Standup')).not.toHaveAttribute('data-new');
      // The flags stay while the last one is still landing (its delay + the .9 s animation)…
      await advance(DROP_STAGGER_MS + LAND_MS - 100);
      expect(tileOf('Later one')).toHaveAttribute('data-new', 'true');
      // …and clear once it has landed.
      await advance(200);
      expect(tileOf('Later one')).not.toHaveAttribute('data-new');
    } finally {
      vi.useRealTimers();
    }
  });

  it('a refetch that is not a Re-plan (here: after a drag) never drops anything in', async () => {
    let placed = false; // flipped by hand: the first load alone asks twice (the grid and the Next-up card)
    const getSchedule = vi.fn(async () => (placed ? [...blocks, b2] : blocks));
    // Fake timers (see settle): the flag would be set just after the new tile is first on screen, so
    // look once everything has settled, well before the flag would clear (1 s).
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      renderWithProviders(<Planner now={() => NOW} />, { api: makeApi({ getSchedule }) });
      await settle();
      expect(tileOf('Tax filing')).toBeUndefined();
      placed = true;
      const tile = tileOf('Write spec')!;
      fireEvent.pointerDown(tile, { clientX: 40, clientY: 80, pointerId: 1 });
      fireEvent.pointerUp(tile, { clientX: 40, clientY: 200, pointerId: 1 });
      await settle();
      expect(tileOf('Tax filing')).toBeTruthy();
      expect(tileOf('Tax filing')).not.toHaveAttribute('data-new');
    } finally {
      vi.useRealTimers();
    }
  });

  it('the button spins ("Re-planning…") for at least 600ms even when the replan is instant', async () => {
    const { api, replan } = replanApi([]);
    renderWithProviders(<Planner now={() => NOW} />, { api });
    await waitFor(() => expect(tileOf('Write spec')).toBeTruthy());
    // Fake timers from the click on: the minimum spin is a 600 ms timer, and with real time a
    // loaded machine could let it run out before waitFor saw the replan called. No waitFor below:
    // it would wait on a faked setTimeout (see settle).
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      fireEvent.click(screen.getByTestId('replan-button'));
      await settle(5); // the replan answers at once; its schedule refetch lands
      expect(replan).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('replan-button')).toHaveTextContent('Re-planning…');
      expect(screen.getByTestId('replan-button')).toBeDisabled();
      await advance(REPLAN_MIN_SPIN_MS - 50 - 1); // 1 ms short of the minimum spin
      expect(screen.getByTestId('replan-button')).toHaveTextContent('Re-planning…');
      await advance(1);
      expect(screen.getByTestId('replan-button')).toHaveTextContent(/^Re-plan$/);
    } finally {
      vi.useRealTimers();
    }
  });

  it('under reduced motion nothing drops in (the blocks simply appear)', async () => {
    const mm = installMatchMedia({ '(prefers-reduced-motion: reduce)': true });
    try {
      const { api } = replanApi([b2]);
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] }); // see settle: look once everything has settled
      renderWithProviders(<Planner now={() => NOW} />, { api });
      await settle();
      fireEvent.click(screen.getByTestId('replan-button'));
      await settle();
      expect(tileOf('Tax filing')).toBeTruthy();
      expect(tileOf('Tax filing')).not.toHaveAttribute('data-new');
    } finally {
      vi.useRealTimers();
      mm.restore();
    }
  });
});

describe('Planner entrance motion', () => {
  /** The blocks' entrance over the week's 7 columns: `animate-ev-in` (.55 s) after the last column's stagger. */
  const ENTRANCE_MS = 550 + 6 * ENTER_STAGGER_MS;
  beforeEach(() => { localStorage.removeItem('nr.plannerPanelHidden'); });
  const tileOf = (title: string) => within(screen.getByTestId('block-layer')).getAllByTestId('event-block').find((b) => b.textContent?.includes(title));

  it('blocks pop in on the first data and not after a refetch', async () => {
    const later: ScheduledBlock = { ...blocks[0]!, id: 'b2', title: 'Added since', startsAt: '2026-01-08T09:00:00.000Z', endsAt: '2026-01-08T10:00:00.000Z' };
    let changed = false;
    const getSchedule = vi.fn(async () => (changed ? [...blocks, later] : blocks));
    // Fake timers: the entrance is over 0.92 s after the blocks land, which a loaded machine can let
    // pass before it looks. Played out in rounds of fake time instead (see settle).
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      renderWithProviders(<Planner now={() => NOW} />, { api: makeApi({ getSchedule }) });
      await settle(); // the blocks land somewhere in these 100 ms
      expect(tileOf('Write spec')).toHaveAttribute('data-entering', 'true');
      await advance(ENTRANCE_MS - 100); // …so the last column's entrance is still playing here
      expect(tileOf('Write spec')).toHaveAttribute('data-entering', 'true');
      await advance(200);
      expect(tileOf('Write spec')).not.toHaveAttribute('data-entering');
      // A refetch (here: the one a drag's mutation triggers) keeps the tiles still.
      changed = true;
      const tile = tileOf('Write spec')!;
      fireEvent.pointerDown(tile, { clientX: 40, clientY: 80, pointerId: 1 });
      fireEvent.pointerUp(tile, { clientX: 40, clientY: 200, pointerId: 1 });
      await settle();
      expect(tileOf('Added since')).toBeTruthy(); // the refetch is on screen
      expect(tileOf('Write spec')).not.toHaveAttribute('data-entering');
      expect(tileOf('Added since')).not.toHaveAttribute('data-entering');
    } finally {
      vi.useRealTimers();
    }
  });

  it('tiles wait for BOTH ranged queries, then all pop in together', async () => {
    let release: (v: CalendarEvent[]) => void = () => {};
    const getCalendarEvents = vi.fn(() => new Promise<CalendarEvent[]>((r) => { release = r; }));
    const getSchedule = vi.fn(async () => blocks);
    // Fake timers: the entrance is over 0.92 s after the tiles appear (see the test above).
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      renderWithProviders(<Planner now={() => NOW} />, { api: makeApi({ getCalendarEvents, getSchedule }) });
      await settle();
      expect(getCalendarEvents).toHaveBeenCalled();
      // The schedule has landed (both the grid's ranged query and the Next-up card's unranged one).
      expect(getSchedule).toHaveBeenCalledTimes(2);
      expect(within(screen.getByTestId('next-up-card')).getByTestId('next-task')).toHaveTextContent('Write spec');
      expect(within(screen.getByTestId('block-layer')).queryAllByTestId('event-block')).toHaveLength(0);
      // Longer than the entrance itself: it must start when the tiles appear, not when the page does.
      await advance(ENTRANCE_MS + 200);
      release(events);
      await settle();
      expect(tileOf('Standup')).toHaveAttribute('data-entering', 'true');
      expect(tileOf('Write spec')).toHaveAttribute('data-entering', 'true');
    } finally {
      vi.useRealTimers();
    }
  });

  it('the glass panels rise in on mount, then drop the animation', async () => {
    // Fake timers: the classes come off 0.88 s after mount, which a loaded machine can take to render
    // the page. The time below is counted from the mount.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      renderWithProviders(<Planner now={() => NOW} />, { api: makeApi() });
      await settle();
      expect(screen.getByTestId('unscheduled-warning').className).toContain('animate-rise');
      expect(screen.getByTestId('planner-grid-pane').className).toContain('animate-rise [animation-delay:120ms]');
      expect(screen.getByTestId('planner-side-column').className).toContain('animate-rise [animation-delay:180ms]');
      await advance(680); // 0.78 s: the last panel's .6 s rise, 180 ms late, ends only now
      expect(screen.getByTestId('planner-side-column').className).toContain('animate-rise');
      await advance(200);
      for (const id of ['unscheduled-warning', 'planner-grid-pane', 'planner-side-column']) expect(screen.getByTestId(id).className).not.toContain('animate-rise');
    } finally {
      vi.useRealTimers();
    }
  });

  it('under reduced motion nothing rises or pops in', async () => {
    const mm = installMatchMedia({ '(prefers-reduced-motion: reduce)': true });
    try {
      // Fake timers (see settle): both animations take themselves off within a second, so with real
      // time a slow machine would find nothing even if they had played.
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      renderWithProviders(<Planner now={() => NOW} />, { api: makeApi() });
      await settle();
      expect(tileOf('Write spec')).toBeTruthy();
      expect(tileOf('Write spec')).not.toHaveAttribute('data-entering');
      expect(screen.getByTestId('planner-grid-pane').className).not.toContain('animate-rise');
    } finally {
      vi.useRealTimers();
      mm.restore();
    }
  });
});

describe('Planner filters', () => {
  beforeEach(() => { localStorage.removeItem('nr.plannerFilters'); localStorage.removeItem('nr.plannerPanelHidden'); });
  const tileOf = (title: string) => within(screen.getByTestId('block-layer')).getAllByTestId('event-block').find((b) => b.textContent?.includes(title))!;

  it('Meetings hides the calendar events, persists, and drops a selection it hides', async () => {
    renderWithProviders(<Planner now={() => NOW} />, { api: makeApi() });
    await waitFor(() => expect(tileOf('Standup')).toBeTruthy());
    fireEvent.click(within(tileOf('Standup')).getByTestId('block-body'), { detail: 1 });
    expect(screen.getByTestId('block-detail-card')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Meetings' }));
    expect(tileOf('Standup')).toHaveAttribute('data-hidden', 'true');
    expect(tileOf('Write spec')).not.toHaveAttribute('data-hidden');
    await waitFor(() => expect(screen.queryByTestId('block-detail-card')).toBeNull());
    expect(JSON.parse(localStorage.getItem('nr.plannerFilters')!)).toEqual({ meetings: false, movable: true });
  });

  it('starts from the saved filters', async () => {
    localStorage.setItem('nr.plannerFilters', '{"meetings":true,"movable":false}');
    renderWithProviders(<Planner now={() => NOW} />, { api: makeApi() });
    await waitFor(() => expect(tileOf('Write spec')).toHaveAttribute('data-hidden', 'true'));
    expect(screen.getByRole('button', { name: 'Movable' })).toHaveAttribute('aria-pressed', 'false');
  });
});

describe('Planner compact layout', () => {
  let mm: FakeMatchMedia | null = null;
  beforeEach(() => { mm = installMatchMedia({ '(max-width: 767.98px)': true }); });
  afterEach(() => { mm?.restore(); mm = null; });

  const compactTask = {
    id: 't1', userId: 'u1', title: 'Write spec', priority: 2, sortOrder: 0,
    durationMs: 3_600_000, dueBy: '2026-01-10T17:00:00.000Z', minChunkMs: 1, maxChunkMs: 1,
    categoryId: null, notBefore: null, status: 'pending', completedAt: null,
    createdAt: '', updatedAt: '', subtasks: [],
  } as unknown as Task;

  it('ignores a filter saved on the desktop (the toggles are md+ only)', async () => {
    localStorage.setItem('nr.plannerFilters', '{"meetings":false,"movable":false}');
    try {
      renderWithProviders(<Planner now={() => NOW} />, { api: makeApi() });
      await waitFor(() => expect(within(screen.getByTestId('block-layer')).getAllByTestId('event-block')).toHaveLength(2));
      for (const t of within(screen.getByTestId('block-layer')).getAllByTestId('event-block')) expect(t).not.toHaveAttribute('data-hidden');
    } finally {
      localStorage.removeItem('nr.plannerFilters');
    }
  });

  it('shows the compact summary card (with Re-plan) but no Next-up card', async () => {
    renderWithProviders(<Planner now={() => NOW} />, { api: makeApi() });
    await waitFor(() => expect(screen.getByTestId('day-col-0')).toBeInTheDocument());
    expect(screen.getByTestId('unscheduled-warning')).toBeInTheDocument();
    expect(screen.getByTestId('replan-button')).toBeInTheDocument();
    expect(screen.queryByTestId('next-up-card')).toBeNull();
  });

  it('does not render the task panel inline; the Tasks button opens it as a sheet', async () => {
    const api = makeApi();
    renderWithProviders(<Planner now={() => NOW} />, { api });
    await waitFor(() => expect(screen.getByTestId('day-col-0')).toBeInTheDocument());
    expect(screen.queryByTestId('planner-task-panel')).toBeNull();
    const toggle = screen.getByTestId('panel-sheet-toggle');
    expect(toggle).toHaveAttribute('aria-expanded', 'false');
    fireEvent.click(toggle);
    expect(screen.getByRole('dialog', { name: 'Tasks' })).toBeInTheDocument();
    expect(screen.getByTestId('planner-task-panel')).toBeInTheDocument();
    expect(screen.getByTestId('panel-sheet-toggle')).toHaveAttribute('aria-expanded', 'true');
  });

  it('editing from the sheet closes the Tasks sheet and opens the drawer as its own sheet', async () => {
    // Two stacked modal sheets would trap focus in the wrong one, so the hand-over closes the
    // Tasks sheet. Both are z-50 now; the drawer no longer paints behind the tab bar.
    const api = makeApi({ listTasks: vi.fn(async () => [compactTask]) });
    renderWithProviders(<Planner now={() => NOW} />, { api });
    await waitFor(() => expect(screen.getByTestId('day-col-0')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('panel-sheet-toggle'));
    await waitFor(() => expect(screen.getByTestId('planner-task-panel')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Edit Write spec' }));
    expect(screen.queryByRole('dialog', { name: 'Tasks' })).toBeNull();
    expect(screen.queryByTestId('planner-task-panel')).toBeNull();
    const drawerSheet = screen.getByRole('dialog', { name: 'Edit task' });
    expect(within(drawerSheet).getByTestId('task-drawer')).toBeInTheDocument();
    expect(drawerSheet.className).toContain('h-dvh');
  });

  it('closes the task drawer sheet and returns focus to the Tasks toggle', async () => {
    // Dismissal goes through the sheet's ✕, not its backdrop: this drawer is the `fullScreen`
    // variant, so the sheet frame is `h-dvh` and covers every pixel of the backdrop behind it.
    // The backdrop element exists in the DOM but no tap can ever reach it.
    const api = makeApi({ listTasks: vi.fn(async () => [compactTask]) });
    renderWithProviders(<Planner now={() => NOW} />, { api });
    await waitFor(() => expect(screen.getByTestId('day-col-0')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('panel-sheet-toggle'));
    await waitFor(() => expect(screen.getByTestId('planner-task-panel')).toBeInTheDocument());
    fireEvent.click(screen.getByRole('button', { name: 'Edit Write spec' }));
    fireEvent.click(screen.getByRole('button', { name: 'Close Edit task' }));
    expect(screen.queryByTestId('task-drawer')).toBeNull();
    // The ✎ that opened the drawer died with the Tasks sheet, so the drawer must have captured a
    // survivor to hand focus back to — otherwise it strands on <body> and the tab order restarts.
    expect(document.activeElement).toBe(screen.getByTestId('panel-sheet-toggle'));
  });

  // Owner decision 2026-12-19: a tap on a tile opens the same detail card as md+, as a bottom
  // sheet — its Open task / Open event hands over to the drawer, its Delete replaces the tile's ×
  // (which no touch tile shows any more).
  describe('a tap on a tile opens the detail card as a sheet', () => {
    const appEvent: CalendarEvent = {
      id: 'e9', userId: 'u1', title: 'Coffee',
      startsAt: '2026-01-07T15:00:00.000Z', endsAt: '2026-01-07T15:30:00.000Z',
      googleCalendarId: null, googleEventId: null, source: 'app',
    };
    const blockedEvent: CalendarEvent = { ...appEvent, id: 'e7', title: 'Gym', kind: 'blocked', startsAt: '2026-01-07T17:00:00.000Z', endsAt: '2026-01-07T18:00:00.000Z' };
    const habitBlock: ScheduledBlock = { ...blocks[0]!, id: 'h1', title: 'Stretch', taskId: null, habitId: 'hab1', engineKey: 'habit:hab1:0', startsAt: '2026-01-07T19:00:00.000Z', endsAt: '2026-01-07T19:30:00.000Z' };
    const api = (over = {}) => makeApi({
      listTasks: vi.fn(async () => [compactTask]),
      getSchedule: vi.fn(async () => [...blocks, habitBlock]),
      getCalendarEvents: vi.fn(async () => [...events, appEvent, blockedEvent]),
      ...over,
    });
    const tileOf = (title: string) => within(screen.getByTestId('block-layer')).getAllByTestId('event-block').find((b) => b.textContent?.includes(title));
    const tapTile = async (title: string) => {
      const tile = await waitFor(() => { const t = tileOf(title); expect(t).toBeTruthy(); return t!; });
      const body = within(tile).getByTestId('block-body');
      fireEvent.pointerDown(body, { clientX: 40, clientY: 80, pointerId: 1 });
      fireEvent.pointerUp(body, { clientX: 40, clientY: 80, pointerId: 1 });
      // A Google tile is static: its tap is the body's click.
      if (tile.getAttribute('data-locked') === 'true') fireEvent.click(body, { detail: 1 });
      return body;
    };
    const cardSheet = () => screen.getByRole('dialog', { name: 'Block details' });
    const actionsOf = (sheet: HTMLElement) => ['detail-open', 'detail-unpin', 'detail-stop', 'detail-delete']
      .filter((id) => within(sheet).queryByTestId(id) !== null);

    it.each([
      ['Write spec', 'Task · Auto-scheduled', 'Open task', ['detail-open', 'detail-delete']],
      ['Stretch', 'Habit · Movable', 'Open habits', ['detail-open', 'detail-delete']],
      ['Coffee', 'Event · Movable', 'Open event', ['detail-open', 'detail-delete']],
      ['Gym', 'Blocked time', 'Open event', ['detail-open', 'detail-delete']],
      ['Standup', 'Meeting · Locked', null, ['detail-delete']],
    ])('%s: the sheet shows the card with its actions', async (title, chip, open, actions) => {
      renderWithProviders(<Planner now={() => NOW} />, { api: api() });
      await tapTile(title);
      const sheet = cardSheet();
      expect(sheet.className).toContain('max-h-[85dvh]');
      expect(within(sheet).getByTestId('detail-chip')).toHaveTextContent(chip);
      expect(within(sheet).getByRole('heading', { name: title })).toBeInTheDocument();
      expect(actionsOf(sheet)).toEqual(actions);
      if (open) expect(within(sheet).getByTestId('detail-open')).toHaveTextContent(open);
      // One ✕ (the sheet's): the card drops its own inside a sheet.
      expect(within(sheet).queryByRole('button', { name: 'Close details' })).toBeNull();
      // The old phone taps (drawer / toasts) are gone: nothing else opened.
      expect(screen.queryByTestId('task-drawer')).toBeNull();
      expect(screen.queryByTestId('event-drawer')).toBeNull();
    });

    it('Open task closes the card sheet and opens the drawer as its own sheet; closing it returns focus to the tile', async () => {
      renderWithProviders(<Planner now={() => NOW} />, { api: api() });
      const body = await tapTile('Write spec');
      fireEvent.click(within(cardSheet()).getByTestId('detail-open'));
      // Never two sheets at once: two focus traps would fight.
      expect(screen.queryByRole('dialog', { name: 'Block details' })).toBeNull();
      const drawerSheet = screen.getByRole('dialog', { name: 'Edit task' });
      expect(within(drawerSheet).getByTestId('task-drawer')).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Close Edit task' }));
      expect(screen.queryByTestId('task-drawer')).toBeNull();
      expect(document.activeElement).toBe(body);
    });

    it('Open event opens the event drawer as a full-screen sheet', async () => {
      renderWithProviders(<Planner now={() => NOW} />, { api: api() });
      await tapTile('Coffee');
      fireEvent.click(within(cardSheet()).getByTestId('detail-open'));
      expect(screen.queryByRole('dialog', { name: 'Block details' })).toBeNull();
      const sheet = screen.getByRole('dialog', { name: 'Edit event' });
      expect(within(sheet).getByTestId('event-drawer')).toBeInTheDocument();
      expect(sheet.className).toContain('h-dvh');
    });

    it('Delete in the sheet deletes the block and closes the sheet', async () => {
      const deleteScheduledBlock = vi.fn(async () => undefined);
      renderWithProviders(<Planner now={() => NOW} />, { api: api({ deleteScheduledBlock }) });
      await tapTile('Stretch');
      fireEvent.click(within(cardSheet()).getByTestId('detail-delete'));
      expect(screen.queryByRole('dialog', { name: 'Block details' })).toBeNull();
      await waitFor(() => expect(deleteScheduledBlock).toHaveBeenCalledWith('h1'));
    });

    it('the sheet closes on its ✕, on the backdrop and on Escape, like the other sheets', async () => {
      renderWithProviders(<Planner now={() => NOW} />, { api: api() });
      await tapTile('Write spec');
      fireEvent.click(screen.getByRole('button', { name: 'Close Block details' }));
      expect(screen.queryByRole('dialog', { name: 'Block details' })).toBeNull();
      await tapTile('Write spec');
      fireEvent.pointerDown(screen.getByTestId('sheet-backdrop'));
      fireEvent.click(screen.getByTestId('sheet-backdrop'));
      expect(screen.queryByRole('dialog', { name: 'Block details' })).toBeNull();
      await tapTile('Write spec');
      fireEvent.keyDown(cardSheet(), { key: 'Escape' });
      expect(screen.queryByRole('dialog', { name: 'Block details' })).toBeNull();
    });

    // I1: the tile tap opens the sheet on pointerup; the tap's trailing click must not act on it.
    it('the opening tap\'s trailing click (no press inside the sheet) neither deletes nor closes', async () => {
      const deleteScheduledBlock = vi.fn(async () => undefined);
      renderWithProviders(<Planner now={() => NOW} />, { api: api({ deleteScheduledBlock }) });
      await tapTile('Stretch');
      fireEvent.click(within(cardSheet()).getByTestId('detail-delete'), { detail: 1 }); // landed on Delete
      fireEvent.click(screen.getByTestId('sheet-backdrop'), { detail: 1 }); // landed on the backdrop
      expect(cardSheet()).toBeInTheDocument();
      expect(deleteScheduledBlock).not.toHaveBeenCalled();
      // A real tap on Delete (pressed inside the sheet) works.
      const del = within(cardSheet()).getByTestId('detail-delete');
      fireEvent.pointerDown(del);
      fireEvent.click(del, { detail: 1 });
      await waitFor(() => expect(deleteScheduledBlock).toHaveBeenCalledWith('h1'));
    });

    it('after Delete in the sheet, focus lands on the planner grid, not <body>', async () => {
      const deleteScheduledBlock = vi.fn(async () => undefined);
      // The server no longer lists it once deleted.
      const getSchedule = vi.fn().mockResolvedValueOnce([...blocks, habitBlock]).mockResolvedValue([...blocks]);
      renderWithProviders(<Planner now={() => NOW} />, { api: api({ deleteScheduledBlock, getSchedule }) });
      const body = await tapTile('Stretch');
      body.focus();
      fireEvent.click(within(cardSheet()).getByTestId('detail-delete'));
      await waitFor(() => expect(deleteScheduledBlock).toHaveBeenCalledWith('h1'));
      await waitFor(() => expect(tileOf('Stretch')).toBeUndefined());
      expect(document.activeElement).toBe(screen.getByTestId('planner-grid-pane'));
    });

    it('a Google meeting\'s Delete in the sheet asks before deleting it from Google Calendar', async () => {
      const deleteCalendarEvent = vi.fn(async () => undefined);
      renderWithProviders(<Planner now={() => NOW} />, { api: api({ deleteCalendarEvent }) });
      await tapTile('Standup');
      const del = within(cardSheet()).getByTestId('detail-delete');
      expect(del).toHaveTextContent('Delete from Google Calendar');
      fireEvent.click(del);
      expect(deleteCalendarEvent).not.toHaveBeenCalled();
      fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Delete from Google Calendar' }));
      await waitFor(() => expect(deleteCalendarEvent).toHaveBeenCalledWith('e1'));
      expect(screen.queryByRole('dialog', { name: 'Block details' })).toBeNull();
    });

    describe('on a touch screen (coarse pointer)', () => {
      beforeEach(() => { mm?.restore(); mm = installMatchMedia({ '(max-width: 767.98px)': true, '(pointer: coarse)': true }); });

      it('a running block: Stop only', async () => {
        const running = { ...blocks[0]!, startsAt: '2026-01-07T11:00:00.000Z', endsAt: '2026-01-07T13:00:00.000Z', startedAt: '2026-01-07T11:00:00.000Z', pinned: true };
        renderWithProviders(<Planner now={() => NOW} />, { api: api({ getSchedule: vi.fn(async () => [running]) }) });
        await tapTile('Write spec');
        expect(actionsOf(cardSheet())).toEqual(['detail-open', 'detail-stop']);
      });

      it('a pinned block still to come: Unpin and "Not here", with the full name', async () => {
        const pinned = { ...blocks[0]!, pinned: true };
        renderWithProviders(<Planner now={() => NOW} />, { api: api({ getSchedule: vi.fn(async () => [pinned]) }) });
        await tapTile('Write spec');
        expect(actionsOf(cardSheet())).toEqual(['detail-open', 'detail-unpin', 'detail-delete']);
        expect(within(cardSheet()).getByRole('button', { name: 'Not here — plan this elsewhere' })).toBe(within(cardSheet()).getByTestId('detail-delete'));
      });

      it('a block still to come: "Not here" removes it with the Undo toast', async () => {
        const deleteScheduledBlock = vi.fn(async () => undefined);
        renderWithProviders(<ToastProvider><Planner now={() => NOW} /></ToastProvider>, { api: api({ deleteScheduledBlock }) });
        await tapTile('Write spec');
        fireEvent.click(within(cardSheet()).getByRole('button', { name: /not here/i }));
        await waitFor(() => expect(deleteScheduledBlock).toHaveBeenCalledWith('b1'));
        expect(await screen.findByTestId('toast')).toHaveTextContent('Moved elsewhere');
      });

      it('a past task block: "Remove from record" asks over the sheet; Cancel keeps both, the confirm closes both', async () => {
        const deleteScheduledBlock = vi.fn(async () => undefined);
        const past = { ...blocks[0]!, startsAt: '2026-01-07T09:00:00.000Z', endsAt: '2026-01-07T10:00:00.000Z' };
        renderWithProviders(<Planner now={() => NOW} />, { api: api({ getSchedule: vi.fn(async () => [past]), deleteScheduledBlock }) });
        await tapTile('Write spec');
        const del = within(cardSheet()).getByTestId('detail-delete');
        expect(del).toHaveTextContent('Remove from record');
        fireEvent.click(del);
        fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Cancel' }));
        expect(cardSheet()).toBeInTheDocument();
        expect(deleteScheduledBlock).not.toHaveBeenCalled();
        fireEvent.click(within(cardSheet()).getByTestId('detail-delete'));
        fireEvent.click(within(screen.getByRole('alertdialog')).getByRole('button', { name: 'Remove from record' }));
        await waitFor(() => expect(deleteScheduledBlock).toHaveBeenCalledWith('b1'));
        expect(screen.queryByRole('dialog', { name: 'Block details' })).toBeNull();
        expect(screen.queryByRole('alertdialog')).toBeNull();
      });
    });

    it('on a touch screen no tile shows a ×', async () => {
      mm?.restore();
      mm = installMatchMedia({ '(max-width: 767.98px)': true, '(pointer: coarse)': true });
      renderWithProviders(<Planner now={() => NOW} />, { api: api() });
      await waitFor(() => expect(tileOf('Gym')).toBeTruthy());
      for (const title of ['Write spec', 'Stretch', 'Coffee', 'Gym', 'Standup']) {
        expect(within(tileOf(title)!).queryByRole('button', { name: /delete|not here/i, hidden: true })).toBeNull();
      }
    });
  });

  it('closes the task sheet on a backdrop tap', async () => {
    const api = makeApi();
    renderWithProviders(<Planner now={() => NOW} />, { api });
    await waitFor(() => expect(screen.getByTestId('day-col-0')).toBeInTheDocument());
    fireEvent.click(screen.getByTestId('panel-sheet-toggle'));
    fireEvent.pointerDown(screen.getByTestId('sheet-backdrop'));
    fireEvent.click(screen.getByTestId('sheet-backdrop'));
    expect(screen.queryByTestId('planner-task-panel')).toBeNull();
  });
});

describe('Planner range query in the settings zone', () => {
  it('asks for the whole last column across a 25h fall-back day (New York)', async () => {
    // Wed Oct 28 2026 12:00 EDT. The 7 columns run Oct 28 00:00 EDT → Nov 4 00:00 EST; Nov 1 is 25h.
    const getSchedule = vi.fn(async () => [] as ScheduledBlock[]);
    const api = makeApi({
      getSchedule,
      getSettings: vi.fn().mockResolvedValue({ id: 's', userId: 'u', timezone: 'America/New_York', workingHours: [], horizonDays: 14, defaultMinChunkMs: 1800000, defaultMaxChunkMs: 7200000, createdAt: '', updatedAt: '' }),
    });
    // Fake timers (see settle): the settings answer, the re-anchored render and its fetch play out in order.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      renderWithProviders(<Planner now={() => Date.parse('2026-10-28T16:00:00.000Z')} />, { api });
      await settle();
      expect(getSchedule).toHaveBeenLastCalledWith('2026-10-28T04:00:00.000Z', '2026-11-04T05:00:00.000Z');
    } finally {
      vi.useRealTimers();
    }
  });
});


describe('Planner: block writes that are still saving (U1)', () => {
  beforeEach(() => { localStorage.removeItem('nr.plannerPanelHidden'); });
  const task: Task = {
    id: 't1', userId: 'u1', title: 'Write spec', priority: 2, sortOrder: 0,
    durationMs: 3_600_000, dueBy: '2026-01-10T17:00:00.000Z', minChunkMs: 1, maxChunkMs: 1,
    categoryId: null, status: 'pending', completedAt: null, createdAt: '', updatedAt: '',
  };
  const inbox: Task = { ...task, id: 't2', title: 'Inbox zero' };
  const layer = () => screen.getByTestId('block-layer');
  const tileOf = (title: string) => within(layer()).getAllByTestId('event-block').find((b) => b.textContent?.includes(title));
  const tap = (el: HTMLElement) => {
    fireEvent.pointerDown(el, { clientX: 40, clientY: 80, pointerId: 1 });
    fireEvent.pointerUp(el, { clientX: 40, clientY: 80, pointerId: 1 });
  };

  it('a slow write marks its tile as saving only after a short delay, and clears when it lands', async () => {
    let release!: (v: unknown) => void;
    const updateScheduledBlock = vi.fn(() => new Promise((res) => { release = res; }));
    const pinned = [{ ...blocks[0]!, pinned: true }];
    renderWithProviders(<Planner now={() => NOW} />, { api: makeApi({ getSchedule: vi.fn(async () => pinned), updateScheduledBlock, listTasks: vi.fn(async () => [task]) }) });
    await waitFor(() => expect(tileOf('Write spec')).toBeTruthy());
    tap(tileOf('Write spec')!);
    // Fake timers from the click on: the delay is a 400 ms timer, which a loaded machine can let run
    // out before it looks for a tile that is not marked yet (see settle).
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      fireEvent.click(screen.getByTestId('detail-unpin'));
      await settle();
      expect(updateScheduledBlock).toHaveBeenCalledTimes(1);
      // Not at once: a normal fast save must not flicker.
      await advance(PENDING_DELAY_MS - 100 - 1); // 1 ms short of the delay, counted from the click
      expect(tileOf('Write spec')).not.toHaveAttribute('data-pending');
      await advance(100); // the write shows as pending a little after the click
      expect(tileOf('Write spec')).toHaveAttribute('data-pending', 'true');
      expect(tileOf('Write spec')).toHaveAttribute('aria-busy', 'true');
      release(pinned[0]);
      await settle();
      expect(tileOf('Write spec')).not.toHaveAttribute('data-pending');
    } finally {
      vi.useRealTimers();
    }
  });

  it('a task pinned at a slot shows a placeholder there while the POST waits, then the real tile', async () => {
    let release!: (v: unknown) => void;
    const createScheduledBlock = vi.fn(() => new Promise((res) => { release = res; }));
    const created = { ...blocks[0]!, id: 'n1', taskId: 't2', title: 'Inbox zero', pinned: true, startsAt: '2026-01-07T00:00:00.000Z', endsAt: '2026-01-07T00:30:00.000Z' };
    // After the POST answers, the schedule refetch hangs: only the hand-over can show the tile.
    let refetchHangs = false;
    const getSchedule = vi.fn(() => (refetchHangs ? new Promise<ScheduledBlock[]>(() => {}) : Promise.resolve([...blocks])));
    renderWithProviders(<Planner now={() => NOW} />, { api: makeApi({ createScheduledBlock, getSchedule, listTasks: vi.fn(async () => [task, inbox]) }) });
    await waitFor(() => expect(tileOf('Write spec')).toBeTruthy());
    // Click-to-create on today's column (jsdom rects are 0 → the 00:00 slot), pin an existing task.
    fireEvent.click(screen.getByTestId('day-col-0'));
    fireEvent.click(screen.getByTestId('mode-task'));
    await waitFor(() => expect(screen.getByRole('option', { name: 'Inbox zero' })).toBeInTheDocument());
    fireEvent.change(screen.getByTestId('task-select'), { target: { value: 't2' } });
    fireEvent.click(screen.getByTestId('create-submit'));
    await waitFor(() => expect(createScheduledBlock).toHaveBeenCalledTimes(1));
    const ph = await within(layer()).findByTestId('drop-placeholder');
    expect(ph).toHaveTextContent('Inbox zero');
    expect(ph).toHaveAttribute('data-day-index', '0');
    refetchHangs = true;
    release(created);
    await waitFor(() => expect(within(layer()).queryByTestId('drop-placeholder')).toBeNull());
    expect(tileOf('Inbox zero')).toBeTruthy();
  });
});

describe('Planner: an edit answered 404 (U3)', () => {
  beforeEach(() => { localStorage.removeItem('nr.plannerPanelHidden'); });
  const layer = () => screen.getByTestId('block-layer');
  const tileOf = (title: string) => within(layer()).queryAllByTestId('event-block').find((b) => b.textContent?.includes(title));
  const tap = (el: HTMLElement) => {
    fireEvent.pointerDown(el, { clientX: 40, clientY: 80, pointerId: 1 });
    fireEvent.pointerUp(el, { clientX: 40, clientY: 80, pointerId: 1 });
  };

  it('the tile of a block a replan removed does not come back: it leaves once the write is refused', async () => {
    const pinned = [{ ...blocks[0]!, pinned: true }];
    // After the 404 the refetch hangs: only the write's own error handling can remove the tile
    // (before, the rollback restored it — the "flash back" — until a refetch removed it again).
    let gone = false;
    const getSchedule = vi.fn(() => (gone ? new Promise<ScheduledBlock[]>(() => {}) : Promise.resolve(pinned)));
    const updateScheduledBlock = vi.fn(async () => { gone = true; throw new ApiError(404, 'not_found', 'ScheduledBlock b1 not found'); });
    renderWithProviders(<Planner now={() => NOW} />, { api: makeApi({ getSchedule, updateScheduledBlock }) });
    await waitFor(() => expect(tileOf('Write spec')).toBeTruthy());
    tap(tileOf('Write spec')!);
    fireEvent.click(screen.getByTestId('detail-unpin'));
    await waitFor(() => expect(updateScheduledBlock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(tileOf('Write spec')).toBeUndefined());
  });
});

describe('Planner: automatic tracking (U4)', () => {
  beforeEach(() => { localStorage.removeItem('nr.plannerPanelHidden'); });
  // NOW = Wed 12:00. A never-Started, un-pinned piece 11:30–12:30 is running in automatic mode.
  const piece: ScheduledBlock = { ...blocks[0]!, id: 'p1', title: 'Auto piece', startsAt: '2026-01-07T11:30:00.000Z', endsAt: '2026-01-07T12:30:00.000Z', startedAt: null };
  const tileOf = (title: string) => within(screen.getByTestId('block-layer')).getAllByTestId('event-block').find((b) => b.textContent?.includes(title))!;
  const tap = (el: HTMLElement) => {
    fireEvent.pointerDown(el, { clientX: 40, clientY: 80, pointerId: 1 });
    fireEvent.pointerUp(el, { clientX: 40, clientY: 80, pointerId: 1 });
  };

  it('the running piece gets the running treatment, and its card offers Stop', async () => {
    const stopBlock = vi.fn(async () => piece);
    renderWithProviders(<Planner now={() => NOW} />, { api: makeApi({
      getSettings: vi.fn(async () => ({ requireStartToTrack: false, timezone: 'UTC', dayStartMinute: 0 })),
      getSchedule: vi.fn(async () => [piece]),
      stopBlock,
    }) });
    await waitFor(() => expect(tileOf('Auto piece')).toHaveAttribute('data-running', 'true'));
    expect(tileOf('Auto piece')).toHaveAttribute('data-started', 'false');
    tap(tileOf('Auto piece'));
    expect(screen.getByTestId('detail-chip')).toHaveTextContent('Task · In progress');
    fireEvent.click(screen.getByTestId('detail-stop'));
    await waitFor(() => expect(stopBlock).toHaveBeenCalledWith('p1'));
  });

  it('a habit block inside its time is never "running" in automatic tracking (no accent bar) (W8)', async () => {
    const habit: ScheduledBlock = { ...piece, id: 'h1', title: 'Morning walk', taskId: null, habitId: 'hab1' };
    renderWithProviders(<Planner now={() => NOW} />, { api: makeApi({
      getSettings: vi.fn(async () => ({ requireStartToTrack: false, timezone: 'UTC', dayStartMinute: 0 })),
      getSchedule: vi.fn(async () => [piece, habit]),
    }) });
    await waitFor(() => expect(tileOf('Auto piece')).toHaveAttribute('data-running', 'true'));
    expect(tileOf('Morning walk')).not.toHaveAttribute('data-running');
    expect(within(tileOf('Morning walk')).queryByTestId('started-bar')).toBeNull();
  });

  it('manual tracking: the same piece is not running (no bar, card offers Delete)', async () => {
    renderWithProviders(<Planner now={() => NOW} />, { api: makeApi({
      getSettings: vi.fn(async () => ({ requireStartToTrack: true, timezone: 'UTC', dayStartMinute: 0 })),
      getSchedule: vi.fn(async () => [piece]),
    }) });
    await waitFor(() => expect(tileOf('Auto piece')).toBeTruthy());
    expect(tileOf('Auto piece')).not.toHaveAttribute('data-running');
    tap(tileOf('Auto piece'));
    expect(screen.queryByTestId('detail-stop')).toBeNull();
    expect(screen.getByTestId('detail-delete')).toBeInTheDocument();
  });
});

describe('Planner: the detail card follows the clock', () => {
  const STARTED = { pinned: true, startedAt: new Date(NOW - 1_800_000).toISOString() };
  // Never Started: automatic tracking counts it all the same, so it has ended too (owner decision
  // 2026-12-25). In manual tracking it never ran: its label stays.
  it.each([
    ['manual: a Started block', true, STARTED, 'Task · In progress', 'Task · Ended'],
    ['automatic: a Started block', false, STARTED, 'Task · In progress', 'Task · Ended'],
    ['automatic: a never-Started, un-pinned block', false, { pinned: false }, 'Task · In progress', 'Task · Ended'],
    ['automatic: a never-Started, pinned block', false, { pinned: true }, 'Task · In progress', 'Task · Ended'],
    ['automatic: a stopped block', false, { ...STARTED, stoppedAt: new Date(NOW - 60_000).toISOString() }, 'Task · Stopped', 'Task · Stopped'],
    ['manual: a never-Started, un-pinned block', true, { pinned: false }, 'Task · Auto-scheduled', 'Task · Auto-scheduled'],
    ['manual: a never-Started, pinned block', true, { pinned: true }, 'Task · Pinned', 'Task · Pinned'],
    ['automatic: a habit occurrence', false, { taskId: null, habitId: 'h1' }, 'Habit · Movable', 'Habit · Movable'],
  ] as const)('%s: the open card shows the right label before the end and, by itself, after it, with nothing refetched', async (_label, requireStartToTrack, over, during, after) => {
    let clock = NOW;
    const end = NOW + 60_000;
    const row: ScheduledBlock = { ...blocks[0]!, startsAt: new Date(NOW - 1_800_000).toISOString(), endsAt: new Date(end).toISOString(), startedAt: null, ...over };
    const getSchedule = vi.fn(async () => [row]);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      renderWithProviders(<Planner now={() => clock} />, { api: makeApi({
        getSettings: vi.fn(async () => ({ requireStartToTrack, timezone: 'UTC', dayStartMinute: 0 })), getSchedule,
      }) });
      await settle(); // the queries land
      const tile = within(screen.getByTestId('block-layer')).getAllByTestId('event-block').find((b) => b.textContent?.includes(row.title))!;
      fireEvent.pointerDown(tile, { clientX: 40, clientY: 80, pointerId: 1 });
      fireEvent.pointerUp(tile, { clientX: 40, clientY: 80, pointerId: 1 });
      expect(screen.getByTestId('detail-chip')).toHaveTextContent(during);
      expect(screen.queryByTestId('detail-stop') !== null).toBe(during === 'Task · In progress');
      const fetches = getSchedule.mock.calls.length;
      await advance(1000); // the page's entrance is over: its timers re-render the page too
      clock = end + 1;
      await advance(60_001);
      expect(screen.getByTestId('detail-chip')).toHaveTextContent(after);
      expect(screen.queryByTestId('detail-stop')).toBeNull();
      expect(tile).not.toHaveAttribute('data-running');
      expect(getSchedule).toHaveBeenCalledTimes(fetches);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Planner: the detail card of a block still ahead (automatic tracking)', () => {
  it.each([[false, 'Task · Auto-scheduled'], [true, 'Task · Pinned']])('pinned %s: "%s"', async (pinned, chip) => {
    const row: ScheduledBlock = { ...blocks[0]!, pinned, startsAt: new Date(NOW + 3_600_000).toISOString(), endsAt: new Date(NOW + 7_200_000).toISOString(), startedAt: null };
    renderWithProviders(<Planner now={() => NOW} />, { api: makeApi({
      getSettings: vi.fn(async () => ({ requireStartToTrack: false, timezone: 'UTC', dayStartMinute: 0 })), getSchedule: vi.fn(async () => [row]),
    }) });
    const tile = await waitFor(() => within(screen.getByTestId('block-layer')).getAllByTestId('event-block').find((b) => b.textContent?.includes(row.title))!);
    fireEvent.pointerDown(tile, { clientX: 40, clientY: 80, pointerId: 1 });
    fireEvent.pointerUp(tile, { clientX: 40, clientY: 80, pointerId: 1 });
    expect(screen.getByTestId('detail-chip')).toHaveTextContent(chip);
  });
});

describe('Planner: the panel\'s "Next:" follows the clock', () => {
  beforeEach(() => { localStorage.removeItem('nr.plannerPanelHidden'); });
  it('does not name a block just Started or stopped whose snapped start is still ahead, whatever week is shown', async () => {
    const t1: Task = { id: 't1', userId: 'u1', title: 'Write spec', priority: 2, sortOrder: 0, durationMs: 7_200_000, dueBy: null, minChunkMs: 1, maxChunkMs: 1, categoryId: null, status: 'pending', completedAt: null, createdAt: '', updatedAt: '' };
    const start = NOW + 5 * 60_000;
    for (const stoppedAt of [null, '2026-01-07T11:59:00.000Z']) {
      const row: ScheduledBlock = { ...blocks[0]!, pinned: true, startsAt: new Date(start).toISOString(), endsAt: new Date(start + 900_000).toISOString(), startedAt: '2026-01-07T11:58:00.000Z', stoppedAt };
      const pb = (id: string, at: number) => ({ id, sourceType: 'task' as const, sourceId: 't1', title: row.title, start: at, end: at + 900_000 });
      // The row only in the unranged list, as when another week is on screen.
      const getSchedule = vi.fn(async (from?: string) => (from ? [] : [row]));
      const { unmount } = renderWithProviders(<Planner now={() => NOW} />, { api: makeApi({ listTasks: vi.fn(async () => [t1]), getSchedule, getSchedulePreview: vi.fn(async () => ({ blocks: [pb(row.id, start), pb('p2', NOW + 2 * 3_600_000)], unscheduled: [] })) }) });
      await waitFor(() => expect(screen.getByTestId('panel-next')).toHaveTextContent('Next: Today 2:00 PM'));
      unmount();
    }
  });
  it('moves on to the following block when the task\'s block begins, with nothing refetched', async () => {
    let clock = NOW;
    const start = NOW + 60_000;
    const t1: Task = { id: 't1', userId: 'u1', title: 'Write spec', priority: 2, sortOrder: 0, durationMs: 7_200_000, dueBy: null, minChunkMs: 1, maxChunkMs: 1, categoryId: null, status: 'pending', completedAt: null, createdAt: '', updatedAt: '' };
    const row: ScheduledBlock = { ...blocks[0]!, startsAt: new Date(start).toISOString(), endsAt: new Date(start + 3_600_000).toISOString() };
    const pb = (id: string, at: number) => ({ id, sourceType: 'task' as const, sourceId: 't1', title: row.title, start: at, end: at + 3_600_000 });
    const getSchedulePreview = vi.fn(async () => ({ blocks: [pb('p1', start), pb('p2', NOW + 2 * 3_600_000)], unscheduled: [] }));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      renderWithProviders(<Planner now={() => clock} />, { api: makeApi({ listTasks: vi.fn(async () => [t1]), getSchedule: vi.fn(async () => [row]), getSchedulePreview }) });
      await settle(); // the queries land
      expect(screen.getByTestId('panel-next')).toHaveTextContent('Next: Today 12:01 PM');
      const fetches = getSchedulePreview.mock.calls.length;
      await advance(1000); // the page's entrance is over: its timers re-render the page too
      clock = start + 1;
      await advance(60_000);
      expect(screen.getByTestId('panel-next')).toHaveTextContent('Next: Today 2:00 PM');
      expect(getSchedulePreview).toHaveBeenCalledTimes(fetches);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Planner: the drop placeholder keeps its title (W6c)', () => {
  beforeEach(() => { localStorage.removeItem('nr.plannerPanelHidden'); });
  it('even when its task leaves the tasks list while the POST waits', async () => {
    const t2: Task = { id: 't2', userId: 'u1', title: 'Inbox zero', priority: 2, sortOrder: 0, durationMs: 3_600_000, dueBy: '2026-01-10T17:00:00.000Z', minChunkMs: 1, maxChunkMs: 1, categoryId: null, status: 'pending', completedAt: null, createdAt: '', updatedAt: '' };
    let tasksNow: Task[] = [t2];
    const listTasks = vi.fn(async () => tasksNow);
    const createScheduledBlock = vi.fn(() => new Promise(() => {}));
    renderWithProviders(<Planner now={() => NOW} />, { api: makeApi({ createScheduledBlock, listTasks }) });
    await waitFor(() => expect(within(screen.getByTestId('block-layer')).getAllByTestId('event-block').length).toBeGreaterThan(0));
    fireEvent.click(screen.getByTestId('day-col-0'));
    fireEvent.click(screen.getByTestId('mode-task'));
    await waitFor(() => expect(screen.getByRole('option', { name: 'Inbox zero' })).toBeInTheDocument());
    fireEvent.change(screen.getByTestId('task-select'), { target: { value: 't2' } });
    fireEvent.click(screen.getByTestId('create-submit'));
    expect(await within(screen.getByTestId('block-layer')).findByTestId('drop-placeholder')).toHaveTextContent('Inbox zero');
    // The task is completed in another tab: the next tasks refetch no longer lists it.
    tasksNow = [];
    act(() => { focusManager.setFocused(false); focusManager.setFocused(true); }); // refetch on focus
    await waitFor(() => expect(within(screen.getByTestId('planner-task-panel')).queryByText('Inbox zero')).toBeNull());
    expect(within(screen.getByTestId('block-layer')).getByTestId('drop-placeholder')).toHaveTextContent('Inbox zero');
    act(() => { focusManager.setFocused(undefined); });
  });
});

describe('Planner: pause after Stop', () => {
  beforeEach(() => { localStorage.removeItem('nr.plannerPanelHidden'); });
  const paused = (pausedUntil: string): Task => ({
    id: 't1', userId: 'u1', title: 'Write spec', priority: 2, sortOrder: 0,
    durationMs: 3_600_000, dueBy: null, minChunkMs: 1, maxChunkMs: 1,
    categoryId: null, status: 'pending', completedAt: null, createdAt: '', updatedAt: '', pausedUntil,
  });

  it('the card\'s "Paused until" line leaves by itself at the pause end (the page re-renders then)', async () => {
    // The clock and the timers are faked together, so the page's clock runs only as the test moves
    // it. With the real clock the pause ran out while a loaded machine was still rendering the page,
    // and the line was never there to be found. Nothing else is due near the pause end: the page's
    // entrance is over by 1 s (its timer re-renders the page too) and the next block starts at 13:00.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], now: NOW });
    try {
      const end = NOW + 5000;
      renderWithProviders(<Planner now={() => Date.now()} />, { api: makeApi({ listTasks: vi.fn(async () => [paused(new Date(end).toISOString())]) }) });
      await settle();
      expect(screen.getByTestId('panel-paused')).toBeInTheDocument();
      await advance(end - 1 - Date.now()); // 1 ms short of the end
      expect(screen.getByTestId('panel-paused')).toBeInTheDocument();
      await advance(2); // the timer is set for 1 ms past the end
      expect(screen.queryByTestId('panel-paused')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('Resume on the card takes the line off at once and sends pausedUntil: null', async () => {
    const updateTask = vi.fn(() => new Promise(() => {}));
    renderWithProviders(<Planner now={() => NOW} />, {
      api: makeApi({ listTasks: vi.fn(async () => [paused('2026-01-07T12:30:00.000Z')]), updateTask }),
    });
    fireEvent.click(await screen.findByTestId('panel-resume'));
    await waitFor(() => expect(screen.queryByTestId('panel-paused')).toBeNull());
    expect(updateTask).toHaveBeenCalledWith('t1', { pausedUntil: null });
  });
});

describe('Planner: a tile moved to end at or before now (manual tracking)', () => {
  beforeEach(() => { localStorage.removeItem('nr.plannerPanelHidden'); });
  // NOW = Wed 12:00. Today's 09:00–09:30 tile dragged down an hour ends at 10:30: still in the past.
  const pastTask: ScheduledBlock = { ...blocks[0]!, id: 'p1', title: 'Past piece', startsAt: '2026-01-07T09:00:00.000Z', endsAt: '2026-01-07T09:30:00.000Z', pinned: true, startedAt: null };
  const tileOf = (title: string) => within(screen.getByTestId('block-layer')).getAllByTestId('event-block').find((b) => b.textContent?.includes(title))!;
  const dragDownAnHour = (el: HTMLElement) => {
    fireEvent.pointerDown(el, { clientX: 40, clientY: 80, pointerId: 1 });
    fireEvent.pointerMove(el, { clientX: 40, clientY: 80 + minutesToPx(60), pointerId: 1 });
    fireEvent.pointerUp(el, { clientX: 40, clientY: 80 + minutesToPx(60), pointerId: 1 });
  };
  const settingsOf = (requireStartToTrack: boolean) => vi.fn(async () => ({ requireStartToTrack, timezone: 'UTC', dayStartMinute: 0 }));
  const render = async (row: ScheduledBlock, api: object) => {
    const getSettings = (api as { getSettings: ReturnType<typeof vi.fn> }).getSettings;
    renderWithProviders(<ToastProvider><PlannerWriteFeedback /><Planner now={() => NOW} /></ToastProvider>, { api: makeApi({ getSchedule: vi.fn(async () => [row]), ...api }) });
    await waitFor(() => expect(tileOf(row.title)).toBeTruthy());
    await waitFor(() => expect(getSettings).toHaveBeenCalled());
    await act(async () => { await Promise.resolve(); });
  };

  it('an un-started task block: refused up front — a toast says why, nothing is sent, the tile stays put', async () => {
    const updateScheduledBlock = vi.fn(async () => pastTask);
    await render(pastTask, { getSettings: settingsOf(true), updateScheduledBlock });
    const topBefore = tileOf('Past piece').style.top;
    // Fake timers from the drop on (see settle): a tile left where it was dropped would go back by
    // itself when the 1.5 s hold expires, so with real time a slow machine would not see it.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      dragDownAnHour(tileOf('Past piece'));
      await settle();
      expect(screen.getByTestId('toast')).toHaveTextContent(ENDED_SLOT_TEXT);
      expect(updateScheduledBlock).not.toHaveBeenCalled();
      expect(tileOf('Past piece').style.top).toBe(topBefore);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['a Started task block', { ...pastTask, startedAt: '2026-01-07T09:00:00.000Z' }, true],
    ['a habit block', { ...pastTask, taskId: null, habitId: 'h1', engineKey: 'habit:h1:0' }, true],
    ['an un-started task block in automatic tracking', pastTask, false],
  ] as const)('%s: the move is sent', async (_name, row, manual) => {
    const updateScheduledBlock = vi.fn(async () => row);
    await render(row as ScheduledBlock, { getSettings: settingsOf(manual), updateScheduledBlock });
    dragDownAnHour(tileOf('Past piece'));
    await waitFor(() => expect(updateScheduledBlock).toHaveBeenCalledWith('p1', expect.objectContaining({ endsAt: '2026-01-07T10:30:00.000Z' })));
  });

  it('a move the server still refuses (400) goes back to its place and shows the server\'s reason', async () => {
    const updateScheduledBlock = vi.fn(async () => { throw new ApiError(400, 'bad_request', ENDED_SLOT_TEXT); });
    // Automatic on the web (so it is sent), refused by the server anyway.
    await render(pastTask, { getSettings: settingsOf(false), updateScheduledBlock });
    const topBefore = tileOf('Past piece').style.top;
    // Fake timers from the drop on: the hold is a 1.5 s timer (see settle).
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      dragDownAnHour(tileOf('Past piece'));
      await settle();
      expect(updateScheduledBlock).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId('toast')).toHaveTextContent(ENDED_SLOT_TEXT);
      // At once when a render sees the optimistic write, else when the WeekGrid hold expires.
      await advance(HOLD_TIMEOUT_MS);
      expect(tileOf('Past piece').style.top).toBe(topBefore);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Planner when the API fails', () => {
  beforeEach(() => { localStorage.removeItem('nr.plannerPanelHidden'); });
  const down = () => Promise.reject(new ApiError(502, 'error', 'Bad gateway'));

  /** What a tab coming back to the foreground does: refetch everything on screen. */
  const refetchOnFocus = () => act(() => { focusManager.setFocused(false); focusManager.setFocused(true); });
  afterEach(() => { focusManager.setFocused(undefined); });

  /** An API that answers nothing until `up()`. */
  function flakyApi(tasks: Task[] = []) {
    let isUp = false;
    const gate = <T,>(value: T) => vi.fn(async () => (isUp ? value : down()));
    const api = makeApi({
      getSchedule: gate(blocks), getCalendarEvents: gate(events), getSchedulePreview: gate(preview),
      listTasks: gate(tasks), listCategories: gate([]), listHabits: gate([]), getSettings: gate({ timezone: 'UTC' }),
    });
    return { api, up: () => { isUp = true; }, goDown: () => { isUp = false; } };
  }

  it('says so and offers Retry instead of crashing', async () => {
    renderWithProviders(<Planner now={() => NOW} />, { api: flakyApi().api });
    expect(await screen.findByRole('alert')).toHaveTextContent("Couldn't load the schedule.");
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });

  it('Retry brings the planner back, refetching everything that failed (tasks and settings too), and focuses the grid', async () => {
    const { api, up } = flakyApi();
    renderWithProviders(<Planner now={() => NOW} />, { api });
    const button = await screen.findByRole('button', { name: 'Retry' });
    await waitFor(() => { for (const q of [api.listTasks, api.listHabits, api.getSettings]) expect(q).toHaveBeenCalledTimes(1); });
    up();
    button.focus();
    fireEvent.click(button);
    await waitFor(() => expect(within(screen.getByTestId('block-layer')).getByText('Write spec')).toBeInTheDocument());
    expect(screen.queryByRole('alert')).toBeNull();
    for (const q of [api.listTasks, api.listHabits, api.getSettings]) expect(vi.mocked(q).mock.calls.length).toBeGreaterThan(1);
    expect(screen.getByTestId('planner-grid-pane')).toHaveFocus();
  });

  it('a Retry that fails again shows the error again with focus on Retry', async () => {
    const { api } = flakyApi();
    renderWithProviders(<Planner now={() => NOW} />, { api });
    const button = await screen.findByRole('button', { name: 'Retry' });
    button.focus();
    fireEvent.click(button);
    await waitFor(() => expect(api.getSchedulePreview).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Retry' })).toHaveFocus());
  });

  it('focuses the grid only after a Retry press: a recovery on its own leaves focus alone', async () => {
    const { api, up } = flakyApi();
    renderWithProviders(<Planner now={() => NOW} />, { api });
    await screen.findByRole('alert');
    up();
    refetchOnFocus();
    await waitFor(() => expect(within(screen.getByTestId('block-layer')).getByText('Write spec')).toBeInTheDocument());
    expect(document.body).toHaveFocus();
  });

  it('a Retry that lands after focus has moved elsewhere leaves it there', async () => {
    const { api, up } = flakyApi();
    renderWithProviders(<><Planner now={() => NOW} /><input aria-label="elsewhere" /></>, { api });
    const button = await screen.findByRole('button', { name: 'Retry' });
    up();
    button.focus();
    fireEvent.click(button);
    screen.getByLabelText('elsewhere').focus();
    await waitFor(() => expect(within(screen.getByTestId('block-layer')).getByText('Write spec')).toBeInTheDocument());
    expect(screen.getByLabelText('elsewhere')).toHaveFocus();
  });

  describe('once the planner has loaded', () => {
    const task: Task = {
      id: 't1', userId: 'u1', title: 'Spec task', priority: 2, sortOrder: 0,
      durationMs: 3_600_000, dueBy: '2026-01-10T17:00:00.000Z', minChunkMs: 1_800_000, maxChunkMs: 3_600_000,
      categoryId: null, status: 'pending', completedAt: null, createdAt: '', updatedAt: '',
    };
    const REFRESH = /^Couldn't refresh the schedule/;
    const note = () => screen.getByTestId('planner-refresh-note');

    /** A loaded planner whose API has since gone down, with a failed refetch behind it. */
    async function loadedThenDown() {
      const ctl = flakyApi([task]);
      ctl.up();
      renderWithProviders(<Planner now={() => NOW} />, { api: ctl.api });
      await waitFor(() => expect(within(screen.getByTestId('block-layer')).getByText('Write spec')).toBeInTheDocument());
      await screen.findByRole('button', { name: 'Edit Spec task' });
      const grid = screen.getByTestId('block-layer');
      return { ...ctl, grid, fail: async () => { ctl.goDown(); refetchOnFocus(); await waitFor(() => expect(note()).toHaveTextContent(REFRESH)); } };
    }

    it('a failed refetch keeps the grid and an open drawer with its typed text, and says so in a polite note', async () => {
      const { grid, fail } = await loadedThenDown();
      expect(note()).toBeEmptyDOMElement(); // the live region is there before its text
      expect(note()).toHaveAttribute('role', 'status');
      fireEvent.click(screen.getByRole('button', { name: 'Edit Spec task' }));
      const title = within(screen.getByTestId('task-drawer')).getByDisplayValue('Spec task');
      title.focus();
      fireEvent.change(title, { target: { value: 'Typed, not saved' } });
      expect(screen.getByTestId('hours-scroll')).not.toHaveClass('pb-[72px]');
      await fail();
      // Room to scroll the last hour out from under the floating note.
      expect(screen.getByTestId('hours-scroll')).toHaveClass('pb-[72px]');
      expect(screen.queryByRole('alert')).toBeNull();
      expect(screen.getByTestId('block-layer')).toBe(grid);
      expect(within(grid).getByText('Write spec')).toBeInTheDocument();
      expect(title).toBeInTheDocument();
      expect(title).toHaveValue('Typed, not saved');
      expect(title).toHaveFocus();
    });

    it('Retry in the note keeps an open drawer, and the note leaves with the next success', async () => {
      const { up, grid, fail } = await loadedThenDown();
      fireEvent.click(screen.getByRole('button', { name: 'Edit Spec task' }));
      await fail();
      up();
      const button = within(note()).getByRole('button', { name: 'Retry' });
      fireEvent.pointerDown(button); // the drawer closes on a press outside it
      button.focus();
      fireEvent.click(button);
      await waitFor(() => expect(note()).toBeEmptyDOMElement());
      expect(screen.getByTestId('task-drawer')).toBeInTheDocument();
      expect(screen.getByTestId('block-layer')).toBe(grid);
      expect(screen.getByTestId('planner-grid-pane')).toHaveFocus();
    });

    it('the note clears by itself when a later refetch works', async () => {
      const { up, fail } = await loadedThenDown();
      await fail();
      up();
      refetchOnFocus();
      await waitFor(() => expect(note()).toBeEmptyDOMElement());
      expect(document.body).toHaveFocus();
    });

    it('when only the tasks fail to refresh, the note says so; the grid, the listed tasks and a drawer with typed text stay', async () => {
      const { api, grid } = await loadedThenDown();
      fireEvent.click(screen.getByRole('button', { name: 'Edit Spec task' }));
      const title = within(screen.getByTestId('task-drawer')).getByDisplayValue('Spec task');
      fireEvent.change(title, { target: { value: 'Typed, not saved' } });
      vi.mocked(api.listTasks).mockImplementation(down);
      refetchOnFocus();
      await waitFor(() => expect(note()).toHaveTextContent("Couldn't refresh your tasks."));
      expect(screen.getByTestId('hours-scroll')).toHaveClass('pb-[72px]');
      expect(screen.getByTestId('block-layer')).toBe(grid);
      expect(screen.getByTestId('planner-task-panel')).toHaveTextContent('Spec task');
      expect(title).toHaveValue('Typed, not saved');
      vi.mocked(api.listTasks).mockImplementation(async () => [task]);
      const button = within(note()).getByRole('button', { name: 'Retry' });
      fireEvent.pointerDown(button); // the drawer closes on a press outside it
      fireEvent.click(button);
      await waitFor(() => expect(note()).toBeEmptyDOMElement());
      expect(title).toBeInTheDocument();
      expect(title).toHaveValue('Typed, not saved');
    });

    it('several failures at once are one note, naming the tasks too, with one Retry', async () => {
      const { up, fail } = await loadedThenDown();
      await fail();
      await waitFor(() => expect(note()).toHaveTextContent("Couldn't refresh the schedule or your tasks."));
      expect(screen.getAllByRole('button', { name: 'Retry' })).toHaveLength(1);
      up();
      fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
      await waitFor(() => expect(note()).toBeEmptyDOMElement());
    });

    it('a page of days that was never loaded says so, and the user can page back', async () => {
      const getSchedule = vi.fn(async (from?: string) => (from?.startsWith('2026-01-14') ? down() : blocks));
      renderWithProviders(<Planner now={() => NOW} />, { api: makeApi({ getSchedule }) });
      await waitFor(() => expect(within(screen.getByTestId('block-layer')).getByText('Write spec')).toBeInTheDocument());
      fireEvent.click(screen.getByRole('button', { name: /^next$/i }));
      await waitFor(() => expect(note()).toHaveTextContent("Couldn't load these days."));
      expect(within(note()).getByRole('button', { name: 'Retry' })).toBeInTheDocument();
      expect(screen.queryByRole('alert')).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: /^previous$/i }));
      await waitFor(() => expect(within(screen.getByTestId('block-layer')).getByText('Write spec')).toBeInTheDocument());
      await waitFor(() => expect(note()).toBeEmptyDOMElement());
    });
  });

  describe('when the tasks alone never loaded', () => {
    /** The days are here; each GET /tasks waits for its answer to be given by hand. */
    async function withTasksPending() {
      const answers: { resolve: (t: Task[]) => void; reject: (e: Error) => void }[] = [];
      const listTasks = vi.fn(() => new Promise<Task[]>((resolve, reject) => { answers.push({ resolve, reject }); }));
      const api = makeApi({ listTasks });
      renderWithProviders(<Planner now={() => NOW} />, { api });
      await waitFor(() => expect(within(screen.getByTestId('block-layer')).getByText('Write spec')).toBeInTheDocument());
      return { api, answers, fail: (i: number) => act(() => { answers[i]!.reject(new ApiError(500, 'internal_error', 'Internal Server Error')); }) };
    }
    const panel = () => screen.getByTestId('planner-task-panel');
    const note = () => screen.getByTestId('planner-refresh-note');

    it('the panel says it is loading, then that it failed: never that there are no tasks', async () => {
      const { answers, fail } = await withTasksPending();
      expect(panel()).toHaveTextContent('Loading your tasks…');
      expect(note()).toBeEmptyDOMElement();
      fail(0);
      await waitFor(() => expect(panel()).toHaveTextContent("Couldn't load your tasks."));
      expect(panel()).not.toHaveTextContent('No active tasks.');
      expect(note()).toHaveTextContent("Couldn't load your tasks.");
      expect(screen.queryByRole('alert')).toBeNull();
      // Retry asks for the tasks alone, and focus does not fall to <body> with the note.
      const button = within(note()).getByRole('button', { name: 'Retry' });
      button.focus();
      fireEvent.click(button);
      await waitFor(() => expect(panel()).toHaveTextContent('Loading your tasks…'));
      expect(screen.getByTestId('planner-grid-pane')).toHaveFocus();
      act(() => { answers[1]!.resolve([]); });
      await waitFor(() => expect(panel()).toHaveTextContent('No active tasks.'));
      expect(note()).toBeEmptyDOMElement();
    });

    it('the grid stays usable: a block is still moved and selected, and the days paged', async () => {
      const { api, fail } = await withTasksPending();
      fail(0);
      await waitFor(() => expect(note()).toHaveTextContent("Couldn't load your tasks."));
      const tile = screen.getAllByTestId('event-block').find((b) => b.textContent?.includes('Write spec'))!;
      const body = within(tile).getByTestId('block-body');
      body.focus();
      fireEvent.keyDown(body, { key: 'ArrowDown' });
      await waitFor(() => expect(api.updateScheduledBlock).toHaveBeenCalled());
      fireEvent.pointerDown(tile, { clientX: 40, clientY: 80, pointerId: 1 });
      fireEvent.pointerUp(tile, { clientX: 40, clientY: 80, pointerId: 1 });
      expect(screen.getByTestId('block-detail-card')).toHaveTextContent('Write spec');
      const asked = vi.mocked(api.getSchedule).mock.calls.length;
      fireEvent.click(screen.getByRole('button', { name: /^next$/i }));
      await waitFor(() => expect(vi.mocked(api.getSchedule).mock.calls.length).toBeGreaterThan(asked));
    });
  });

  it('a failed preview alone does not hide the grid, nor claim that everything fits', async () => {
    renderWithProviders(<Planner now={() => NOW} />, { api: makeApi({ getSchedulePreview: vi.fn(down) }) });
    await waitFor(() => expect(within(screen.getByTestId('block-layer')).getByText('Write spec')).toBeInTheDocument());
    await waitFor(() => expect(screen.getByTestId('planner-refresh-note')).toHaveTextContent("Couldn't refresh the schedule."));
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByTestId('unscheduled-warning')).toHaveTextContent("Couldn't check what fits");
    expect(screen.queryByText(/everything fits/i)).toBeNull();
  });

  it('until the preview answers, on the first load and on a Retry, the summary says it is checking', async () => {
    // Each request waits for its answer to be given by hand.
    const answers: { resolve: (p: SchedulePreview) => void; reject: (e: Error) => void }[] = [];
    const getSchedulePreview = vi.fn(() => new Promise<SchedulePreview>((resolve, reject) => { answers.push({ resolve, reject }); }));
    renderWithProviders(<Planner now={() => NOW} />, { api: makeApi({ getSchedulePreview }) });
    await waitFor(() => expect(within(screen.getByTestId('block-layer')).getByText('Write spec')).toBeInTheDocument());
    const card = screen.getByTestId('unscheduled-warning');
    const checking = () => {
      expect(card).toHaveTextContent('Checking what fits…');
      expect(within(card).getByTestId('unscheduled-count')).toHaveTextContent('–');
      // The days themselves are here: only the summary waits, and the grid is not pushed down.
      expect(screen.queryByText('Loading your days…')).toBeNull();
    };
    checking();
    act(() => { answers[0]!.reject(new ApiError(502, 'error', 'Bad gateway')); });
    await waitFor(() => expect(card).toHaveTextContent("Couldn't check what fits"));
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    await waitFor(checking);
    act(() => { answers[1]!.resolve(preview); });
    await waitFor(() => expect(card).toHaveTextContent("Couldn't schedule everything"));
  });
});
