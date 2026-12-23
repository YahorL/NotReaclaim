import { describe, it, expect, vi } from 'vitest';
import type { ScheduledBlock, Settings, Task } from '@notreclaim/db';
import { buildTestApp, serviceContext } from './fakes.js';
import { lockProbe } from './helpers/lock-probe.js';
import { createTask, updateTask, withSpent } from '../src/services/tasks.js';

const NOW = Date.parse('2026-01-05T09:37:00.000Z'); // round15 → 09:30
const iso = (hm: string) => new Date(`2026-01-05T${hm}:00.000Z`);
const taskRow = (id: string, over: Partial<Task> = {}): Task => ({
  id, userId: 'u1', title: id, priority: 1, sortOrder: 0, durationMs: 7_200_000, dueBy: null, notBefore: null, pausedUntil: null,
  minChunkMs: 1_800_000, maxChunkMs: 3_600_000, categoryId: null, status: 'pending', completedAt: null,
  createdAt: new Date(0), updatedAt: new Date(0), ...over,
});
const blockRow = (over: Partial<ScheduledBlock>): ScheduledBlock => ({
  id: 'b', userId: 'u1', taskId: 't1', habitId: null, title: 't1', startsAt: iso('09:00'), endsAt: iso('10:00'),
  pinned: false, googleEventId: null, googleCalendarId: null, engineKey: null, startedAt: null, stoppedAt: null,
  createdAt: new Date(0), updatedAt: new Date(0), ...over,
});
const settingsRow = (requireStartToTrack: boolean): Settings => ({
  id: 's1', userId: 'u1', timezone: 'UTC', workingHours: [] as never, horizonDays: 7,
  defaultMinChunkMs: 1_800_000, defaultMaxChunkMs: 3_600_000, meetingBufferMs: 0, taskBufferMs: 0,
  requireStartToTrack, requireStartSince: null, dayStartMinute: 0, fillShortGaps: false, createdAt: new Date(0), updatedAt: new Date(0),
}) as Settings;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}
const flush = () => new Promise<void>((r) => setTimeout(r, 0));

describe('task services', () => {
  it('updateTask to completed ends a running piece under the lock and calls afterMutation only after it', async () => {
    const probe = lockProbe();
    const order: string[] = [];
    const built = buildTestApp({
      tasks: [taskRow('t1')], settings: settingsRow(false), now: () => NOW,
      blocks: [blockRow({ id: 'running', engineKey: 'task:t1:0' })], // the frozen auto piece, never Started
      withUserLock: probe.withUserLock,
      replan: (userId, now) => { order.push('replan'); return probe.replan(userId, now); },
    });
    const blocks = built.deps.repos.scheduledBlocks;
    const heldAtWrite: number[] = [];
    const update = blocks.update.bind(blocks);
    vi.spyOn(blocks, 'update').mockImplementation(async (...args) => {
      order.push('piece write');
      heldAtWrite.push(probe.withUserLock.held());
      return update(...args);
    });

    const result = await updateTask(serviceContext(built), 'u1', 't1', { status: 'completed' });

    expect(result.task).toMatchObject({ id: 't1', status: 'completed', completedAt: new Date(NOW) });
    expect(await blocks.findById('u1', 'running')).toMatchObject({ startsAt: iso('09:00'), endsAt: iso('09:30'), pinned: true });
    expect(heldAtWrite).toEqual([1]); // the piece's write ran inside the lock
    await result.replan;
    expect(probe.heldAtReplan).toEqual([0]); // the replan ran, and only after the lock was released
    expect(order).toEqual(['piece write', 'replan']);
  });

  it("createTask's replan promise resolves after the replan ran", async () => {
    const gate = deferred();
    const built = buildTestApp({ replanGate: () => gate.promise });
    const isScheduleUpdated = (e: { type: string }) => e.type === 'schedule.updated';

    const { task, replan } = await createTask(serviceContext(built), 'u1', {
      title: 'Write report', durationMs: 3_600_000, priority: 2, minChunkMs: 1_800_000, maxChunkMs: 3_600_000,
    });
    let settled = false;
    void replan.then(() => { settled = true; });
    await flush();

    expect(task).toMatchObject({ userId: 'u1', title: 'Write report', dueBy: null, notBefore: null });
    expect(built.emitted).toContainEqual({ type: 'task.changed', userId: 'u1', taskId: task.id, action: 'created' });
    expect(built.reconcileCalls).toHaveLength(1);
    expect(settled).toBe(false); // the replan is still in flight
    expect(built.emitted.some(isScheduleUpdated)).toBe(false);

    gate.resolve();
    await replan;
    expect(built.emitted.filter(isScheduleUpdated)).toEqual([expect.objectContaining({ userId: 'u1' })]);
  });

  it('withSpent never purges', async () => {
    const old = taskRow('t-old', { status: 'completed', completedAt: new Date(NOW - 60 * 24 * 60 * 60 * 1000) });
    const built = buildTestApp({
      tasks: [old], settings: settingsRow(false), now: () => NOW,
      blocks: [blockRow({ id: 'done', taskId: 't-old', startsAt: iso('08:00'), endsAt: iso('08:30') })],
    });
    const purge = vi.spyOn(built.deps.repos.tasks, 'purgeCompletedBefore');

    const out = await withSpent(serviceContext(built), 'u1', [old]);

    expect(out).toEqual([{ ...old, spentMs: 30 * 60_000 }]);
    expect(purge).not.toHaveBeenCalled();
    expect(await built.deps.repos.tasks.findById('u1', 't-old')).not.toBeNull();
  });
});
