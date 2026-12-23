import type { ReactNode } from 'react';
import { describe, it, expect, vi } from 'vitest';
import { act, render, screen, fireEvent, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { ApiProvider } from '../../api/ApiProvider';
import { ApiError, type ApiClient } from '../../api/client';
import type { SkippedSlot } from '../../api/types';
import { invalidateForEvent } from '../../realtime/events';
import { fakeApiClient } from '../../test/fakes';
import { ToastProvider } from '../shell/ToastProvider';
import { SkippedSlots } from './SkippedSlots';

const NOW = Date.parse('2026-01-05T12:00:00.000Z'); // Monday

const slot = (id: string, title: string, startsAt: string, endsAt: string, over: Partial<SkippedSlot> = {}): SkippedSlot => ({
  id, taskId: 't1', habitId: null, title, startsAt, endsAt, createdAt: '2026-01-05T08:00:00.000Z', ...over,
});
const writeSpec = slot('b1', 'Write spec', '2026-01-05T14:00:00.000Z', '2026-01-05T15:00:00.000Z');
const walk = slot('b2', 'Walk', '2026-01-06T09:00:00.000Z', '2026-01-06T09:30:00.000Z', { taskId: null, habitId: 'h1' });

function setup(api: Partial<ApiClient>, opts: { zone?: string; now?: () => number; onEmptied?: () => void } = {}) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const client = fakeApiClient(api);
  const Wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>
      <ApiProvider client={client}>
        <ToastProvider>{children}</ToastProvider>
      </ApiProvider>
    </QueryClientProvider>
  );
  render(<SkippedSlots now={opts.now ?? (() => NOW)} zone={opts.zone ?? 'UTC'} onEmptied={opts.onEmptied} />, { wrapper: Wrapper });
  return { qc, client };
}

const toggle = () => screen.findByRole('button', { name: /skipped/i });
async function open() {
  fireEvent.click(await toggle());
  return screen.getByTestId('skipped-list');
}

