import { describe, it, expect, vi, beforeEach } from 'vitest';
import { act, screen, waitFor } from '@testing-library/react';
import type { ComponentProps } from 'react';
import type { DndContext as DndContextType } from '@dnd-kit/core';
import type { Category, Habit, ScheduledBlock, Task } from '../../api/types';
import { renderWithProviders, fakeApiClient } from '../../test/fakes';
import { ApiError } from '../../api/client';
import { ToastProvider } from '../shell/ToastProvider';
import { PlannerWriteFeedback } from '../shell/PlannerWriteFeedback';
import { ENDED_SLOT_TEXT } from '../planner/endedSlot';
import { PANEL_TASK_DRAG_TYPE, DAY_COLUMN_DROP_TYPE } from '../planner/scheduleDrop';
import { Planner } from './Planner';

// jsdom cannot drive a real dnd-kit gesture (CLAUDE.md): capture the DndContext's handlers and call
// them with the shapes dnd-kit hands over, to check the drop's wiring around scheduleDropResult.
type DndProps = ComponentProps<typeof DndContextType>;
const dnd: { props: DndProps | null } = { props: null };
vi.mock('@dnd-kit/core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@dnd-kit/core')>();
  return {
    ...actual,
    DndContext: (props: DndProps) => {
      dnd.props = props;
      return <actual.DndContext {...props} />;
    },
  };
});

const NOW = Date.parse('2026-01-07T12:00:00.000Z'); // Wednesday, TZ=UTC
const TODAY = Date.parse('2026-01-07T00:00:00.000Z');
const TOMORROW = TODAY + 86_400_000;
const task: Task = { id: 't2', userId: 'u1', title: 'Inbox zero', priority: 2, sortOrder: 0, durationMs: 1_800_000, dueBy: '2026-01-10T17:00:00.000Z', minChunkMs: 1, maxChunkMs: 1, categoryId: null, status: 'pending', completedAt: null, createdAt: '', updatedAt: '' };

function makeApi(requireStartToTrack: boolean | undefined, over = {}) {
  return fakeApiClient({
    getSettings: vi.fn(async () => ({ requireStartToTrack, timezone: 'UTC', dayStartMinute: 0 })),
    getSchedule: vi.fn(async () => [] as ScheduledBlock[]),
    getCalendarEvents: vi.fn(async () => []),
    getSchedulePreview: vi.fn(async () => ({ blocks: [], unscheduled: [] })),
    listTasks: vi.fn(async () => [task]),
    listCategories: vi.fn(async () => [] as Category[]),
    listHabits: vi.fn(async () => [] as Habit[]),
    ...over,
  } as never);
}

/** A panel card released over a day column at its top (00:00), the pointer at y = 0. */
function dropOn(dayIndex: number, dayStartMs: number) {
  const active = { id: `panel-task:${task.id}`, data: { current: { type: PANEL_TASK_DRAG_TYPE, taskId: task.id } } };
  const over = { id: `day-col:${dayIndex}`, rect: { top: 0, height: 1000 }, data: { current: { type: DAY_COLUMN_DROP_TYPE, dayIndex, dayStartMs } } };
  act(() => { dnd.props!.onDragStart?.({ active } as never); });
  // The live pointer reading the drop is taken from (useLivePointerY's window listener).
  act(() => { window.dispatchEvent(new MouseEvent('pointermove', { clientY: 0 })); });
  act(() => { dnd.props!.onDragEnd?.({ active, over } as never); });
}

async function renderPlanner(api: ReturnType<typeof makeApi>) {
  renderWithProviders(<ToastProvider><PlannerWriteFeedback /><Planner now={() => NOW} /></ToastProvider>, { api });
  await waitFor(() => expect(screen.getByTestId('planner-task-panel')).toHaveTextContent('Inbox zero'));
  await waitFor(() => expect(api.getSettings).toHaveBeenCalled());
  // Let the settings answer land before the drop reads them.
  await act(async () => { await Promise.resolve(); });
}

describe('Planner: a task card dropped on a slot that has already ended', () => {
  beforeEach(() => { localStorage.removeItem('nr.plannerPanelHidden'); dnd.props = null; });

  it('manual tracking: nothing is sent, and a toast says why', async () => {
    const createScheduledBlock = vi.fn(async () => ({}));
    await renderPlanner(makeApi(true, { createScheduledBlock }));
    dropOn(0, TODAY); // 00:00–00:30 today, over by noon
    expect(await screen.findByTestId('toast')).toHaveTextContent(ENDED_SLOT_TEXT);
    expect(createScheduledBlock).not.toHaveBeenCalled();
  });

  it('manual tracking, a slot still to come: the block is created', async () => {
    const createScheduledBlock = vi.fn(async () => ({}));
    await renderPlanner(makeApi(true, { createScheduledBlock }));
    dropOn(1, TOMORROW);
    await waitFor(() => expect(createScheduledBlock).toHaveBeenCalledWith({
      taskId: 't2', startsAt: '2026-01-08T00:00:00.000Z', endsAt: '2026-01-08T00:30:00.000Z',
    }));
    expect(screen.queryByTestId('toast')).toBeNull();
  });

  it('automatic tracking: the past slot is created (it is the time log)', async () => {
    const createScheduledBlock = vi.fn(async () => ({}));
    await renderPlanner(makeApi(false, { createScheduledBlock }));
    dropOn(0, TODAY);
    await waitFor(() => expect(createScheduledBlock).toHaveBeenCalledTimes(1));
  });

  it('the server refusing anyway (400): its reason in a toast, and the placeholder goes', async () => {
    const createScheduledBlock = vi.fn(async () => { throw new ApiError(400, 'bad_request', 'That slot has already ended.'); });
    // Settings not loaded: the web lets it through and the server is the backstop.
    await renderPlanner(makeApi(undefined, { createScheduledBlock, getSettings: vi.fn(async () => { throw new ApiError(404, 'not_found', 'Settings not configured'); }) }));
    dropOn(0, TODAY);
    await waitFor(() => expect(createScheduledBlock).toHaveBeenCalledTimes(1));
    expect(await screen.findByTestId('toast')).toHaveTextContent('That slot has already ended.');
    await waitFor(() => expect(screen.queryByTestId('drop-placeholder')).toBeNull());
  });
});
