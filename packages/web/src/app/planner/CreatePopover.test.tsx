import { describe, it, expect, vi } from 'vitest';
import { act, screen, fireEvent, waitFor } from '@testing-library/react';
import { renderWithProviders, fakeApiClient } from '../../test/fakes';
import { CreatePopover, CREATE_BUSY_HINT } from './CreatePopover';
import { useCreateScheduledBlockMutation } from '../../api/queries';
import { ApiError } from '../../api/client';
import { ToastProvider } from '../shell/ToastProvider';
import { PlannerWriteFeedback } from '../shell/PlannerWriteFeedback';
import { SAVE_FAILED_NO_RESPONSE } from '../lib/saveError';
import { ENDED_SLOT_TEXT } from './endedSlot';

const DAY = Date.parse('2026-01-05T00:00:00.000Z'); // local midnight, TZ=UTC
// now fixed to 8 days before DAY so that localMidnight(now)+7d < DAY → due = DAY 23:59
const NOW_BEFORE_DAY = Date.parse('2025-12-28T00:00:00.000Z');
const baseProps = { dayStartMs: DAY, startMin: 540, topPct: 18.75, onClose: vi.fn(), now: () => NOW_BEFORE_DAY, zone: 'UTC' }; // 09:00

const fakeCategories = [
  { id: 'cat-default', userId: 'u1', name: 'Work', windows: null, isDefault: true, color: null },
  { id: 'cat-other', userId: 'u1', name: 'Personal', windows: null, isDefault: false, color: null },
];