describe('SkippedSlots', () => {
  it('nothing skipped: no row at all', async () => {
    const getNotHere = vi.fn(async () => [] as SkippedSlot[]);
    setup({ getNotHere });
    await waitFor(() => expect(getNotHere).toHaveBeenCalled());
    await act(async () => {});
    expect(screen.queryByTestId('skipped-slots')).toBeNull();
  });

  it('a failed load shows nothing (the list is a convenience, not a warning)', async () => {
    const getNotHere = vi.fn(async () => { throw new Error('offline'); });
    setup({ getNotHere });
    await waitFor(() => expect(getNotHere).toHaveBeenCalled());
    await act(async () => {});
    expect(screen.queryByTestId('skipped-slots')).toBeNull();
  });

  it('a closed disclosure "Skipped (n)" that opens a list with the promise of what Undo does', async () => {
    setup({ getNotHere: vi.fn(async () => [writeSpec, walk]) });
    const button = await toggle();
    expect(button).toHaveTextContent('Skipped (2)');
    expect(button).toHaveAttribute('aria-expanded', 'false');
    expect(button).not.toHaveAttribute('aria-controls'); // nothing to point at while closed
    expect(screen.queryByTestId('skipped-list')).toBeNull();
    fireEvent.click(button);
    expect(button).toHaveAttribute('aria-expanded', 'true');
    const list = screen.getByTestId('skipped-list');
    expect(button.getAttribute('aria-controls')).toBe(list.id);
    expect(list).toHaveTextContent('Undo puts it back in the plan — it may land in the same slot if that time is still free.');
    const items = within(list).getAllByRole('listitem');
    expect(items.map((li) => li.textContent)).toEqual([
      expect.stringContaining('Write spec'),
      expect.stringContaining('Walk'),
    ]);
    fireEvent.click(button);
    expect(screen.queryByTestId('skipped-list')).toBeNull();
    expect(button).not.toHaveAttribute('aria-controls');
  });

  it('each entry: name, the skipped day and time in settings.timezone, and an Undo naming both', async () => {
    setup({ getNotHere: vi.fn(async () => [writeSpec]) }, { zone: 'America/New_York' });
    const list = await open();
    const item = within(list).getByRole('listitem');
    expect(item).toHaveTextContent('Write spec');
    expect(item).toHaveTextContent('Mon, Jan 5 · 9:00 AM – 10:00 AM'); // 14:00Z in New York
    expect(within(item).getByRole('button', { name: 'Undo: Write spec, Mon, Jan 5 · 9:00 AM – 10:00 AM' })).toBeInTheDocument();
  });

  it('the day is the zone\'s day, and a slot across midnight names the end\'s day too', async () => {
    const late = slot('b3', 'Late', '2026-01-05T14:30:00.000Z', '2026-01-05T15:30:00.000Z');
    setup({ getNotHere: vi.fn(async () => [late]) }, { zone: 'Asia/Tokyo' }); // UTC+9: 23:30 Mon → 00:30 Tue
    const list = await open();
    expect(within(list).getByRole('listitem')).toHaveTextContent('Mon, Jan 5 · 11:30 PM – Tue, Jan 6 · 12:30 AM');
  });

  it('a slot that has passed is not listed, and one passing while open disappears on its own', async () => {
    // A clock the test moves, and fake timers for the timer the entry sets for its end
    // (useRerenderAt). With a real timer this test raced it: on a loaded machine it fired before
    // the clock was moved, re-rendered with the old time and was not set again, so the row stayed.
    // No findBy/waitFor here: they would wait on a faked setTimeout.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      let clock = NOW;
      const soon = slot('b4', 'Soon over', '2026-01-05T11:00:00.000Z', new Date(NOW + 300).toISOString());
      const passed = slot('b5', 'Already over', '2026-01-05T11:00:00.000Z', '2026-01-05T12:00:00.000Z'); // ends exactly now
      setup({ getNotHere: vi.fn(async () => [passed, soon, writeSpec]) }, { now: () => clock });
      await act(async () => { await vi.advanceTimersByTimeAsync(0); }); // the list lands; its row's timer is set now
      const button = screen.getByRole('button', { name: /skipped/i });
      fireEvent.click(button);
      const list = screen.getByTestId('skipped-list');
      expect(list).not.toHaveTextContent('Already over');
      expect(list).toHaveTextContent('Soon over');
      expect(button).toHaveTextContent('Skipped (2)');
      clock = NOW + 301;
      // Nothing re-reads the clock until that timer is due (it waits the 300 ms to the slot's end)...
      await act(async () => { await vi.advanceTimersByTimeAsync(250); });
      expect(screen.getByTestId('skipped-list')).toHaveTextContent('Soon over');
      // ...then the timer set for "Soon over"'s end re-renders the row, which reads the moved clock.
      await act(async () => { await vi.advanceTimersByTimeAsync(100); });
      expect(screen.getByTestId('skipped-list')).not.toHaveTextContent('Soon over');
      expect(button).toHaveTextContent('Skipped (1)');
    } finally {
      vi.useRealTimers();
    }
  });

  it('every slot passed: no row at all', async () => {
    const getNotHere = vi.fn(async () => [writeSpec]);
    setup({ getNotHere }, { now: () => Date.parse(writeSpec.endsAt) });
    await waitFor(() => expect(getNotHere).toHaveBeenCalled());
    await act(async () => {});
    expect(screen.queryByTestId('skipped-slots')).toBeNull();
  });

  it('Undo: the entry goes at once, the slot is put back, and a toast says so', async () => {
    let resolve!: () => void;
    const undoNotHere = vi.fn(() => new Promise<void>((r) => { resolve = r; }));
    setup({ getNotHere: vi.fn(async () => [writeSpec, walk]), undoNotHere });
    const list = await open();
    fireEvent.click(within(list).getByRole('button', { name: /^Undo: Write spec/ }));
    expect(screen.getByTestId('skipped-list')).not.toHaveTextContent('Write spec');
    expect(screen.getByRole('button', { name: /skipped/i })).toHaveTextContent('Skipped (1)');
    // Focus is not dropped on the floor: it returns to the disclosure button.
    expect(screen.getByRole('button', { name: /skipped/i })).toHaveFocus();
    await waitFor(() => expect(undoNotHere).toHaveBeenCalledWith('b1'));
    await act(async () => resolve());
    await waitFor(() => expect(screen.getByTestId('toast')).toHaveTextContent('Put back in the plan'));
  });

  it('a failed Undo says so with the warning toast, and the entry comes back', async () => {
    const undoNotHere = vi.fn(async () => { throw new ApiError(500, 'internal', 'boom'); });
    setup({ getNotHere: vi.fn(async () => [writeSpec]), undoNotHere });
    const list = await open();
    fireEvent.click(within(list).getByRole('button', { name: /^Undo: Write spec/ }));
    await waitFor(() => expect(screen.getByTestId('toast')).toHaveTextContent("Couldn't put it back in the plan."));
    expect(screen.getByTestId('toast')).toHaveAttribute('data-icon', 'warning');
    expect(screen.getByTestId('skipped-list')).toHaveTextContent('Write spec');
  });

  it('Undo of the last entry: the row goes, and focus is handed to the caller (the planner grid)', async () => {
    const onEmptied = vi.fn();
    setup({ getNotHere: vi.fn(async () => [writeSpec]), undoNotHere: vi.fn(async () => undefined) }, { onEmptied });
    const list = await open();
    fireEvent.click(within(list).getByRole('button', { name: /^Undo: Write spec/ }));
    expect(screen.queryByTestId('skipped-slots')).toBeNull();
    expect(onEmptied).toHaveBeenCalledTimes(1);
  });

  it('a 404 (already undone — from the toast, another tab — or passed) counts as done: no warning, the list is refetched', async () => {
    const getNotHere = vi.fn<() => Promise<SkippedSlot[]>>().mockResolvedValueOnce([writeSpec, walk]).mockResolvedValue([walk]);
    const undoNotHere = vi.fn(async () => { throw new ApiError(404, 'not_found', 'NotHereSlot b1 not found'); });
    setup({ getNotHere, undoNotHere });
    const list = await open();
    fireEvent.click(within(list).getByRole('button', { name: /^Undo: Write spec/ }));
    await waitFor(() => expect(getNotHere).toHaveBeenCalledTimes(2));
    await act(async () => {});
    expect(screen.queryByTestId('toast')).toBeNull();
    expect(screen.getByTestId('skipped-list')).not.toHaveTextContent('Write spec');
    expect(screen.getByTestId('skipped-list')).toHaveTextContent('Walk');
  });

  it('a 404 for an entry the server still lists is not brought back either (it is gone; the next refetch agrees)', async () => {
    const getNotHere = vi.fn(async () => [writeSpec, walk]);
    const undoNotHere = vi.fn(async () => { throw new ApiError(404, 'not_found', 'NotHereSlot b1 not found'); });
    setup({ getNotHere, undoNotHere });
    const list = await open();
    fireEvent.click(within(list).getByRole('button', { name: /^Undo: Write spec/ }));
    await waitFor(() => expect(getNotHere).toHaveBeenCalledTimes(2));
    await act(async () => {});
    expect(screen.queryByTestId('toast')).toBeNull();
    expect(screen.getByTestId('skipped-list')).not.toHaveTextContent('Write spec');
  });

  it('a network failure (no answer) keeps the warning toast and brings the entry back', async () => {
    const undoNotHere = vi.fn(async () => { throw new TypeError('Failed to fetch'); });
    setup({ getNotHere: vi.fn(async () => [writeSpec]), undoNotHere });
    const list = await open();
    fireEvent.click(within(list).getByRole('button', { name: /^Undo: Write spec/ }));
    await waitFor(() => expect(screen.getByTestId('toast')).toHaveTextContent("Couldn't put it back in the plan."));
    expect(screen.getByTestId('skipped-list')).toHaveTextContent('Write spec');
  });

  it('two quick × presses: both slots can be undone, each on its own', async () => {
    const undoNotHere = vi.fn(async () => undefined);
    setup({ getNotHere: vi.fn(async () => [writeSpec, walk]), undoNotHere });
    const list = await open();
    fireEvent.click(within(list).getByRole('button', { name: /^Undo: Write spec/ }));
    fireEvent.click(within(screen.getByTestId('skipped-list')).getByRole('button', { name: /^Undo: Walk/ }));
    await waitFor(() => expect(undoNotHere.mock.calls).toEqual([['b1'], ['b2']]));
  });

  it('two Undos in a row each hear their own answer: the first fails and comes back, the second stays gone', async () => {
    let failFirst!: (e: unknown) => void;
    let okSecond!: () => void;
    const undoNotHere = vi.fn()
      .mockImplementationOnce(() => new Promise<void>((_, reject) => { failFirst = reject; }))
      .mockImplementationOnce(() => new Promise<void>((r) => { okSecond = r; }));
    setup({ getNotHere: vi.fn(async () => [writeSpec, walk]), undoNotHere });
    const list = await open();
    fireEvent.click(within(list).getByRole('button', { name: /^Undo: Write spec/ }));
    fireEvent.click(within(screen.getByTestId('skipped-list')).getByRole('button', { name: /^Undo: Walk/ }));
    await waitFor(() => expect(undoNotHere).toHaveBeenCalledTimes(2));
    await act(async () => okSecond());
    await act(async () => failFirst(new ApiError(500, 'internal', 'boom')));
    await waitFor(() => expect(screen.getByTestId('toast')).toHaveTextContent("Couldn't put it back in the plan."));
    expect(screen.getByTestId('skipped-list')).toHaveTextContent('Write spec');
    expect(screen.getByTestId('skipped-list')).not.toHaveTextContent('Walk');
  });

  it('live: a schedule event (data.changed or schedule.updated) refreshes the list', async () => {
    const getNotHere = vi.fn<() => Promise<SkippedSlot[]>>()
      .mockResolvedValueOnce([writeSpec])
      .mockResolvedValueOnce([writeSpec, walk])
      .mockResolvedValueOnce([]);
    const { qc } = setup({ getNotHere });
    expect(await toggle()).toHaveTextContent('Skipped (1)');
    act(() => invalidateForEvent(qc, { type: 'data.changed', userId: 'u1', resources: ['schedule', 'tasks'] }));
    await waitFor(() => expect(screen.getByRole('button', { name: /skipped/i })).toHaveTextContent('Skipped (2)'));
    act(() => invalidateForEvent(qc, { type: 'schedule.updated', userId: 'u1', counts: {} }));
    await waitFor(() => expect(screen.queryByTestId('skipped-slots')).toBeNull());
  });
});
