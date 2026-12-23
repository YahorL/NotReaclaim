import { describe, it, expect, vi } from 'vitest';
import { NotFoundError, type ScheduledBlock, type Task, type TaskWithSubtasks } from '@notreclaim/db';
import type { WithUserLock } from '../src/user-lock.js';
import { BadRequestError } from '../src/errors.js';
import { createPinnedBlock, updateBlock } from '../src/services/blocks.js';
import { buildTestApp, serviceContext, type TestAppOptions } from './fakes.js';
import { lockProbe } from './helpers/lock-probe.js';

const NOW = Date.parse('2026-01-05T08:00:00.000Z'); // Monday, before every block below
const HOUR = 3_600_000;
const iso = (hm: string) => new Date(`2026-01-05T${hm}:00.000Z`);
const taskRow = (id: string, over: Partial<Task> = {}): Task => ({
  id, userId: 'u1', title: `Task ${id}`, priority: 1, sortOrder: 0, durationMs: 2 * HOUR, dueBy: null, notBefore: null, pausedUntil: null,
  minChunkMs: HOUR, maxChunkMs: HOUR, categoryId: null, status: 'pending', completedAt: null,
  createdAt: new Date(0), updatedAt: new Date(0), ...over,
});
// A hand-placed task block that has not begun: unpinning it removes it (isOrphanOnUnpin).
const blockRow = (over: Partial<ScheduledBlock> = {}): ScheduledBlock => ({
  id: 'b1', userId: 'u1', taskId: 't1', habitId: null, title: 'Task t1', startsAt: iso('14:00'), endsAt: iso('15:00'),
  pinned: true, googleEventId: null, googleCalendarId: null, engineKey: null, startedAt: null, stoppedAt: null,
  createdAt: new Date(0), updatedAt: new Date(0), ...over,
});
const flush = () => new Promise<void>((r) => setTimeout(r, 0));
const dataChanged = (emitted: { type: string }[]) => emitted.filter((e) => e.type === 'data.changed');
const SCHEDULE_AND_TASKS = { type: 'data.changed', userId: 'u1', resources: ['schedule', 'tasks'] };

/**
 * The test app over a lock probe. `calls` records each lock take, so a test knows the service
 * has done its unlocked reads and is waiting. The fakes hand out live rows; `findById` returns
 * detached copies here (like rows off the wire), so a service that decided from an unlocked read
 * would see the stale values and fail, instead of passing for the wrong reason.
 */
function setup(opts: TestAppOptions = {}) {
  const probe = lockProbe();
  const calls: string[] = [];
  const withUserLock: WithUserLock = (userId, fn) => { calls.push('lock'); return probe.withUserLock(userId, fn); };
  const built = buildTestApp({ tasks: [taskRow('t1')], now: () => NOW, withUserLock, replan: probe.replan, ...opts });
  const { scheduledBlocks, tasks } = built.deps.repos;
  const rawBlock = scheduledBlocks.findById.bind(scheduledBlocks);
  scheduledBlocks.findById = async (userId, id) => {
    const row = await rawBlock(userId, id);
    return row && { ...row };
  };
  const rawTask = tasks.findById.bind(tasks);
  tasks.findById = async (userId, id) => {
    const row = await rawTask(userId, id);
    return row && { ...row };
  };
  /** Hold u1's lock like a replan's compute + apply, until `open()`. */
  const holdLock = () => {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    const held = probe.withUserLock('u1', () => gate);
    return { open, held };
  };
  const allBlocks = () => scheduledBlocks.listByUserInRange('u1', new Date(0), new Date('9999-12-31T23:59:59.999Z'));
  return { ...built, ctx: serviceContext(built), probe, calls, holdLock, row: (id: string) => rawBlock('u1', id), allBlocks };
}

