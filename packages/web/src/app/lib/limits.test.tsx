import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import type { Habit, SettingsInput, Task } from '../../api/types';
import { TaskDrawer } from '../tasks/TaskDrawer';
import { HabitDrawer } from '../habits/HabitDrawer';
import { SettingsForm } from '../settings/SettingsForm';
import type { SettingsFormState } from '../settings/settingsForm';
import { validateSettingsForm } from '../settings/settingsForm';
import { validateHabitForm, toFormState as habitFormState } from '../habits/habitForm';
import { chunkSeed, defaultNewTaskForm, toFormState as taskFormState, validateNewTaskForm, validateTaskForm } from '../tasks/taskForm';
import { DurationStepper } from '../components/DurationStepper';
import { renderWithProviders, fakeApiClient } from '../../test/fakes';
import { MAX_TITLE_LENGTH, exceedsMaxPieces, titleLimitError } from './limits';

// The server's input limits as the web forms apply them (lib/limits.ts mirrors core; a server
// test keeps the numbers equal). A value stored past a limit before it existed must never leave
// the user stuck: it is shown with a hint, left out of the save while unchanged, and checked only
// once edited.

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const task = (over: Partial<Task> = {}): Task => ({
  id: 't1', userId: 'u1', title: 'Write spec', priority: 2, sortOrder: 0, durationMs: 90 * MIN,
  dueBy: null, minChunkMs: 30 * MIN, maxChunkMs: 2 * HOUR,
  categoryId: null, status: 'pending', completedAt: null,
  createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', ...over,
});
const habit = (over: Partial<Habit> = {}): Habit => ({
  id: 'h1', userId: 'u1', title: 'Run', priority: 2, chunkMs: 30 * MIN, perPeriod: 4,
  periodType: 'week', preferredStartMinute: null, preferredEndMinute: null, eligibleDays: [1, 3, 5],
  status: 'active', createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z', ...over,
});
const settings = (over: Partial<SettingsFormState> = {}): SettingsFormState => ({
  timezone: 'UTC',
  days: [0, 1, 2, 3, 4, 5, 6].map((weekday) => ({ weekday, enabled: weekday >= 1 && weekday <= 5, start: '09:00', end: '17:00' })),
  horizonDays: 14, defaultMinChunkMs: 30 * MIN, defaultMaxChunkMs: 2 * HOUR,
  meetingBufferMs: 0, taskBufferMs: 0, requireStartToTrack: false, ...over,
});
const api = () => fakeApiClient({ listCategories: vi.fn().mockResolvedValue([]) } as never);
const renderTask = (t: Task, onSave = vi.fn()) => {
  renderWithProviders(<TaskDrawer zone="UTC" task={t} onSave={onSave} onCancel={vi.fn()} />, { api: api() });
  return onSave;
};

// The same table is in packages/core/test/limits.test.ts for core's exceedsMaxPieces, which the
// server enforces: keep the two identical (duration ms, min chunk ms, more than 200 pieces?).
const PIECES_TABLE: Array<[number, number, boolean]> = [
  [200 * 15 * 60_000, 15 * 60_000, false],
  [200 * 15 * 60_000 + 1, 15 * 60_000, true],
  [200, 1, false],
  [201, 1, true],
  [604_800_000, 3_024_000, false],
  [604_800_000, 3_023_999, true],
  [60 * 60_000, 60 * 60_000, false],
  [100, 0, true],
  [0, 300_000, false],
];

describe('exceedsMaxPieces agrees with core', () => {
  it.each(PIECES_TABLE)('%d ms at %d ms → %s', (d, min, over) => {
    expect(exceedsMaxPieces(d, min)).toBe(over);
  });
});

describe('limits helpers', () => {
  it('exceedsMaxPieces: 200 pieces fine, 201 not', () => {
    expect(exceedsMaxPieces(200 * 15 * MIN, 15 * MIN)).toBe(false);
    expect(exceedsMaxPieces(200 * 15 * MIN + 1, 15 * MIN)).toBe(true);
  });

  it('titleLimitError: 500 fine, 501 refused unless it is the unchanged stored title', () => {
    expect(titleLimitError('x'.repeat(500))).toBeUndefined();
    expect(titleLimitError('x'.repeat(501))).toBe('Title must be at most 500 characters');
    expect(titleLimitError('x'.repeat(600), 'x'.repeat(600))).toBeUndefined();
    expect(titleLimitError('x'.repeat(599), 'x'.repeat(600))).toBe('Title must be at most 500 characters');
  });

  it('DurationStepper maxMs disables + once a step would pass it; − still works above it', () => {
    const onChange = vi.fn();
    const { rerender } = render(<DurationStepper label="d" valueMs={7 * DAY} maxMs={7 * DAY} onChange={onChange} />);
    expect(screen.getByRole('button', { name: 'increase d' })).toBeDisabled();
    rerender(<DurationStepper label="d" valueMs={7 * DAY - 15 * MIN} maxMs={7 * DAY} onChange={onChange} />);
    expect(screen.getByRole('button', { name: 'increase d' })).toBeEnabled();
    rerender(<DurationStepper label="d" valueMs={8 * DAY} maxMs={7 * DAY} onChange={onChange} />);
    fireEvent.click(screen.getByRole('button', { name: 'decrease d' }));
    // From above the limit, one press lands on it (a stored 8 days is not 96 presses away).
    expect(onChange).toHaveBeenCalledWith(7 * DAY);
  });
});

