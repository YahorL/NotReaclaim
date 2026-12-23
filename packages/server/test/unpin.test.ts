import { describe, it, expect, vi } from 'vitest';
import { planLocally } from '@notreclaim/core';
import type { ScheduledBlock, Settings, Task } from '@notreclaim/db';
import { makeReplan } from '../src/replan-router.js';
import { createUserLock, type WithUserLock } from '../src/user-lock.js';
import { buildTestApp, tokenFor, type TestAppOptions } from './fakes.js';

/**
 * Unpin fix (spec, Risks 4): a hand-placed task block (no engineKey) that was never Started and
 * has not begun is invisible to the replan once unpinned — apply only diffs or sweeps KEYED
 * unpinned rows, and assemble treats only pinned or frozen rows as busy — so it stayed on the
 * planner (and in Google) while the engine placed the task's time again. PATCH {pinned:false}
 * now removes such a row (and its Google event) so the replan re-places that time once.
 */

const T = (iso: string) => new Date(iso);
const NOW = Date.parse('2026-01-05T08:00:00.000Z'); // Monday

function block(over: Partial<ScheduledBlock> = {}): ScheduledBlock {
  return {
    id: 'b1', userId: 'u1', taskId: 't1', habitId: null, title: 'Focus',
    startsAt: T('2026-01-05T14:00:00.000Z'), endsAt: T('2026-01-05T15:00:00.000Z'),
    pinned: true, googleEventId: 'ev1', googleCalendarId: 'cal', engineKey: null,
    startedAt: null, stoppedAt: null, createdAt: new Date(0), updatedAt: new Date(0), ...over,
  };
}
const settings = (): Settings => ({
  id: 's1', userId: 'u1', timezone: 'utc',
  workingHours: [{ weekday: 1, startMinute: 540, endMinute: 1020 }] as unknown as Settings['workingHours'],
  horizonDays: 1, defaultMinChunkMs: 3_600_000, defaultMaxChunkMs: 3_600_000,
  meetingBufferMs: 0, taskBufferMs: 0, requireStartToTrack: false, requireStartSince: null, dayStartMinute: 0, fillShortGaps: false,
  createdAt: new Date(0), updatedAt: new Date(0),
});
const task = (): Task => ({
  id: 't1', userId: 'u1', title: 'Focus', priority: 1, sortOrder: 0, durationMs: 3_600_000, dueBy: null, notBefore: null, pausedUntil: null,
  minChunkMs: 3_600_000, maxChunkMs: 3_600_000, categoryId: null, status: 'pending', completedAt: null,
  createdAt: new Date(0), updatedAt: new Date(0),
});

/**
 * A real local replan over the test app's fakes, exactly as server.ts wires it: makeReplan with
 * planLocally, and the app's own lock passed as `exclusive`.
 */
function setup(opts: TestAppOptions & { onReplan?: () => void; localReplan?: boolean } = {}) {
  const { onReplan, localReplan = true, ...rest } = opts;
  let ctx!: ReturnType<typeof buildTestApp>;
  const replan = makeReplan({
    reconcile: async () => { throw new Error('not connected'); },
    planLocally: (userId, now, report) => {
      onReplan?.();
      return planLocally({
        settings: ctx.settings,
        calendarEvents: ctx.calendarEvents,
        tasks: { listByUser: async () => [task()] },
        habits: { listByUser: async () => [] },
        scheduledBlocks: ctx.scheduledBlocks,
        categories: { listByUser: async () => [] },
      }, ctx.scheduledBlocks, userId, now, (fn) => ctx.withUserLock(userId, fn), report);
    },
    isConnected: async () => false,
    clock: () => NOW,
  });
  const deleteEvent = vi.fn(async () => {});
  ctx = buildTestApp({
    settings: settings(), tasks: [task()], blocks: [block()], accessToken: 'at', deleteEvent,
    // localReplan: false keeps buildTestApp's recording fake replan.
    now: () => NOW, ...(localReplan ? { replan } : {}), ...rest,
  });
  const inject = async (method: 'PATCH' | 'DELETE', url: string, payload?: Record<string, unknown>) => {
    const token = await tokenFor(ctx.app);
    return ctx.app.inject({ method, url, headers: { authorization: `Bearer ${token}` }, ...(payload ? { payload } : {}) });
  };
  return { ...ctx, inject, deleteEvent };
}

const replanned = (emitted: { type: string }[]) => vi.waitFor(() => expect(emitted.some((e) => e.type === 'schedule.updated')).toBe(true));