describe('block services', () => {
  it('updateBlock with a patch function computes from the row as read under the lock', async () => {
    const h = setup({ blocks: [blockRow()] });
    const seen: Array<{ startsAt: number; now: number }> = [];
    const laterByAnHour = (row: ScheduledBlock, now: number) => {
      seen.push({ startsAt: row.startsAt.getTime(), now });
      return { startsAt: new Date(row.startsAt.getTime() + HOUR), endsAt: new Date(row.endsAt.getTime() + HOUR) };
    };
    const { open, held } = h.holdLock();
    const pending = updateBlock(h.ctx, 'u1', 'b1', laterByAnHour);
    await vi.waitFor(() => expect(h.calls).toEqual(['lock'])); // peeked, now waiting for the lock
    // A replan moves the row while the update waits.
    await h.scheduledBlocks.update('u1', 'b1', { startsAt: iso('16:00'), endsAt: iso('17:00') });
    open();
    await held;
    const { result, replan } = await pending;

    expect(seen.at(-1)).toEqual({ startsAt: iso('16:00').getTime(), now: NOW }); // the moved row, the arrival clock
    expect(result).toEqual({ kind: 'updated', block: expect.objectContaining({ id: 'b1', startsAt: iso('17:00'), endsAt: iso('18:00') }) });
    expect(await h.row('b1')).toMatchObject({ startsAt: iso('17:00'), endsAt: iso('18:00'), pinned: true });
    await replan;
    expect(h.probe.heldAtReplan).toEqual([0]);
  });

  it('a patch function that throws BadRequestError writes nothing, releases the lock, and never replans', async () => {
    const h = setup({ blocks: [blockRow()] });
    const update = vi.spyOn(h.scheduledBlocks, 'update');
    const remove = vi.spyOn(h.scheduledBlocks, 'delete');
    const refuse = (): never => { throw new BadRequestError('Only task blocks can be moved'); };

    await expect(updateBlock(h.ctx, 'u1', 'b1', refuse)).rejects.toThrow(BadRequestError);

    // Its throw on the unlocked peek did not end the call early: the decision is the locked one.
    expect(h.calls).toEqual(['lock']);
    expect(update).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect(await h.row('b1')).toMatchObject({ startsAt: iso('14:00'), endsAt: iso('15:00'), pinned: true });
    expect(h.probe.withUserLock.held()).toBe(0);
    await flush();
    expect(h.probe.heldAtReplan).toEqual([]);
    expect(h.emitted).toEqual([]);
  });

  it('createPinnedBlock runs check on a fresh task read under the lock', async () => {
    const h = setup();
    const seen: Array<{ status: string; now: number }> = [];
    const check = (task: TaskWithSubtasks, now: number) => {
      seen.push({ status: task.status, now });
      if (task.status === 'completed') throw new BadRequestError(`Task ${task.id} is completed`);
    };
    const { open, held } = h.holdLock();
    const pending = createPinnedBlock(h.ctx, 'u1', { taskId: 't1', startsAt: iso('11:00'), endsAt: iso('12:00') }, check);
    await vi.waitFor(() => expect(h.calls).toEqual(['lock'])); // read the task, now waiting for the lock
    await h.deps.repos.tasks.update('u1', 't1', { status: 'completed' }); // completed while it waited
    open();
    await held;

    await expect(pending).rejects.toThrow(BadRequestError);
    expect(seen).toEqual([{ status: 'completed', now: NOW }]);
    expect(await h.allBlocks()).toEqual([]); // the throw wrote nothing
    expect(h.probe.withUserLock.held()).toBe(0);
    await flush();
    expect(h.probe.heldAtReplan).toEqual([]);
    expect(h.emitted).toEqual([]);
  });

  it('createPinnedBlock 404s for an unknown task before taking the lock', async () => {
    const h = setup();
    await expect(createPinnedBlock(h.ctx, 'u1', { taskId: 'nope', startsAt: iso('11:00'), endsAt: iso('12:00') }))
      .rejects.toThrow(NotFoundError);
    expect(h.calls).toEqual([]);
  });

  describe('afterMutation is never called inside the lock', () => {
    it('createPinnedBlock: creates under the lock, announces schedule + tasks once, then replans', async () => {
      const h = setup();
      const { block, replan } = await createPinnedBlock(
        h.ctx, 'u1', { taskId: 't1', startsAt: iso('11:00'), endsAt: iso('12:00') }, () => {},
      );

      expect(block).toMatchObject({ taskId: 't1', title: 'Task t1', startsAt: iso('11:00'), endsAt: iso('12:00'), pinned: true });
      expect(h.calls).toEqual(['lock']);
      expect(dataChanged(h.emitted)).toEqual([SCHEDULE_AND_TASKS]);
      await replan;
      expect(h.probe.heldAtReplan).toEqual([0]);
      // No task.changed: a block write is announced as data.changed, then the replan's update.
      expect(h.emitted.map((e) => e.type)).toEqual(['data.changed', 'schedule.updated']);
    });

    it('updateBlock: a plain drag reads the row once, under the lock (no peek), is announced once, then the replan', async () => {
      const getAccessToken = vi.fn(async () => 'at');
      const h = setup({ blocks: [blockRow({ googleEventId: 'ev1', googleCalendarId: 'cal' })], getAccessToken });
      const findById = vi.spyOn(h.scheduledBlocks, 'findById');
      const { result, replan } = await updateBlock(h.ctx, 'u1', 'b1', { startsAt: iso('10:00'), endsAt: iso('11:00'), pinned: true });

      expect(result).toEqual({ kind: 'updated', block: expect.objectContaining({ id: 'b1', startsAt: iso('10:00'), pinned: true }) });
      expect(h.calls).toEqual(['lock']);
      expect(findById).toHaveBeenCalledTimes(1); // the locked read (a stopped block's end); no peek
      expect(getAccessToken).not.toHaveBeenCalled();
      expect(dataChanged(h.emitted)).toEqual([SCHEDULE_AND_TASKS]);
      await replan;
      expect(h.probe.heldAtReplan).toEqual([0]);
      expect(h.emitted.map((e) => e.type)).toEqual(['data.changed', 'schedule.updated']);
    });

    it('updateBlock: a patch function that unpins a mirrored orphan prefetches the token at the peek and removes it', async () => {
      const getAccessToken = vi.fn(async () => 'at');
      const deleteEvent = vi.fn(async () => {});
      const h = setup({ blocks: [blockRow({ googleEventId: 'ev1', googleCalendarId: 'cal' })], getAccessToken, deleteEvent });
      const { result, replan } = await updateBlock(h.ctx, 'u1', 'b1', () => ({ pinned: false }));

      expect(result).toEqual({ kind: 'removed', id: 'b1' });
      expect(h.calls).toEqual(['lock']); // one locked section: the token was fetched before it
      expect(getAccessToken).toHaveBeenCalledTimes(1);
      expect(deleteEvent).toHaveBeenCalledWith('at', 'cal', 'ev1');
      expect(await h.row('b1')).toBeNull();
      expect(dataChanged(h.emitted)).toEqual([SCHEDULE_AND_TASKS]);
      await replan;
      expect(h.probe.heldAtReplan).toEqual([0]);
    });

    it('updateBlock: a patch function that unpins an orphan mirrored while it waited lets go, fetches a token and retries once', async () => {
      const getAccessToken = vi.fn(async () => 'at');
      const deleteEvent = vi.fn(async () => {});
      // Unmirrored at the peek: no token fetched up front.
      const h = setup({ blocks: [blockRow()], getAccessToken, deleteEvent });
      const { open, held } = h.holdLock();
      const pending = updateBlock(h.ctx, 'u1', 'b1', () => ({ pinned: false }));
      await vi.waitFor(() => expect(h.calls).toEqual(['lock']));
      expect(getAccessToken).not.toHaveBeenCalled();
      // First reconcile after linking Google: the replan mirrors the row while the update waits.
      await h.scheduledBlocks.update('u1', 'b1', { googleEventId: 'ev-new', googleCalendarId: 'cal' });
      open();
      await held;
      const { result, replan } = await pending;

      expect(result).toEqual({ kind: 'removed', id: 'b1' });
      expect(h.calls).toEqual(['lock', 'lock']);
      expect(getAccessToken).toHaveBeenCalledTimes(1);
      expect(deleteEvent).toHaveBeenCalledWith('at', 'cal', 'ev-new');
      expect(await h.row('b1')).toBeNull();
      expect(dataChanged(h.emitted)).toEqual([SCHEDULE_AND_TASKS]);
      await replan;
      expect(h.probe.heldAtReplan).toEqual([0]);
    });

    it('updateBlock: a patch function that unpins a Started row is refused (decision 2026-11-30): nothing written, no token, no Google call', async () => {
      const getAccessToken = vi.fn(async () => 'at');
      const deleteEvent = vi.fn(async () => {});
      const h = setup({ blocks: [blockRow({ googleEventId: 'ev1', googleCalendarId: 'cal', pinned: true, startedAt: iso('07:55') })], getAccessToken, deleteEvent });
      const update = vi.spyOn(h.scheduledBlocks, 'update');
      await expect(updateBlock(h.ctx, 'u1', 'b1', () => ({ pinned: false }))).rejects.toThrow(/started/i);
      expect(await h.row('b1')).toMatchObject({ pinned: true, googleEventId: 'ev1' });
      expect(update).not.toHaveBeenCalled();
      expect(getAccessToken).not.toHaveBeenCalled();
      expect(deleteEvent).not.toHaveBeenCalled();
      expect(dataChanged(h.emitted)).toEqual([]);
    });

    it.each([
      ['begun', { startsAt: iso('07:30'), endsAt: iso('08:30') }],
    ] as const)('updateBlock: a patch function that unpins a %s mirrored row updates it, never removes it', async (_name, over) => {
      const getAccessToken = vi.fn(async () => 'at');
      const deleteEvent = vi.fn(async () => {});
      const h = setup({ blocks: [blockRow({ googleEventId: 'ev1', googleCalendarId: 'cal', ...over })], getAccessToken, deleteEvent });
      const remove = vi.spyOn(h.scheduledBlocks, 'delete');
      const { result, replan } = await updateBlock(h.ctx, 'u1', 'b1', () => ({ pinned: false }));

      expect(result).toEqual({ kind: 'updated', block: expect.objectContaining({ id: 'b1', pinned: false }) });
      expect(await h.row('b1')).toMatchObject({ pinned: false, googleEventId: 'ev1' });
      expect(remove).not.toHaveBeenCalled();
      expect(getAccessToken).not.toHaveBeenCalled();
      expect(deleteEvent).not.toHaveBeenCalled();
      expect(h.calls).toEqual(['lock']);
      await replan;
      expect(h.probe.heldAtReplan).toEqual([0]);
    });

    it('updateBlock: a patch function that moves a mirrored orphan never looks up a token', async () => {
      const getAccessToken = vi.fn(async () => 'at');
      const h = setup({ blocks: [blockRow({ googleEventId: 'ev1', googleCalendarId: 'cal' })], getAccessToken });
      const { result, replan } = await updateBlock(h.ctx, 'u1', 'b1', (row) => ({
        startsAt: new Date(row.startsAt.getTime() + HOUR), endsAt: new Date(row.endsAt.getTime() + HOUR), pinned: true,
      }));

      expect(result).toEqual({ kind: 'updated', block: expect.objectContaining({ id: 'b1', startsAt: iso('15:00') }) });
      expect(getAccessToken).not.toHaveBeenCalled();
      await replan;
      expect(h.probe.heldAtReplan).toEqual([0]);
    });
  });
});