describe('task forms', () => {
  it('new task: 7 days is fine, past it refused; more than 200 pieces refused only when split', () => {
    const base = { ...defaultNewTaskForm(Date.parse('2026-01-05T10:00:00Z'), 'UTC'), title: 'T' };
    expect(validateNewTaskForm({ ...base, durationMs: 7 * DAY, minChunkMs: 7 * DAY, maxChunkMs: 7 * DAY }, 'UTC').ok).toBe(true);
    expect(validateNewTaskForm({ ...base, durationMs: 7 * DAY + 1, minChunkMs: 7 * DAY, maxChunkMs: 7 * DAY }, 'UTC').errors.durationMs)
      .toBe('Duration can be at most 7 days');
    // 60 h at 15-min chunks = 240 pieces.
    const big = { ...base, durationMs: 60 * HOUR, minChunkMs: 15 * MIN, maxChunkMs: 2 * HOUR };
    expect(validateNewTaskForm(big, 'UTC').errors.minChunkMs).toBe('Min chunk must be at least 18m for this duration (at most 200 pieces)');
    expect(validateNewTaskForm({ ...big, minChunkMs: 18 * MIN }, 'UTC').ok).toBe(true);
    expect(validateNewTaskForm({ ...big, split: false }, 'UTC').ok).toBe(true);
    expect(validateNewTaskForm({ ...base, maxChunkMs: 7 * DAY + 15 * MIN }, 'UTC').errors.maxChunkMs).toBe('Max chunk can be at most 7 days');
    expect(validateNewTaskForm({ ...base, title: 'x'.repeat(501) }, 'UTC').errors.title).toBe('Title must be at most 500 characters');
  });

  it('new task: settings defaults stored past 7 days seed as 7 days; unsplit ignores chunk sizes', () => {
    expect(chunkSeed({ defaultMinChunkMs: 30 * MIN, defaultMaxChunkMs: 30 * DAY })).toEqual({ minChunkMs: 30 * MIN, maxChunkMs: 7 * DAY });
    const base = { ...defaultNewTaskForm(Date.parse('2026-01-05T10:00:00Z'), 'UTC'), title: 'T' };
    // Split off: the hidden chunk sizes never block Create.
    expect(validateNewTaskForm({ ...base, split: false, maxChunkMs: 30 * DAY }, 'UTC').ok).toBe(true);
  });

  it('titles are counted in code points, as the server counts them', () => {
    const emoji = '\u{1F600}'.repeat(300); // 300 code points, 600 UTF-16 units
    expect(validateNewTaskForm({ ...defaultNewTaskForm(0, 'UTC'), title: emoji }, 'UTC').errors.title).toBeUndefined();
    expect(titleLimitError('\u{1F600}'.repeat(501))).toBe('Title must be at most 500 characters');
  });

  it('edit form: a stored value past a limit is fine while unchanged, refused once edited', () => {
    const legacy = task({ title: 'x'.repeat(600), durationMs: 10 * DAY, minChunkMs: MIN, maxChunkMs: 8 * DAY });
    const stored = taskFormState(legacy, 'UTC');
    expect(validateTaskForm(stored, 'UTC', stored).ok).toBe(true);
    expect(validateTaskForm({ ...stored, durationMs: 9 * DAY }, 'UTC', stored).errors.durationMs).toBe('Duration can be at most 7 days');
    expect(validateTaskForm({ ...stored, title: 'x'.repeat(599) }, 'UTC', stored).errors.title).toBe('Title must be at most 500 characters');
    expect(validateTaskForm({ ...stored, durationMs: 7 * DAY }, 'UTC', stored).errors.minChunkMs).toMatch(/^Min chunk must be at least 51m/);
  });

  it('TaskDrawer: title and controls carry the limits', () => {
    renderTask(task());
    expect(screen.getAllByRole('textbox')[0]).toHaveAttribute('maxLength', String(MAX_TITLE_LENGTH));
    expect(screen.getByTestId('subtask-input')).toHaveAttribute('maxLength', String(MAX_TITLE_LENGTH));
  });

  it('TaskDrawer: a task stored past every limit saves another field; the over-limit values stay out of the PATCH', () => {
    const legacy = task({ title: 'x'.repeat(600), durationMs: 10 * DAY, minChunkMs: MIN, maxChunkMs: 8 * DAY });
    const onSave = renderTask(legacy);
    expect(screen.getByTestId('hint-title')).toHaveTextContent('Longer than 500 characters');
    expect(screen.getByTestId('hint-durationMs')).toHaveTextContent('Longer than 7 days');
    expect(screen.getByTestId('hint-minChunkMs')).toHaveTextContent('Planned in at most 200 pieces. Raise the min chunk to at least 1h 12m');
    expect(screen.getByTestId('hint-maxChunkMs')).toHaveTextContent('Longer than 7 days');
    fireEvent.change(screen.getByTestId('schedule-after'), { target: { value: '2026-02-01T09:00' } });
    fireEvent.click(screen.getByTestId('save'));
    expect(onSave).toHaveBeenCalledTimes(1);
    const patch = onSave.mock.calls[0]![0];
    expect(patch).toMatchObject({ notBefore: '2026-02-01T09:00:00.000Z' });
    for (const k of ['title', 'durationMs', 'minChunkMs', 'maxChunkMs']) expect(patch).not.toHaveProperty(k);
  });

  it('TaskDrawer: editing a stored over-limit value holds it to the limit (Save disabled, message shown)', () => {
    const onSave = renderTask(task({ durationMs: 10_000 * MIN, minChunkMs: MIN, maxChunkMs: MIN }));
    fireEvent.click(screen.getByRole('button', { name: 'decrease duration' }));
    expect(screen.getByTestId('err-minChunkMs')).toHaveTextContent('at most 200 pieces');
    expect(screen.getByTestId('save')).toBeDisabled();
    fireEvent.click(screen.getByTestId('save'));
    expect(onSave).not.toHaveBeenCalled();
  });

  it('TaskDrawer: an in-range task still sends every field as before', () => {
    const onSave = renderTask(task());
    fireEvent.click(screen.getByTestId('save'));
    expect(onSave.mock.calls[0]![0]).toMatchObject({ title: 'Write spec', durationMs: 90 * MIN, minChunkMs: 30 * MIN, maxChunkMs: 2 * HOUR });
  });
});