describe('CreatePopover', () => {
  it('shows the snapped slot label and defaults to a 30-min event', () => {
    renderWithProviders(<CreatePopover {...baseProps} />, { api: fakeApiClient() });
    expect(screen.getByTestId('create-popover')).toBeInTheDocument();
    expect(screen.getByTestId('slot-label').textContent).toMatch(/^9:00 AM – 9:30 AM$/);
  });

  it('creates an event and closes', async () => {
    const onClose = vi.fn();
    const createCalendarEvent = vi.fn(async () => ({ id: 'e1' }));
    renderWithProviders(<CreatePopover {...baseProps} onClose={onClose} />, { api: fakeApiClient({ createCalendarEvent } as never) });
    fireEvent.change(screen.getByTestId('create-title'), { target: { value: 'Standup' } });
    fireEvent.click(screen.getByTestId('create-submit'));
    await waitFor(() => expect(createCalendarEvent).toHaveBeenCalledWith({
      title: 'Standup', startsAt: '2026-01-05T09:00:00.000Z', endsAt: '2026-01-05T09:30:00.000Z',
    }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it('creates a task pinned at the slot (min=max=duration, dueBy end of day, priority 4)', async () => {
    const onClose = vi.fn();
    const createTask = vi.fn(async () => ({ id: 't-9' }));
    const createScheduledBlock = vi.fn(async () => ({ id: 'b-9' }));
    renderWithProviders(<CreatePopover {...baseProps} onClose={onClose} />, { api: fakeApiClient({ createTask, createScheduledBlock } as never) });
    fireEvent.click(screen.getByTestId('mode-task'));
    fireEvent.change(screen.getByTestId('create-title'), { target: { value: 'Deep work' } });
    fireEvent.click(screen.getByRole('button', { name: 'increase slot' })); // 30 → 45 min
    fireEvent.click(screen.getByTestId('create-submit'));
    await waitFor(() => expect(createTask).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Deep work', durationMs: 2_700_000, minChunkMs: 2_700_000, maxChunkMs: 2_700_000, priority: 4,
      dueBy: new Date(DAY + (23 * 60 + 59) * 60_000).toISOString(),
    })));
    await waitFor(() => expect(createScheduledBlock).toHaveBeenCalledWith({
      taskId: 't-9', startsAt: '2026-01-05T09:00:00.000Z', endsAt: '2026-01-05T09:45:00.000Z',
    }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it('blocked mode creates a local blocked entry with the typed title', async () => {
    const onClose = vi.fn();
    const createCalendarEvent = vi.fn(async () => ({ id: 'e2' }));
    renderWithProviders(<CreatePopover {...baseProps} onClose={onClose} />, { api: fakeApiClient({ createCalendarEvent } as never) });
    fireEvent.click(screen.getByTestId('mode-blocked'));
    fireEvent.change(screen.getByTestId('create-title'), { target: { value: 'Gym' } });
    fireEvent.click(screen.getByTestId('create-submit'));
    await waitFor(() => expect(createCalendarEvent).toHaveBeenCalledWith({
      title: 'Gym', startsAt: '2026-01-05T09:00:00.000Z', endsAt: '2026-01-05T09:30:00.000Z', kind: 'blocked',
    }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it('blocked mode needs no title — it defaults to "Blocked"', async () => {
    const createCalendarEvent = vi.fn(async () => ({ id: 'e3' }));
    renderWithProviders(<CreatePopover {...baseProps} />, { api: fakeApiClient({ createCalendarEvent } as never) });
    fireEvent.click(screen.getByTestId('mode-blocked'));
    expect(screen.getByTestId('create-submit')).not.toBeDisabled();
    fireEvent.click(screen.getByTestId('create-submit'));
    await waitFor(() => expect(createCalendarEvent).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Blocked', kind: 'blocked',
    })));
  });

  it('event mode still posts without a kind override (plain event)', async () => {
    const createCalendarEvent = vi.fn(async () => ({ id: 'e4' }));
    renderWithProviders(<CreatePopover {...baseProps} />, { api: fakeApiClient({ createCalendarEvent } as never) });
    fireEvent.change(screen.getByTestId('create-title'), { target: { value: 'Standup' } });
    fireEvent.click(screen.getByTestId('create-submit'));
    await waitFor(() => {
      const calls = createCalendarEvent.mock.calls as unknown[][];
      const payload = (calls[0]?.[0] ?? {}) as Record<string, unknown>;
      expect(payload['kind']).toBeUndefined();
    });
  });

  it('switching back from blocked to task keeps the task flow intact', async () => {
    const createTask = vi.fn(async () => ({ id: 't-b' }));
    const createScheduledBlock = vi.fn(async () => ({ id: 'b-b' }));
    renderWithProviders(<CreatePopover {...baseProps} />, { api: fakeApiClient({ createTask, createScheduledBlock } as never) });
    fireEvent.click(screen.getByTestId('mode-blocked'));
    fireEvent.click(screen.getByTestId('mode-task'));
    expect(screen.getByTestId('create-due')).toBeInTheDocument();
    fireEvent.change(screen.getByTestId('create-title'), { target: { value: 'Back to tasks' } });
    fireEvent.click(screen.getByTestId('create-submit'));
    await waitFor(() => expect(createTask).toHaveBeenCalled());
  });

  it('disables Create on an empty title and closes on Escape', () => {
    const onClose = vi.fn();
    renderWithProviders(<CreatePopover {...baseProps} onClose={onClose} />, { api: fakeApiClient() });
    expect(screen.getByTestId('create-submit')).toBeDisabled();
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).toHaveBeenCalled();
  });

  it('keeps an Escape that a surface above it (the search palette) already handled', () => {
    const onClose = vi.fn();
    renderWithProviders(<CreatePopover {...baseProps} onClose={onClose} />, { api: fakeApiClient() });
    const handled = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    handled.preventDefault();
    document.dispatchEvent(handled);
    expect(onClose).not.toHaveBeenCalled();
  });

  it('caps the duration so the slot cannot extend past the 24:00 window end', () => {
    renderWithProviders(<CreatePopover {...baseProps} startMin={1425} />, { api: fakeApiClient() });
    expect(screen.getByTestId('slot-label').textContent).toMatch(/11:45 PM.*12:00 AM|23:45.*00:00/); // 23:45 – 24:00 (15 min max)
    fireEvent.click(screen.getByRole('button', { name: 'increase slot' }));
    expect(screen.getByTestId('slot-label').textContent).toMatch(/11:45 PM.*12:00 AM|23:45.*00:00/); // still capped at 15 min
  });

  it('pins an existing task at the slot instead of creating a new one', async () => {
    const onClose = vi.fn();
    const listTasks = vi.fn(async () => [
      { id: 't1', userId: 'u1', title: 'Existing job', priority: 2, durationMs: 3_600_000, dueBy: '2026-01-09T17:00:00.000Z', minChunkMs: 1, maxChunkMs: 1, categoryId: null, status: 'pending', createdAt: '', updatedAt: '' },
      { id: 't2', userId: 'u1', title: 'Done job', priority: 2, durationMs: 1, dueBy: '2026-01-09T17:00:00.000Z', minChunkMs: 1, maxChunkMs: 1, categoryId: null, status: 'completed', createdAt: '', updatedAt: '' },
    ]);
    const createTask = vi.fn();
    const createScheduledBlock = vi.fn(async () => ({ id: 'b-1' }));
    renderWithProviders(<CreatePopover {...baseProps} onClose={onClose} />, { api: fakeApiClient({ listTasks, createTask, createScheduledBlock } as never) });
    fireEvent.click(screen.getByTestId('mode-task'));
    await waitFor(() => expect(screen.getByRole('option', { name: 'Existing job' })).toBeInTheDocument());
    expect(screen.queryByRole('option', { name: 'Done job' })).not.toBeInTheDocument(); // completed filtered out
    fireEvent.change(screen.getByTestId('task-select'), { target: { value: 't1' } });
    expect(screen.queryByTestId('create-title')).not.toBeInTheDocument(); // title hidden for existing
    const submit = screen.getByTestId('create-submit');
    expect(submit).not.toBeDisabled();
    expect(submit).toHaveTextContent(/schedule task/i);
    fireEvent.click(submit);
    await waitFor(() => expect(createScheduledBlock).toHaveBeenCalledWith({
      taskId: 't1', startsAt: '2026-01-05T09:00:00.000Z', endsAt: '2026-01-05T09:30:00.000Z',
    }));
    expect(createTask).not.toHaveBeenCalled();
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it('picker defaults to "new task" and keeps the create flow', async () => {
    const listTasks = vi.fn(async () => []);
    const createTask = vi.fn(async () => ({ id: 't-9' }));
    const createScheduledBlock = vi.fn(async () => ({ id: 'b-9' }));
    renderWithProviders(<CreatePopover {...baseProps} />, { api: fakeApiClient({ listTasks, createTask, createScheduledBlock } as never) });
    fireEvent.click(screen.getByTestId('mode-task'));
    expect((screen.getByTestId('task-select') as HTMLSelectElement).value).toBe('');
    expect(screen.getByTestId('create-title')).toBeInTheDocument();
    fireEvent.change(screen.getByTestId('create-title'), { target: { value: 'Fresh' } });
    fireEvent.click(screen.getByTestId('create-submit'));
    await waitFor(() => expect(createTask).toHaveBeenCalled());
  });

  it('default align renders left-1 class', () => {
    renderWithProviders(<CreatePopover {...baseProps} />, { api: fakeApiClient() });
    const popover = screen.getByTestId('create-popover');
    expect(popover.className).toContain('left-1');
    expect(popover.className).not.toContain('right-1');
  });

  it('align="right" renders right-1 and not left-1', () => {
    renderWithProviders(<CreatePopover {...baseProps} align="right" />, { api: fakeApiClient() });
    const popover = screen.getByTestId('create-popover');
    expect(popover.className).toContain('right-1');
    expect(popover.className).not.toContain('left-1');
  });

  it('the Event / Task / Blocked segments report which one is active', () => {
    renderWithProviders(<CreatePopover {...baseProps} />, { api: fakeApiClient() });
    expect(screen.getByRole('group', { name: 'Entry type' })).toBeInTheDocument();
    expect(screen.getByTestId('mode-event')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('mode-task')).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(screen.getByTestId('mode-blocked'));
    expect(screen.getByTestId('mode-blocked')).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByTestId('mode-event')).toHaveAttribute('aria-pressed', 'false');
  });

  it('popover has w-[340px] width class', () => {
    renderWithProviders(<CreatePopover {...baseProps} />, { api: fakeApiClient() });
    const popover = screen.getByTestId('create-popover');
    expect(popover.className).toContain('w-[340px]');
  });

  // --- Task 1: new task fields ---

  it('task mode (new task) shows due/category/after fields; event mode hides them', async () => {
    const listCategories = vi.fn(async () => fakeCategories);
    renderWithProviders(<CreatePopover {...baseProps} />, { api: fakeApiClient({ listCategories } as never) });
    // event mode: fields absent
    expect(screen.queryByTestId('create-due')).not.toBeInTheDocument();
    expect(screen.queryByTestId('create-category')).not.toBeInTheDocument();
    expect(screen.queryByTestId('create-after')).not.toBeInTheDocument();
    // switch to task mode
    fireEvent.click(screen.getByTestId('mode-task'));
    // due date prefilled to 2026-01-05T23:59
    const dueInput = screen.getByTestId('create-due') as HTMLInputElement;
    expect(dueInput).toBeInTheDocument();
    expect(dueInput.value).toBe('2026-01-05T23:59');
    // after defaults to empty
    const afterInput = screen.getByTestId('create-after') as HTMLInputElement;
    expect(afterInput).toBeInTheDocument();
    expect(afterInput.value).toBe('');
    // category select present
    expect(screen.getByTestId('create-category')).toBeInTheDocument();
  });

  it('task mode: existing-task selection hides due/category/after fields', async () => {
    const listTasks = vi.fn(async () => [
      { id: 't1', userId: 'u1', title: 'Some task', priority: 2, durationMs: 3_600_000, dueBy: '2026-01-09T17:00:00.000Z', minChunkMs: 1, maxChunkMs: 1, categoryId: null, status: 'pending', createdAt: '', updatedAt: '' },
    ]);
    const listCategories = vi.fn(async () => fakeCategories);
    renderWithProviders(<CreatePopover {...baseProps} />, { api: fakeApiClient({ listTasks, listCategories } as never) });
    fireEvent.click(screen.getByTestId('mode-task'));
    // wait for task to load
    await waitFor(() => expect(screen.getByRole('option', { name: 'Some task' })).toBeInTheDocument());
    // new-task fields visible before selecting
    expect(screen.getByTestId('create-due')).toBeInTheDocument();
    // select existing task
    fireEvent.change(screen.getByTestId('task-select'), { target: { value: 't1' } });
    // fields hidden when existing task selected
    expect(screen.queryByTestId('create-due')).not.toBeInTheDocument();
    expect(screen.queryByTestId('create-category')).not.toBeInTheDocument();
    expect(screen.queryByTestId('create-after')).not.toBeInTheDocument();
  });

  it('category select default-selects the isDefault category once loaded', async () => {
    const listCategories = vi.fn(async () => fakeCategories);
    renderWithProviders(<CreatePopover {...baseProps} />, { api: fakeApiClient({ listCategories } as never) });
    fireEvent.click(screen.getByTestId('mode-task'));
    await waitFor(() => {
      const sel = screen.getByTestId('create-category') as HTMLSelectElement;
      expect(sel.value).toBe('cat-default');
    });
  });

  it('submitting with edited due/after/category sends them in the createTask payload', async () => {
    const onClose = vi.fn();
    const createTask = vi.fn(async () => ({ id: 't-new' }));
    const createScheduledBlock = vi.fn(async () => ({ id: 'b-new' }));
    const listCategories = vi.fn(async () => fakeCategories);
    renderWithProviders(<CreatePopover {...baseProps} onClose={onClose} />, {
      api: fakeApiClient({ createTask, createScheduledBlock, listCategories } as never),
    });
    fireEvent.click(screen.getByTestId('mode-task'));
    fireEvent.change(screen.getByTestId('create-title'), { target: { value: 'Focused block' } });
    // wait for category to load and default-select
    await waitFor(() => {
      const sel = screen.getByTestId('create-category') as HTMLSelectElement;
      expect(sel.value).toBe('cat-default');
    });
    // change due date
    fireEvent.change(screen.getByTestId('create-due'), { target: { value: '2026-01-06T12:00' } });
    // set schedule after
    fireEvent.change(screen.getByTestId('create-after'), { target: { value: '2026-01-05T10:00' } });
    // change category
    fireEvent.change(screen.getByTestId('create-category'), { target: { value: 'cat-other' } });
    fireEvent.click(screen.getByTestId('create-submit'));
    await waitFor(() => expect(createTask).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Focused block',
      dueBy: '2026-01-06T12:00:00.000Z',
      notBefore: '2026-01-05T10:00:00.000Z',
      categoryId: 'cat-other',
    })));
    await waitFor(() => expect(createScheduledBlock).toHaveBeenCalledWith({
      taskId: 't-new', startsAt: '2026-01-05T09:00:00.000Z', endsAt: '2026-01-05T09:30:00.000Z',
    }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
  });

  it('submitting without editing the due date sends the default end-of-day ISO (unchanged existing test path)', async () => {
    // this mirrors the existing "creates a task pinned at the slot" test but verifies
    // the dueBy value even with the new fields wired in (no categories stub → empty select)
    const createTask = vi.fn(async () => ({ id: 't-x' }));
    const createScheduledBlock = vi.fn(async () => ({ id: 'b-x' }));
    renderWithProviders(<CreatePopover {...baseProps} />, { api: fakeApiClient({ createTask, createScheduledBlock } as never) });
    fireEvent.click(screen.getByTestId('mode-task'));
    fireEvent.change(screen.getByTestId('create-title'), { target: { value: 'Quick task' } });
    fireEvent.click(screen.getByTestId('create-submit'));
    await waitFor(() => expect(createTask).toHaveBeenCalledWith(expect.objectContaining({
      dueBy: new Date(DAY + (23 * 60 + 59) * 60_000).toISOString(),
    })));
  });

  it('categoryId is omitted from payload when no category is selected (categories unresolved)', async () => {
    const createTask = vi.fn(async () => ({ id: 't-y' }));
    const createScheduledBlock = vi.fn(async () => ({ id: 'b-y' }));
    // no listCategories stub → query rejects → categories empty
    renderWithProviders(<CreatePopover {...baseProps} />, { api: fakeApiClient({ createTask, createScheduledBlock } as never) });
    fireEvent.click(screen.getByTestId('mode-task'));
    fireEvent.change(screen.getByTestId('create-title'), { target: { value: 'No cat' } });
    fireEvent.click(screen.getByTestId('create-submit'));
    await waitFor(() => {
      const calls = createTask.mock.calls as unknown[][];
      const call = calls[0]?.[0] as Record<string, unknown> | undefined;
      expect(call).toBeDefined();
      expect((call as Record<string, unknown>)['categoryId']).toBeUndefined();
    });
  });
});

describe('CreatePopover due-date guard', () => {
  it('Enter on the title does not submit when the due date is cleared', async () => {
    const createTask = vi.fn();
    renderWithProviders(<CreatePopover {...baseProps} />, { api: fakeApiClient({ createTask, listCategories: vi.fn(async () => []) } as never) });
    fireEvent.click(screen.getByTestId('mode-task'));
    fireEvent.change(screen.getByTestId('create-title'), { target: { value: 'No due' } });
    fireEvent.change(screen.getByTestId('create-due'), { target: { value: '' } });
    fireEvent.keyDown(screen.getByTestId('create-title'), { key: 'Enter' });
    expect(createTask).not.toHaveBeenCalled();
    expect(screen.getByTestId('create-submit')).toBeDisabled();
  });
});

describe('CreatePopover due-default: week-out rule', () => {
  it('clicking today\'s column → due defaults to today+7d at 23:59', () => {
    // now = DAY (Jan 5) → today+7d = Jan 12; max(Jan5, Jan12) = Jan12 23:59
    renderWithProviders(
      <CreatePopover zone="UTC" dayStartMs={DAY} startMin={540} topPct={18} onClose={vi.fn()} now={() => DAY} />,
      { api: fakeApiClient() },
    );
    fireEvent.click(screen.getByTestId('mode-task'));
    const dueInput = screen.getByTestId('create-due') as HTMLInputElement;
    expect(dueInput.value).toBe('2026-01-12T23:59');
  });

  it('clicking a column 10 days out → due defaults to that day at 23:59 (max guard)', () => {
    // dayStartMs = Jan 15; now = Jan 5 → now+7d = Jan 12 < Jan 15 → due = Jan 15 23:59
    const TEN_DAYS_OUT = Date.parse('2026-01-15T00:00:00.000Z');
    renderWithProviders(
      <CreatePopover zone="UTC" dayStartMs={TEN_DAYS_OUT} startMin={540} topPct={18} onClose={vi.fn()} now={() => DAY} />,
      { api: fakeApiClient() },
    );
    fireEvent.click(screen.getByTestId('mode-task'));
    const dueInput = screen.getByTestId('create-due') as HTMLInputElement;
    expect(dueInput.value).toBe('2026-01-15T23:59');
  });
});

describe('CreatePopover outside-dismiss', () => {
  it('the desktop popover still dismisses on an outside pointerdown', () => {
    const onClose = vi.fn();
    renderWithProviders(<CreatePopover {...baseProps} onClose={onClose} />, { api: fakeApiClient() });
    fireEvent.pointerDown(document.body);
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});

describe('CreatePopover as a bottom sheet', () => {
  it('compact renders plain content — the Sheet owns the chrome', () => {
    renderWithProviders(<CreatePopover {...baseProps} compact />, { api: fakeApiClient() });
    const popover = screen.getByTestId('create-popover');
    // No self-positioning: a form that positions itself cannot be dismissed by a backdrop it
    // does not have. The host Sheet supplies fixed/bottom-0/z-50/backdrop/✕/Escape.
    expect(popover.className).not.toContain('fixed');
    expect(popover.className).not.toContain('absolute');
    expect(popover.className).not.toContain('bottom-0');
    expect(popover.className).not.toContain('w-[340px]');
    expect(popover.style.top).toBe('');
  });

  it('compact installs no outside-dismiss of its own', () => {
    // The bug the user hit: a pointerdown-outside close unmounts the form BEFORE the tap's
    // click, and that click then lands on the day column and re-opens the form at a new slot.
    const onClose = vi.fn();
    renderWithProviders(<CreatePopover {...baseProps} compact onClose={onClose} />, { api: fakeApiClient() });
    fireEvent.mouseDown(document.body);
    fireEvent.pointerDown(document.body);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(onClose).not.toHaveBeenCalled();
  });

  it('compact ignores the anchored align rule', () => {
    renderWithProviders(<CreatePopover {...baseProps} compact align="right" />, { api: fakeApiClient() });
    const popover = screen.getByTestId('create-popover');
    expect(popover.className).not.toContain('right-1');
    expect(popover.className).not.toContain('left-1');
  });

  it('compact keeps the same form and the snapped slot', () => {
    renderWithProviders(<CreatePopover {...baseProps} compact />, { api: fakeApiClient() });
    expect(screen.getByTestId('slot-label').textContent).toMatch(/^9:00 AM – 9:30 AM$/);
    expect(screen.getByTestId('mode-event')).toBeInTheDocument();
    expect(screen.getByTestId('mode-task')).toBeInTheDocument();
    expect(screen.getByTestId('mode-blocked')).toBeInTheDocument();
    expect(screen.getByTestId('create-submit')).toBeInTheDocument();
  });
});

describe('CreatePopover in the settings zone', () => {
  // New York midnight of Mon Jan 5 2026 (EST, UTC-5).
  const NY_DAY = Date.parse('2026-01-05T05:00:00.000Z');

  it('interprets typed due / schedule-after in the settings zone', async () => {
    const createTask = vi.fn(async () => ({ id: 't-ny' }));
    const createScheduledBlock = vi.fn(async () => ({ id: 'b-ny' }));
    renderWithProviders(
      <CreatePopover dayStartMs={NY_DAY} startMin={540} topPct={18} onClose={vi.fn()} now={() => NY_DAY} zone="America/New_York" />,
      { api: fakeApiClient({ createTask, createScheduledBlock, listCategories: vi.fn(async () => []) } as never) },
    );
    fireEvent.click(screen.getByTestId('mode-task'));
    fireEvent.change(screen.getByTestId('create-title'), { target: { value: 'NY task' } });
    fireEvent.change(screen.getByTestId('create-due'), { target: { value: '2026-01-06T12:00' } });
    fireEvent.change(screen.getByTestId('create-after'), { target: { value: '2026-01-05T10:00' } });
    fireEvent.click(screen.getByTestId('create-submit'));
    await waitFor(() => expect(createTask).toHaveBeenCalledWith(expect.objectContaining({
      dueBy: '2026-01-06T17:00:00.000Z', notBefore: '2026-01-05T15:00:00.000Z',
    })));
  });
});

describe('CreatePopover due-default in the settings zone', () => {
  const NY_DAY = Date.parse('2026-01-05T05:00:00.000Z'); // New York midnight, Mon Jan 5

  it('New York: defaults to +7 days at 23:59 New York time (not 18:59 from a UTC midnight)', async () => {
    const createTask = vi.fn(async () => ({ id: 't-d' }));
    const createScheduledBlock = vi.fn(async () => ({ id: 'b-d' }));
    renderWithProviders(
      <CreatePopover dayStartMs={NY_DAY} startMin={540} topPct={18} onClose={vi.fn()} now={() => NY_DAY} zone="America/New_York" />,
      { api: fakeApiClient({ createTask, createScheduledBlock, listCategories: vi.fn(async () => []) } as never) },
    );
    fireEvent.click(screen.getByTestId('mode-task'));
    expect(screen.getByTestId('create-due')).toHaveValue('2026-01-12T23:59');
    fireEvent.change(screen.getByTestId('create-title'), { target: { value: 'D' } });
    fireEvent.click(screen.getByTestId('create-submit'));
    await waitFor(() => expect(createTask).toHaveBeenCalledWith(expect.objectContaining({ dueBy: '2026-01-13T04:59:00.000Z' })));
  });

  it('New York: a column past the week-out day defaults to that day at 23:59', () => {
    const jan15 = Date.parse('2026-01-15T05:00:00.000Z');
    renderWithProviders(
      <CreatePopover dayStartMs={jan15} startMin={540} topPct={18} onClose={vi.fn()} now={() => NY_DAY} zone="America/New_York" />,
      { api: fakeApiClient() },
    );
    fireEvent.click(screen.getByTestId('mode-task'));
    expect(screen.getByTestId('create-due')).toHaveValue('2026-01-15T23:59');
  });

  it('Tokyo: "today" is the Tokyo calendar day', () => {
    const tokyoJan6 = Date.parse('2026-01-05T15:00:00.000Z'); // Tokyo midnight, Tue Jan 6
    renderWithProviders(
      <CreatePopover dayStartMs={tokyoJan6} startMin={540} topPct={18} onClose={vi.fn()} now={() => Date.parse('2026-01-05T20:00:00.000Z')} zone="Asia/Tokyo" />,
      { api: fakeApiClient() },
    );
    fireEvent.click(screen.getByTestId('mode-task'));
    expect(screen.getByTestId('create-due')).toHaveValue('2026-01-13T23:59');
  });

  it('DST: +7 calendar days across the New York spring-forward', () => {
    const sat = Date.parse('2026-03-07T05:00:00.000Z'); // New York midnight, Sat Mar 7 (EST)
    renderWithProviders(
      <CreatePopover dayStartMs={sat} startMin={23 * 60} topPct={18} onClose={vi.fn()} now={() => Date.parse('2026-03-08T04:30:00.000Z')} zone="America/New_York" />,
      { api: fakeApiClient() },
    );
    fireEvent.click(screen.getByTestId('mode-task'));
    expect(screen.getByTestId('create-due')).toHaveValue('2026-03-14T23:59');
  });

  it('a shifted day-start column (03:00) defaults to 23:59 of the slot day, not 02:59 the next day', () => {
    const col = Date.parse('2026-01-15T03:00:00.000Z'); // 03:00 column anchor (UTC settings)
    renderWithProviders(
      <CreatePopover dayStartMs={col} startMin={60} topPct={18} onClose={vi.fn()} now={() => DAY} zone="UTC" />,
      { api: fakeApiClient() },
    );
    fireEvent.click(screen.getByTestId('mode-task'));
    expect(screen.getByTestId('create-due')).toHaveValue('2026-01-15T23:59');
  });

  it('re-seeds the untouched default due although the clock crossed midnight since it was seeded', () => {
    let clock = Date.parse('2026-01-05T23:59:00.000Z'); // 23:59 in the (UTC) fallback zone
    const props = { dayStartMs: DAY, startMin: 540, topPct: 18, onClose: vi.fn(), now: () => clock };
    const { rerender } = renderWithProviders(<CreatePopover {...props} zone="UTC" />, { api: fakeApiClient() });
    fireEvent.click(screen.getByTestId('mode-task'));
    expect(screen.getByTestId('create-due')).toHaveValue('2026-01-12T23:59');
    clock = Date.parse('2026-01-06T00:01:00.000Z'); // the zone lands after midnight — Jan 6 09:01 in Tokyo
    rerender(<CreatePopover {...props} zone="Asia/Tokyo" />);
    expect(screen.getByTestId('create-due')).toHaveValue('2026-01-13T23:59');
  });

  it('re-seeds an untouched default due when the zone resolves after opening; keeps an edited one', () => {
    const now = () => Date.parse('2026-01-05T02:00:00.000Z'); // Jan 5 in UTC, still Jan 4 in New York
    const col = Date.parse('2026-01-04T05:00:00.000Z'); // New York midnight, Sun Jan 4
    const { rerender } = renderWithProviders(
      <CreatePopover dayStartMs={col} startMin={540} topPct={18} onClose={vi.fn()} now={now} zone="UTC" />,
      { api: fakeApiClient() },
    );
    fireEvent.click(screen.getByTestId('mode-task'));
    expect(screen.getByTestId('create-due')).toHaveValue('2026-01-12T23:59');
    rerender(<CreatePopover dayStartMs={col} startMin={540} topPct={18} onClose={vi.fn()} now={now} zone="America/New_York" />);
    expect(screen.getByTestId('create-due')).toHaveValue('2026-01-11T23:59');
    // A due the user typed is kept as typed when the zone changes again.
    fireEvent.change(screen.getByTestId('create-due'), { target: { value: '2026-01-20T10:00' } });
    rerender(<CreatePopover dayStartMs={col} startMin={540} topPct={18} onClose={vi.fn()} now={now} zone="Asia/Tokyo" />);
    expect(screen.getByTestId('create-due')).toHaveValue('2026-01-20T10:00');
  });
});

describe('CreatePopover failures are shown once (U3)', () => {
  it('pinning an existing task that fails shows the inline error and no shell toast on top of it', async () => {
    const listTasks = vi.fn(async () => [
      { id: 't1', userId: 'u1', title: 'Existing job', priority: 2, durationMs: 3_600_000, dueBy: '2026-01-09T17:00:00.000Z', minChunkMs: 1, maxChunkMs: 1, categoryId: null, status: 'pending', createdAt: '', updatedAt: '' },
    ]);
    const createScheduledBlock = vi.fn(async () => { throw new ApiError(404, 'not_found', 'Task t1 not found'); });
    renderWithProviders(
      <ToastProvider><PlannerWriteFeedback /><CreatePopover {...baseProps} /></ToastProvider>,
      { api: fakeApiClient({ listTasks, createScheduledBlock } as never) },
    );
    fireEvent.click(screen.getByTestId('mode-task'));
    await waitFor(() => expect(screen.getByRole('option', { name: 'Existing job' })).toBeInTheDocument());
    fireEvent.change(screen.getByTestId('task-select'), { target: { value: 't1' } });
    fireEvent.click(screen.getByTestId('create-submit'));
    await waitFor(() => expect(screen.getByTestId('create-error')).toHaveTextContent('Task t1 not found'));
    expect(screen.queryByTestId('toast')).toBeNull();
  });
});

describe('CreatePopover shows a network failure inline too (W2b)', () => {
  it('a POST that never reached the server reads like any failed save', async () => {
    const createCalendarEvent = vi.fn(async () => { throw new TypeError('Failed to fetch'); });
    renderWithProviders(<CreatePopover {...baseProps} />, { api: fakeApiClient({ createCalendarEvent } as never) });
    fireEvent.change(screen.getByTestId('create-title'), { target: { value: 'Standup' } });
    fireEvent.click(screen.getByTestId('create-submit'));
    await waitFor(() => expect(screen.getByTestId('create-error')).toHaveTextContent(SAVE_FAILED_NO_RESPONSE));
  });
});

describe('CreatePopover while the same task is already being scheduled (W3)', () => {
  it('disables "Schedule task" and says why, until the other drop lands', async () => {
    let release!: (v: unknown) => void;
    const createScheduledBlock = vi.fn(() => new Promise((res) => { release = res; }));
    const listTasks = vi.fn(async () => [
      { id: 't1', userId: 'u1', title: 'Existing job', priority: 2, durationMs: 3_600_000, dueBy: '2026-01-09T17:00:00.000Z', minChunkMs: 1, maxChunkMs: 1, categoryId: null, status: 'pending', createdAt: '', updatedAt: '' },
      { id: 't2', userId: 'u1', title: 'Other job', priority: 2, durationMs: 3_600_000, dueBy: '2026-01-09T17:00:00.000Z', minChunkMs: 1, maxChunkMs: 1, categoryId: null, status: 'pending', createdAt: '', updatedAt: '' },
    ]);
    // The task panel's drop of t1, still waiting for the server.
    function PanelDrop() {
      const m = useCreateScheduledBlockMutation();
      return <button type="button" onClick={() => m.mutate({ taskId: 't1', startsAt: 'S', endsAt: 'E' })}>drop t1</button>;
    }
    renderWithProviders(<><PanelDrop /><CreatePopover {...baseProps} /></>, { api: fakeApiClient({ listTasks, createScheduledBlock } as never) });
    fireEvent.click(screen.getByText('drop t1'));
    await waitFor(() => expect(createScheduledBlock).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByTestId('mode-task'));
    await waitFor(() => expect(screen.getByRole('option', { name: 'Existing job' })).toBeInTheDocument());
    fireEvent.change(screen.getByTestId('task-select'), { target: { value: 't1' } });
    const submit = screen.getByTestId('create-submit');
    expect(submit).toBeDisabled();
    const hint = screen.getByTestId('create-busy-hint');
    expect(hint).toHaveTextContent(CREATE_BUSY_HINT);
    expect(submit).toHaveAccessibleDescription(CREATE_BUSY_HINT);
    // Another task is not affected.
    fireEvent.change(screen.getByTestId('task-select'), { target: { value: 't2' } });
    expect(screen.getByTestId('create-submit')).not.toBeDisabled();
    expect(screen.queryByTestId('create-busy-hint')).toBeNull();
    fireEvent.change(screen.getByTestId('task-select'), { target: { value: 't1' } });
    release({ id: 'n1' });
    await waitFor(() => expect(screen.getByTestId('create-submit')).not.toBeDisabled());
    expect(screen.queryByTestId('create-busy-hint')).toBeNull();
  });
});

describe('CreatePopover busy hint is about OTHER writes only (round 3)', () => {
  it('its own pin waiting for the server shows no "already being scheduled" hint', async () => {
    const createScheduledBlock = vi.fn(() => new Promise(() => {}));
    const listTasks = vi.fn(async () => [
      { id: 't1', userId: 'u1', title: 'Existing job', priority: 2, durationMs: 3_600_000, dueBy: '2026-01-09T17:00:00.000Z', minChunkMs: 1, maxChunkMs: 1, categoryId: null, status: 'pending', createdAt: '', updatedAt: '' },
    ]);
    renderWithProviders(<CreatePopover {...baseProps} />, { api: fakeApiClient({ listTasks, createScheduledBlock } as never) });
    fireEvent.click(screen.getByTestId('mode-task'));
    await waitFor(() => expect(screen.getByRole('option', { name: 'Existing job' })).toBeInTheDocument());
    fireEvent.change(screen.getByTestId('task-select'), { target: { value: 't1' } });
    fireEvent.click(screen.getByTestId('create-submit'));
    await waitFor(() => expect(createScheduledBlock).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByTestId('create-submit')).toBeDisabled()); // its own pending state
    expect(screen.queryByTestId('create-busy-hint')).toBeNull();
  });
});

describe('CreatePopover on a slot that has already ended (manual tracking)', () => {
  // NOW is 12:00 on DAY; the default slot is 09:00–09:30, over and done with.
  const NOW_ON_DAY = DAY + 12 * 3_600_000;
  const props = { ...baseProps, now: () => NOW_ON_DAY };
  const existing = [{ id: 't1', userId: 'u1', title: 'Existing job', priority: 2, durationMs: 3_600_000, dueBy: '2026-01-09T17:00:00.000Z', minChunkMs: 1, maxChunkMs: 1, categoryId: null, status: 'pending', createdAt: '', updatedAt: '' }];
  const api = (requireStartToTrack: boolean | undefined, over = {}) => fakeApiClient({
    getSettings: vi.fn(async () => ({ requireStartToTrack, timezone: 'UTC', dayStartMinute: 0 })),
    listTasks: vi.fn(async () => existing),
    ...over,
  } as never);

  it('task mode, new task: says why and disables Create — no task is created, no block sent', async () => {
    const createTask = vi.fn(async () => ({ id: 't-9', title: 'Deep work' }));
    const createScheduledBlock = vi.fn(async () => ({ id: 'b-9' }));
    renderWithProviders(<CreatePopover {...props} />, { api: api(true, { createTask, createScheduledBlock }) });
    fireEvent.click(screen.getByTestId('mode-task'));
    fireEvent.change(screen.getByTestId('create-title'), { target: { value: 'Deep work' } });
    expect(await screen.findByTestId('ended-slot-error')).toHaveTextContent(ENDED_SLOT_TEXT);
    expect(screen.getByTestId('create-submit')).toBeDisabled();
    // Enter in the title field submits too: it must not slip past the disabled button.
    fireEvent.keyDown(screen.getByTestId('create-title'), { key: 'Enter' });
    expect(createTask).not.toHaveBeenCalled();
    expect(createScheduledBlock).not.toHaveBeenCalled();
  });

  it('task mode, an existing task: refused the same way', async () => {
    renderWithProviders(<CreatePopover {...props} />, { api: api(true) });
    fireEvent.click(screen.getByTestId('mode-task'));
    await waitFor(() => expect(screen.getByRole('option', { name: 'Existing job' })).toBeInTheDocument());
    fireEvent.change(screen.getByTestId('task-select'), { target: { value: 't1' } });
    expect(await screen.findByTestId('ended-slot-error')).toBeInTheDocument();
    expect(screen.getByTestId('create-submit')).toBeDisabled();
  });

  it('event and blocked modes are untouched: a past calendar entry is a legitimate record', async () => {
    renderWithProviders(<CreatePopover {...props} />, { api: api(true) });
    await waitFor(() => expect(screen.getByTestId('create-popover')).toBeInTheDocument());
    fireEvent.change(screen.getByTestId('create-title'), { target: { value: 'Standup' } });
    expect(screen.queryByTestId('ended-slot-error')).toBeNull();
    expect(screen.getByTestId('create-submit')).not.toBeDisabled();
    fireEvent.click(screen.getByTestId('mode-blocked'));
    expect(screen.queryByTestId('ended-slot-error')).toBeNull();
  });

  it('automatic tracking: the same past slot is allowed (it is the time log)', async () => {
    const createScheduledBlock = vi.fn(async () => ({ id: 'b-9' }));
    const getSettings = vi.fn(async () => ({ requireStartToTrack: false, timezone: 'UTC', dayStartMinute: 0 }));
    renderWithProviders(<CreatePopover {...props} />, { api: api(false, { createScheduledBlock, getSettings }) });
    await waitFor(() => expect(getSettings).toHaveBeenCalled());
    fireEvent.click(screen.getByTestId('mode-task'));
    await waitFor(() => expect(screen.getByRole('option', { name: 'Existing job' })).toBeInTheDocument());
    fireEvent.change(screen.getByTestId('task-select'), { target: { value: 't1' } });
    expect(screen.queryByTestId('ended-slot-error')).toBeNull();
    fireEvent.click(screen.getByTestId('create-submit'));
    await waitFor(() => expect(createScheduledBlock).toHaveBeenCalledTimes(1));
  });

  it('a slot stretched past now is allowed again (the reason is derived, not latched)', async () => {
    // 11:30–12:00 ends exactly now (refused); one step longer, 11:30–12:15, is still to end.
    renderWithProviders(<CreatePopover {...props} startMin={690} />, { api: api(true) });
    fireEvent.click(screen.getByTestId('mode-task'));
    fireEvent.change(screen.getByTestId('create-title'), { target: { value: 'Deep work' } });
    expect(await screen.findByTestId('ended-slot-error')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'increase slot' }));
    expect(screen.queryByTestId('ended-slot-error')).toBeNull();
    expect(screen.getByTestId('create-submit')).not.toBeDisabled();
  });

  it('the server still refusing (400) shows its reason inline', async () => {
    const createScheduledBlock = vi.fn(async () => { throw new ApiError(400, 'bad_request', ENDED_SLOT_TEXT); });
    // Settings not loaded: the web lets it through, the server refuses.
    renderWithProviders(<CreatePopover {...props} />, { api: fakeApiClient({ listTasks: vi.fn(async () => existing), createScheduledBlock } as never) });
    fireEvent.click(screen.getByTestId('mode-task'));
    await waitFor(() => expect(screen.getByRole('option', { name: 'Existing job' })).toBeInTheDocument());
    fireEvent.change(screen.getByTestId('task-select'), { target: { value: 't1' } });
    fireEvent.click(screen.getByTestId('create-submit'));
    await waitFor(() => expect(screen.getByTestId('create-error')).toHaveTextContent(ENDED_SLOT_TEXT));
  });
});

describe('CreatePopover when the slot ends while it is open (manual tracking)', () => {
  it('the reason appears on its own at the slot end, and the disabled Create button is described by it', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      // 11:30–12:00 with the clock at 11:50: still to end when the popover opens.
      let clock = DAY + (11 * 60 + 50) * 60_000;
      const getSettings = vi.fn(async () => ({ requireStartToTrack: true, timezone: 'UTC', dayStartMinute: 0 }));
      renderWithProviders(<CreatePopover {...baseProps} startMin={690} now={() => clock} />, { api: fakeApiClient({ getSettings } as never) });
      fireEvent.click(screen.getByTestId('mode-task'));
      fireEvent.change(screen.getByTestId('create-title'), { target: { value: 'Deep work' } });
      await act(async () => { await vi.advanceTimersByTimeAsync(50); }); // the settings land
      expect(getSettings).toHaveBeenCalled();
      expect(screen.queryByTestId('ended-slot-error')).toBeNull();
      expect(screen.getByTestId('create-submit')).not.toBeDisabled();
      clock = DAY + 12 * 3_600_000 + 1_000;
      await act(async () => { await vi.advanceTimersByTimeAsync(10 * 60_000 + 10); });
      const reason = screen.getByTestId('ended-slot-error');
      expect(reason).toHaveTextContent(ENDED_SLOT_TEXT);
      const submit = screen.getByTestId('create-submit');
      expect(submit).toBeDisabled();
      expect(submit.getAttribute('aria-describedby')?.split(' ')).toContain(reason.id);
    } finally {
      vi.useRealTimers();
    }
  });
});