describe('PATCH /schedule/:id {pinned:false} on a hand-placed block that has not begun', () => {
  it('unpinning a hand-placed, never-started block that has not begun removes it and the replan places the task once', async () => {
    const { inject, emitted, scheduledBlocks } = setup();
    const res = await inject('PATCH', '/schedule/b1', { pinned: false });
    expect(res.statusCode).toBe(200);
    await replanned(emitted);
    expect(await scheduledBlocks.findById('u1', 'b1')).toBeNull();
    const rows = (await scheduledBlocks.listByUserInRange('u1', new Date(0), new Date('9999-12-31T23:59:59.999Z'))).filter((r) => r.taskId === 't1');
    expect(rows.reduce((ms, r) => ms + (r.endsAt.getTime() - r.startsAt.getTime()), 0)).toBe(3_600_000);
  });

  it("responds 200 { id: 'b1', removed: true } and announces schedule + tasks", async () => {
    const { inject, emitted } = setup();
    const res = await inject('PATCH', '/schedule/b1', { pinned: false });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ id: 'b1', removed: true });
    expect(emitted.filter((e) => e.type === 'data.changed')).toEqual([{ type: 'data.changed', userId: 'u1', resources: ['schedule', 'tasks'] }]);
    await replanned(emitted);
  });

  it('removes the Google event, and the replan starts only after the lock is released', async () => {
    const lock = createUserLock();
    const heldAtReplan: number[] = [];
    const { inject, emitted, deleteEvent } = setup({ withUserLock: lock, onReplan: () => heldAtReplan.push(lock.held()) });
    const res = await inject('PATCH', '/schedule/b1', { pinned: false });
    expect(res.statusCode).toBe(200);
    await replanned(emitted);
    expect(deleteEvent).toHaveBeenCalledTimes(1);
    expect(deleteEvent).toHaveBeenCalledWith('at', 'cal', 'ev1');
    expect(heldAtReplan).toEqual([0]);
  });

  it.each([
    ['keyed', { engineKey: 'task:t1:0' }],
    ['begun', { startsAt: T('2026-01-05T08:00:00.000Z'), endsAt: T('2026-01-05T09:00:00.000Z') }],
    ['habit', { taskId: null, habitId: 'h1' }],
  ] as const)('stays a plain unpin: %s', async (_name, over) => {
    // The default (recording) replan: what a later replan does with the row is apply's business.
    const getAccessToken = vi.fn(async () => 'at');
    const { inject, scheduledBlocks, deleteEvent } = setup({ blocks: [block(over)], localReplan: false, getAccessToken });
    const res = await inject('PATCH', '/schedule/b1', { pinned: false });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ id: 'b1', pinned: false });
    expect(res.json()).not.toHaveProperty('removed');
    expect(await scheduledBlocks.findById('u1', 'b1')).toMatchObject({ pinned: false });
    expect(deleteEvent).not.toHaveBeenCalled();
    expect(getAccessToken).not.toHaveBeenCalled();
  });

  it('a Started block is never unpinned (decision 2026-11-30): 400, the row untouched, no token, no Google call', async () => {
    const getAccessToken = vi.fn(async () => 'at');
    const { inject, scheduledBlocks, deleteEvent } = setup({ blocks: [block({ pinned: true, startedAt: T('2026-01-05T07:55:00.000Z') })], localReplan: false, getAccessToken });
    const res = await inject('PATCH', '/schedule/b1', { pinned: false });
    expect(res.statusCode).toBe(400);
    expect(res.json().message).toMatch(/Stop/);
    expect(await scheduledBlocks.findById('u1', 'b1')).toMatchObject({ pinned: true });
    expect(deleteEvent).not.toHaveBeenCalled();
    expect(getAccessToken).not.toHaveBeenCalled();
  });

  it('a block mirrored by a replan while the request waited: lets go, fetches a token, retakes the lock, removes the event', async () => {
    const lock = createUserLock();
    const calls: string[] = [];
    const withUserLock: WithUserLock = (userId, fn) => { calls.push('lock'); return lock(userId, fn); };
    const getAccessToken = vi.fn(async () => 'at');
    // Unmirrored when the request arrives: no token fetched up front.
    const { inject, scheduledBlocks, deleteEvent } = setup({
      blocks: [block({ googleEventId: null, googleCalendarId: null })], localReplan: false, withUserLock, getAccessToken,
    });
    // Detached copies, like rows off the wire: with live references a route that decided from
    // its unlocked peek would still see the replan's ids and pass for the wrong reason.
    const findById = scheduledBlocks.findById;
    scheduledBlocks.findById = async (userId, id) => {
      const row = await findById(userId, id);
      return row && { ...row };
    };
    // Hold the lock like a replan's compute + apply.
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    const held = lock('u1', async () => {
      await gate;
      // First reconcile after linking Google: the replan attaches an event to the row.
      await scheduledBlocks.update('u1', 'b1', { googleEventId: 'ev-new', googleCalendarId: 'cal' });
    });
    const res = inject('PATCH', '/schedule/b1', { pinned: false });
    await vi.waitFor(() => expect(calls).toEqual(['lock']));
    expect(getAccessToken).not.toHaveBeenCalled();
    open();
    await held;
    const reply = await res;
    expect(reply.statusCode).toBe(200);
    expect(reply.json()).toEqual({ id: 'b1', removed: true });
    expect(calls).toEqual(['lock', 'lock']);
    expect(getAccessToken).toHaveBeenCalledTimes(1);
    expect(deleteEvent).toHaveBeenCalledWith('at', 'cal', 'ev-new');
    expect(await scheduledBlocks.findById('u1', 'b1')).toBeNull();
  });

  it('a drag (pinned: true) never looks up a Google token', async () => {
    const getAccessToken = vi.fn(async () => 'at');
    const { inject, scheduledBlocks } = setup({ localReplan: false, getAccessToken });
    const res = await inject('PATCH', '/schedule/b1', { startsAt: '2026-01-05T10:00:00.000Z', endsAt: '2026-01-05T11:00:00.000Z', pinned: true });
    expect(res.statusCode).toBe(200);
    expect(await scheduledBlocks.findById('u1', 'b1')).toMatchObject({ startsAt: T('2026-01-05T10:00:00.000Z'), pinned: true });
    expect(getAccessToken).not.toHaveBeenCalled();
  });
});