describe('habit forms', () => {
  it('validateHabitForm: perPeriod 1..7, chunk 5 min..24 h, title 500', () => {
    const s = habitFormState(habit());
    expect(validateHabitForm({ ...s, perPeriod: 7 }).ok).toBe(true);
    expect(validateHabitForm({ ...s, perPeriod: 8 }).errors.perPeriod).toBe('Times per week can be at most 7');
    expect(validateHabitForm({ ...s, chunkMs: DAY }).ok).toBe(true);
    expect(validateHabitForm({ ...s, chunkMs: DAY + 15 * MIN }).errors.chunkMs).toBe('Chunk can be at most 24 hours');
    expect(validateHabitForm({ ...s, chunkMs: 4 * MIN }).errors.chunkMs).toBe('Chunk must be at least 5 minutes');
    expect(validateHabitForm({ ...s, title: 'x'.repeat(501) }).errors.title).toBe('Title must be at most 500 characters');
  });

  it('HabitDrawer: priority is the four-level picker; times per week is capped at 7', () => {
    const onSave = vi.fn();
    render(<HabitDrawer habit={habit({ priority: 3 })} onSave={onSave} onCancel={vi.fn()} />);
    expect(screen.getByRole('radio', { name: /Medium/ })).toHaveAttribute('aria-checked', 'true');
    expect(screen.getByLabelText('Times per week')).toHaveAttribute('max', '7');
    fireEvent.click(screen.getByRole('radio', { name: /Critical/ }));
    fireEvent.change(screen.getByLabelText('Times per week'), { target: { value: '8' } });
    expect(screen.getByTestId('err-perPeriod')).toHaveTextContent('Times per week can be at most 7');
    expect(screen.getByTestId('save')).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Times per week'), { target: { value: '7' } });
    fireEvent.click(screen.getByTestId('save'));
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ priority: 1, perPeriod: 7 }));
  });

  it('HabitDrawer: a habit stored past every limit saves another field; the over-limit values stay out of the PATCH', () => {
    const onSave = vi.fn();
    render(<HabitDrawer habit={habit({ title: 'x'.repeat(600), perPeriod: 1000, priority: 9, chunkMs: 2 * DAY, eligibleDays: [1, 1, 2] })} onSave={onSave} onCancel={vi.fn()} />);
    // One occurrence per eligible day (Mon, Tue), as the habit row says.
    expect(screen.getByTestId('hint-perPeriod')).toHaveTextContent('Planned as 2 times a week');
    expect(screen.getByTestId('hint-priority')).toHaveTextContent('Saved as 9');
    expect(screen.getByTestId('hint-chunkMs')).toBeInTheDocument();
    expect(screen.getByTestId('hint-title')).toBeInTheDocument();
    expect(screen.getByTestId('hint-eligibleDays')).toBeInTheDocument();
    fireEvent.change(screen.getByDisplayValue('active'), { target: { value: 'paused' } });
    fireEvent.click(screen.getByTestId('save'));
    const patch = onSave.mock.calls[0]![0];
    expect(patch).toMatchObject({ status: 'paused' });
    for (const k of ['title', 'perPeriod', 'priority', 'chunkMs', 'eligibleDays']) expect(patch).not.toHaveProperty(k);
  });

  it('HabitDrawer: a stored repeated day is dropped once a day is toggled (on: [1,2,3]; off: [2])', () => {
    const on = vi.fn();
    const { unmount } = render(<HabitDrawer habit={habit({ eligibleDays: [1, 1, 2] })} onSave={on} onCancel={vi.fn()} />);
    fireEvent.click(screen.getByTestId('day-3'));
    fireEvent.click(screen.getByTestId('save'));
    expect(on.mock.calls[0]![0].eligibleDays).toEqual([1, 2, 3]);
    unmount();
    const off = vi.fn();
    render(<HabitDrawer habit={habit({ eligibleDays: [1, 1, 2] })} onSave={off} onCancel={vi.fn()} />);
    fireEvent.click(screen.getByTestId('day-1'));
    fireEvent.click(screen.getByTestId('save'));
    expect(off.mock.calls[0]![0].eligibleDays).toEqual([2]);
  });

  it('HabitDrawer: picking a priority for a stored 9 sends the new one', () => {
    const onSave = vi.fn();
    render(<HabitDrawer habit={habit({ priority: 9 })} onSave={onSave} onCancel={vi.fn()} />);
    fireEvent.click(screen.getByRole('radio', { name: /High/ }));
    fireEvent.click(screen.getByTestId('save'));
    expect(onSave.mock.calls[0]![0]).toMatchObject({ priority: 2 });
  });
});

