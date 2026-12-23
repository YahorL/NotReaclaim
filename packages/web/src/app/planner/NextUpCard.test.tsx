import { describe, it, expect, vi } from 'vitest';
import { screen, fireEvent, waitFor, within } from '@testing-library/react';
import type { ScheduledBlock } from '../../api/types';
import { renderWithProviders, fakeApiClient } from '../../test/fakes';
import { NextUpCard, followingBlock } from './NextUpCard';
import { ToastProvider } from '../shell/ToastProvider';
import { PlannerWriteFeedback } from '../shell/PlannerWriteFeedback';
import { ApiError } from '../../api/client';

const NOW = Date.parse('2026-01-05T14:00:00.000Z'); // Monday 14:00 (TZ=UTC)

const block = (over: Partial<ScheduledBlock> = {}): ScheduledBlock => ({
  id: 'nb', userId: 'u1', title: 'Next thing',
  startsAt: '2026-01-05T15:29:00.000Z', endsAt: '2026-01-05T16:00:00.000Z',
  taskId: 't1', habitId: null, pinned: false, engineKey: null, startedAt: null, ...over,
});

describe('NextUpCard', () => {
  it('shows the next task block, when it starts and a Start button', async () => {
    const startBlock = vi.fn(async () => ({} as never));
    const api = fakeApiClient({ getSchedule: vi.fn(async () => [block()]), startBlock });
    renderWithProviders(<NextUpCard now={() => NOW} />, { api });
    expect(await screen.findByTestId('next-task')).toHaveTextContent('Next thing');
    const card = screen.getByTestId('next-up-card');
    expect(card).toHaveTextContent('Next up · Today 3:29 PM');
    expect(card).toHaveTextContent('in 1h 29m');
    fireEvent.click(screen.getByTestId('next-task-start'));
    await waitFor(() => expect(startBlock).toHaveBeenCalledWith('nb'));
  });

  it('shows the running task with a Stop button', async () => {
    const stopBlock = vi.fn(async () => ({} as never));
    const api = fakeApiClient({
      getSchedule: vi.fn(async () => [block({ id: 'r1', title: 'Doing it', startsAt: '2026-01-05T13:30:00.000Z', endsAt: '2026-01-05T14:45:00.000Z', startedAt: '2026-01-05T13:30:00.000Z' })]),
      stopBlock,
    });
    renderWithProviders(<NextUpCard now={() => NOW} />, { api });
    expect(await screen.findByTestId('current-task')).toHaveTextContent('Doing it');
    expect(screen.getByTestId('next-up-card')).toHaveTextContent('Now · until 2:45 PM');
    expect(screen.getByTestId('next-up-card')).toHaveTextContent('45m left');
    expect(screen.queryByTestId('next-task-start')).toBeNull();
    fireEvent.click(screen.getByTestId('stop-task'));
    await waitFor(() => expect(stopBlock).toHaveBeenCalledWith('r1'));
  });

  const runningRow = block({ id: 'r1', title: 'Doing it', startsAt: '2026-01-05T13:30:00.000Z', endsAt: '2026-01-05T14:45:00.000Z', startedAt: '2026-01-05T13:30:00.000Z' });
  const stoppedRow = { ...runningRow, endsAt: '2026-01-05T14:00:00.000Z', pinned: true };

  it('Stop: when the server paused the task, a toast says until when, and its Resume now resumes the task', async () => {
    const stopBlock = vi.fn(async () => ({ ...stoppedRow, taskPausedUntil: '2026-01-05T14:30:00.000Z' }) as never);
    const updateTask = vi.fn(async () => ({} as never));
    const api = fakeApiClient({ getSchedule: vi.fn(async () => [runningRow]), stopBlock, updateTask });
    renderWithProviders(<ToastProvider><NextUpCard now={() => NOW} /></ToastProvider>, { api });
    fireEvent.click(await screen.findByTestId('stop-task'));
    await waitFor(() => expect(screen.getByTestId('toast')).toHaveTextContent('"Doing it" paused until 2:30 PM'));
    fireEvent.click(screen.getByRole('button', { name: 'Resume now' }));
    await waitFor(() => expect(updateTask).toHaveBeenCalledWith('t1', { pausedUntil: null }));
  });

  it('an early Stop that leaves the end ahead: the card moves on to the next block as soon as the server answers', async () => {
    const stopBlock = vi.fn(async () => ({ ...runningRow, endsAt: '2026-01-05T14:15:00.000Z', stoppedAt: '2026-01-05T14:00:00.000Z', pinned: true, taskPausedUntil: null }) as never);
    let refetch = 0;
    const api = fakeApiClient({ getSchedule: vi.fn(() => (refetch++ === 0 ? Promise.resolve([runningRow, block()]) : new Promise<ScheduledBlock[]>(() => {}))), stopBlock });
    renderWithProviders(<NextUpCard now={() => NOW} />, { api });
    fireEvent.click(await screen.findByTestId('stop-task'));
    expect(await screen.findByTestId('next-task')).toHaveTextContent('Next thing');
    expect(screen.queryByTestId('stop-task')).toBeNull();
    expect(screen.getByTestId('next-up-card')).not.toHaveTextContent('Now');
  });

  it('Stop that paused nothing (taskPausedUntil null: it did not shorten the block, or nothing is left) shows no "paused" toast', async () => {
    const stopBlock = vi.fn(async () => ({ ...stoppedRow, taskPausedUntil: null }) as never);
    const getSchedule = vi.fn(async () => [runningRow]);
    const api = fakeApiClient({ getSchedule, stopBlock });
    renderWithProviders(<ToastProvider><NextUpCard now={() => NOW} /></ToastProvider>, { api });
    fireEvent.click(await screen.findByTestId('stop-task'));
    await waitFor(() => expect(stopBlock).toHaveBeenCalled());
    await waitFor(() => expect(getSchedule.mock.calls.length).toBeGreaterThan(1)); // Stop has answered (its refetch went out)
    expect(screen.queryByText(/paused/)).toBeNull();
  });

  it('a Stop the server refuses shows its plain message, no "paused" toast, and refreshes the schedule', async () => {
    const message = 'This block is not running, so there is nothing to stop.';
    const stopBlock = vi.fn(async () => { throw new ApiError(400, 'bad_request', message); });
    const getSchedule = vi.fn(async () => [runningRow]);
    const api = fakeApiClient({ getSchedule, stopBlock } as never);
    renderWithProviders(<ToastProvider><PlannerWriteFeedback /><NextUpCard now={() => NOW} /></ToastProvider>, { api });
    fireEvent.click(await screen.findByTestId('stop-task'));
    await waitFor(() => expect(screen.getByTestId('toast')).toHaveTextContent(message));
    expect(screen.queryByText(/paused/)).toBeNull();
    await waitFor(() => expect(getSchedule.mock.calls.length).toBeGreaterThan(1));
  });

  it('a slow Start: after a short delay the button is busy (spinner), and a second click sends nothing', async () => {
    let release!: (v: unknown) => void;
    const startBlock = vi.fn(() => new Promise((res) => { release = res; }));
    const api = fakeApiClient({ getSchedule: vi.fn(async () => [block()]), startBlock } as never);
    renderWithProviders(<NextUpCard now={() => NOW} />, { api });
    const btn = await screen.findByTestId('next-task-start');
    fireEvent.click(btn);
    expect(btn).not.toHaveAttribute('aria-busy');
    fireEvent.click(btn);
    await waitFor(() => expect(btn).toHaveAttribute('aria-busy', 'true'));
    expect(within(btn).getByTestId('action-pending')).toBeInTheDocument();
    fireEvent.click(btn);
    expect(startBlock).toHaveBeenCalledTimes(1);
    release({});
    await waitFor(() => expect(btn).not.toHaveAttribute('aria-busy'));
  });

  it('a slow Stop marks the Stop button busy the same way', async () => {
    let release!: (v: unknown) => void;
    const stopBlock = vi.fn(() => new Promise((res) => { release = res; }));
    const api = fakeApiClient({
      getSchedule: vi.fn(async () => [block({ id: 'r1', startsAt: '2026-01-05T13:30:00.000Z', endsAt: '2026-01-05T14:45:00.000Z', startedAt: '2026-01-05T13:30:00.000Z' })]),
      stopBlock,
    } as never);
    renderWithProviders(<NextUpCard now={() => NOW} />, { api });
    const btn = await screen.findByTestId('stop-task');
    fireEvent.click(btn);
    fireEvent.click(btn);
    await waitFor(() => expect(btn).toHaveAttribute('aria-busy', 'true'));
    expect(stopBlock).toHaveBeenCalledTimes(1);
    release({});
    await waitFor(() => expect(btn).not.toHaveAttribute('aria-busy'));
  });

  it('automatic tracking: a piece whose time has come shows as Now with Stop, though it was never Started', async () => {
    const stopBlock = vi.fn(async () => ({} as never));
    const api = fakeApiClient({
      getSettings: vi.fn(async () => ({ requireStartToTrack: false } as never)),
      getSchedule: vi.fn(async () => [
        block({ id: 'auto', title: 'Auto piece', startsAt: '2026-01-05T13:30:00.000Z', endsAt: '2026-01-05T14:45:00.000Z' }),
        block({ id: 'nb', title: 'Next thing' }),
      ]),
      stopBlock,
    });
    renderWithProviders(<NextUpCard now={() => NOW} />, { api });
    expect(await screen.findByTestId('current-task')).toHaveTextContent('Auto piece');
    expect(screen.getByTestId('next-up-card')).toHaveTextContent('Now · until 2:45 PM');
    // No "Next … Start" as the primary action while a piece runs (same as manual mode).
    expect(screen.queryByTestId('next-task-start')).toBeNull();
    fireEvent.click(screen.getByTestId('stop-task'));
    await waitFor(() => expect(stopBlock).toHaveBeenCalledWith('auto'));
  });

  it('manual tracking: the same never-Started piece is not running (unchanged)', async () => {
    const api = fakeApiClient({
      getSettings: vi.fn(async () => ({ requireStartToTrack: true } as never)),
      getSchedule: vi.fn(async () => [
        block({ id: 'auto', title: 'Auto piece', startsAt: '2026-01-05T13:30:00.000Z', endsAt: '2026-01-05T14:45:00.000Z' }),
        block({ id: 'nb', title: 'Next thing' }),
      ]),
    });
    renderWithProviders(<NextUpCard now={() => NOW} />, { api });
    expect(await screen.findByTestId('next-task')).toHaveTextContent('Next thing');
    expect(screen.queryByTestId('current-task')).toBeNull();
  });

  it('after Start answers, the card shows Now with Stop at once, before any refetch, so Start cannot be sent twice (W5)', async () => {
    let refetchHangs = false;
    const getSchedule = vi.fn(() => (refetchHangs ? new Promise<ScheduledBlock[]>(() => {}) : Promise.resolve([block()])));
    const started = block({ startsAt: '2026-01-05T14:00:00.000Z', endsAt: '2026-01-05T14:31:00.000Z', pinned: true, startedAt: '2026-01-05T14:00:00.000Z' });
    const startBlock = vi.fn(async () => { refetchHangs = true; return started; });
    renderWithProviders(<NextUpCard now={() => NOW} />, { api: fakeApiClient({ getSchedule, startBlock } as never) });
    fireEvent.click(await screen.findByTestId('next-task-start'));
    expect(await screen.findByTestId('stop-task')).toBeInTheDocument();
    expect(screen.getByTestId('current-task')).toHaveTextContent('Next thing');
    expect(screen.queryByTestId('next-task-start')).toBeNull();
    expect(startBlock).toHaveBeenCalledTimes(1);
  });

  describe('Start next while a piece runs (W1)', () => {
    // Another task than the next piece: "Start next" never names the running task's own next part (2026-11-30).
    const autoPiece = block({ id: 'auto', taskId: 't-auto', title: 'Auto piece', startsAt: '2026-01-05T13:30:00.000Z', endsAt: '2026-01-05T14:45:00.000Z' });
    const settings = (requireStartToTrack: boolean) => vi.fn(async () => ({ requireStartToTrack } as never));

    it('automatic: keeps Now … Stop and adds a "Start next" row for the next piece', async () => {
      let release!: (v: unknown) => void;
      const startBlock = vi.fn(() => new Promise((res) => { release = res; }));
      const api = fakeApiClient({ getSettings: settings(false), getSchedule: vi.fn(async () => [autoPiece, block()]), startBlock } as never);
      renderWithProviders(<NextUpCard now={() => NOW} />, { api });
      expect(await screen.findByTestId('stop-task')).toBeInTheDocument();
      const row = await screen.findByTestId('next-up-start-next');
      expect(row).toHaveTextContent('Next · Today 3:29 PM · Next thing');
      const btn = screen.getByRole('button', { name: 'Start next: Next thing' });
      expect(btn).toHaveTextContent('Start next');
      // It replaces the plain "following" line, which would name the same block.
      expect(screen.queryByTestId('next-up-following')).toBeNull();
      fireEvent.click(btn);
      fireEvent.click(btn);
      await waitFor(() => expect(btn).toHaveAttribute('aria-busy', 'true'));
      expect(startBlock).toHaveBeenCalledTimes(1);
      expect(startBlock).toHaveBeenCalledWith('nb');
      release({});
      await waitFor(() => expect(btn).not.toHaveAttribute('aria-busy'));
    });

    it('after "Start next" answers, the card shows the started piece as Now before any refetch', async () => {
      let refetchHangs = false;
      const getSchedule = vi.fn(() => (refetchHangs ? new Promise<ScheduledBlock[]>(() => {}) : Promise.resolve([autoPiece, block()])));
      // The server moves the next piece to round15(now) and stamps it (the old piece ends there).
      const started = block({ startsAt: '2026-01-05T14:00:00.000Z', endsAt: '2026-01-05T14:31:00.000Z', pinned: true, startedAt: '2026-01-05T14:00:00.000Z' });
      const startBlock = vi.fn(async () => { refetchHangs = true; return started; });
      const api = fakeApiClient({ getSettings: settings(false), getSchedule, startBlock } as never);
      renderWithProviders(<NextUpCard now={() => NOW} />, { api });
      fireEvent.click(await screen.findByRole('button', { name: 'Start next: Next thing' }));
      await waitFor(() => expect(screen.getByTestId('current-task')).toHaveTextContent('Next thing'));
      expect(screen.queryByTestId('next-up-start-next')).toBeNull();
      expect(getSchedule.mock.calls.length).toBeGreaterThan(1); // the refetch went out (it brings the ended piece)
    });

    it('automatic with nothing next: no extra row', async () => {
      const api = fakeApiClient({ getSettings: settings(false), getSchedule: vi.fn(async () => [autoPiece]) } as never);
      renderWithProviders(<NextUpCard now={() => NOW} />, { api });
      expect(await screen.findByTestId('stop-task')).toBeInTheDocument();
      expect(screen.queryByTestId('next-up-start-next')).toBeNull();
    });

    it('manual: a Started block runs and nothing is offered (unchanged)', async () => {
      const started = block({ id: 'r1', title: 'Doing it', startsAt: '2026-01-05T13:30:00.000Z', endsAt: '2026-01-05T14:45:00.000Z', startedAt: '2026-01-05T13:30:00.000Z' });
      const api = fakeApiClient({ getSettings: settings(true), getSchedule: vi.fn(async () => [started, block()]) } as never);
      renderWithProviders(<NextUpCard now={() => NOW} />, { api });
      expect(await screen.findByTestId('stop-task')).toBeInTheDocument();
      expect(screen.queryByTestId('next-up-start-next')).toBeNull();
      expect(screen.queryByRole('button', { name: /start next/i })).toBeNull();
    });
  });

  it('names the block after the next one on its second line', async () => {
    const api = fakeApiClient({
      getSchedule: vi.fn(async () => [block(), block({ id: 'b2', title: 'Then this', taskId: 't2', startsAt: '2026-01-06T16:30:00.000Z', endsAt: '2026-01-06T17:00:00.000Z' })]),
    });
    renderWithProviders(<NextUpCard now={() => NOW} />, { api });
    expect(await screen.findByTestId('next-up-following')).toHaveTextContent('Tomorrow 4:30 PM · Then this');
  });

  it('empty state when nothing is scheduled next', async () => {
    const getSchedule = vi.fn(async () => [] as ScheduledBlock[]);
    renderWithProviders(<NextUpCard now={() => NOW} />, { api: fakeApiClient({ getSchedule }) });
    await waitFor(() => expect(getSchedule).toHaveBeenCalled());
    expect(screen.getByTestId('next-up-card')).toHaveTextContent('Nothing scheduled next');
    expect(screen.queryByTestId('next-task-start')).toBeNull();
    expect(screen.queryByTestId('stop-task')).toBeNull();
  });
});

describe('followingBlock', () => {
  it('picks the soonest block starting after the reference, excluding it', () => {
    const ref = block({ id: 'ref', startsAt: '2026-01-05T10:00:00.000Z' });
    const later = block({ id: 'later', startsAt: '2026-01-05T12:00:00.000Z' });
    const soon = block({ id: 'soon', startsAt: '2026-01-05T11:00:00.000Z', habitId: 'h1', taskId: null });
    const before = block({ id: 'before', startsAt: '2026-01-05T09:00:00.000Z' });
    expect(followingBlock([later, ref, before, soon], ref)?.id).toBe('soon');
    expect(followingBlock([ref, before], ref)).toBeNull();
  });
});