describe('settings form: default chunks', () => {
  it('validates min 5 min..7 days and max ≤ 7 days, only for edited values', () => {
    expect(validateSettingsForm(settings({ defaultMinChunkMs: 4 * MIN })).errors.defaultMinChunkMs).toBe('Min chunk must be at least 5 minutes');
    expect(validateSettingsForm(settings({ defaultMaxChunkMs: 7 * DAY + 1 })).errors.defaultMaxChunkMs).toBe('Max chunk can be at most 7 days');
    expect(validateSettingsForm(settings({ defaultMinChunkMs: 5 * MIN, defaultMaxChunkMs: 7 * DAY })).ok).toBe(true);
    const legacy = settings({ defaultMinChunkMs: MIN, defaultMaxChunkMs: 30 * DAY });
    expect(validateSettingsForm(legacy, 14, { defaultMinChunkMs: MIN, defaultMaxChunkMs: 30 * DAY }).ok).toBe(true);
  });

  it('stored defaults past the limits: shown with a hint, other settings save, the defaults stay out of the PATCH', () => {
    const onSave = vi.fn();
    render(<SettingsForm initial={settings({ defaultMinChunkMs: MIN, defaultMaxChunkMs: 30 * DAY })} onSave={onSave} timezones={['UTC', 'Europe/Berlin']} />);
    expect(screen.getByTestId('hint-defaultMinChunkMs')).toBeInTheDocument();
    expect(screen.getByTestId('hint-defaultMaxChunkMs')).toBeInTheDocument();
    fireEvent.change(screen.getByTestId('timezone'), { target: { value: 'Europe/Berlin' } });
    fireEvent.click(screen.getByTestId('save'));
    const input = onSave.mock.calls[0]![0] as SettingsInput;
    expect(input.timezone).toBe('Europe/Berlin');
    expect(input).not.toHaveProperty('defaultMinChunkMs');
    expect(input).not.toHaveProperty('defaultMaxChunkMs');
  });

  it('in-range defaults are sent as before', () => {
    const onSave = vi.fn();
    render(<SettingsForm initial={settings()} onSave={onSave} timezones={['UTC']} />);
    fireEvent.click(screen.getByTestId('save'));
    expect(onSave.mock.calls[0]![0]).toMatchObject({ defaultMinChunkMs: 30 * MIN, defaultMaxChunkMs: 2 * HOUR });
  });
});
