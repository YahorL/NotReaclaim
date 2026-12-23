/**
 * "Not here" (2026-12-01): × on a future task block or habit occurrence removes it (row and Google
 * event, as before), remembers its slot (NotHereSlot) and re-plans at once; Undo forgets the slot
 * and re-plans. Past blocks (remove from record) and running Started blocks are unchanged.
 */
import { describe, it, expect, vi } from 'vitest';
import type { ScheduledBlock, Settings, Task } from '@notreclaim/db';
import { planLocally } from '@notreclaim/core';
import { makeReplan } from '../src/replan-router.js';
import { buildTestApp, fakeNotHereRepo, tokenFor } from './fakes.js';

const iso = (hm: string, day = '2026-01-05') => new Date(`${day}T${hm}:00.000Z`);
function block(over: Partial<ScheduledBlock> = {}): ScheduledBlock {
  return {
    id: 'b1', userId: 'u1', taskId: 't1', habitId: null, title: 'Focus',
    startsAt: iso('09:00'), endsAt: iso('10:00'), pinned: false, googleEventId: null, googleCalendarId: null,
    engineKey: 'task:t1:0', startedAt: null, stoppedAt: null, createdAt: new Date(0), updatedAt: new Date(0), ...over,
  };
}
function settings(over: Partial<Settings> = {}): Settings {
  return {
    id: 's1', userId: 'u1', timezone: 'utc',
    workingHours: [1, 2, 3, 4, 5].map((weekday) => ({ weekday, startMinute: 540, endMinute: 1020 })) as unknown as Settings['workingHours'],
    horizonDays: 7, defaultMinChunkMs: 1_800_000, defaultMaxChunkMs: 3_600_000,
    meetingBufferMs: 0, taskBufferMs: 0, requireStartToTrack: false, requireStartSince: null, dayStartMinute: 0, fillShortGaps: false,
    createdAt: new Date(0), updatedAt: new Date(0), ...over,
  };
}
const taskRow = (id: string): Task => ({
  id, userId: 'u1', title: id, priority: 1, sortOrder: 0, durationMs: 3_600_000, dueBy: null, notBefore: null, pausedUntil: null,
  minChunkMs: 1_800_000, maxChunkMs: 3_600_000, categoryId: null, status: 'pending', completedAt: null,
  createdAt: new Date(0), updatedAt: new Date(0),
});

async function app(blocks: ScheduledBlock[], at: string, opts: { deleteEvent?: (id: string) => void } = {}) {
  const ctx = buildTestApp({
    blocks, settings: settings(), now: () => iso(at).getTime(), accessToken: 'access-1',
    deleteEvent: async (_t, _c, id) => { opts.deleteEvent?.(id); },
  });
  const token = await tokenFor(ctx.app);
  const send = (method: 'DELETE', url: string) => ctx.app.inject({ method, url, headers: { authorization: `Bearer ${token}` } });
  return { ...ctx, send };
}

describe('DELETE /schedule/:id on a FUTURE block: "not here"', () => {
  it('a future task block: 204; the row is gone; its slot is remembered for its task under the block\'s id; re-planned at once; announced', async () => {
    const a = await app([block()], '08:00');
    const res = await a.send('DELETE', '/schedule/b1');
    expect(res.statusCode).toBe(204);
    expect(a.notHere.all()).toEqual([expect.objectContaining({ id: 'b1', taskId: 't1', habitId: null, startsAt: iso('09:00'), endsAt: iso('10:00') })]);
    expect(await a.scheduledBlocks.findById('u1', 'b1')).toBeNull();
    expect(a.notHere.createCalls[0]!.opts).toEqual({ now: iso('08:00'), maxPerUser: 200 });
    await vi.waitFor(() => expect(a.reconcileCalls).toHaveLength(1));
    expect(a.emitted).toContainEqual({ type: 'data.changed', userId: 'u1', resources: ['schedule', 'tasks'] });
  });

  it('the marker keeps the removed piece\'s engine key (its index stays reserved for the task)', async () => {
    const a = await app([block({ engineKey: 'task:t1:1' })], '08:00');
    await a.send('DELETE', '/schedule/b1');
    expect(a.notHere.all()).toEqual([expect.objectContaining({ engineKey: 'task:t1:1' })]);
  });

  it('a marker that fails to save never fails the delete: 204, announced, re-planned, ONE warn line (the time may come back at the next replan)', async () => {
    const notHere = fakeNotHereRepo();
    notHere.create = async () => { throw new Error('db hiccup'); };
    const ctx = buildTestApp({ blocks: [block()], settings: settings(), now: () => iso('08:00').getTime(), notHere });
    await ctx.app.ready();
    const warn = vi.spyOn(ctx.app.log, 'warn');
    const token = await tokenFor(ctx.app);
    const res = await ctx.app.inject({ method: 'DELETE', url: '/schedule/b1', headers: { authorization: `Bearer ${token}` } });
    expect(res.statusCode).toBe(204);
    expect(await ctx.scheduledBlocks.findById('u1', 'b1')).toBeNull();
    expect(ctx.emitted).toContainEqual({ type: 'data.changed', userId: 'u1', resources: ['schedule', 'tasks'] });
    await vi.waitFor(() => expect(ctx.reconcileCalls).toHaveLength(1));
    const lines = warn.mock.calls.filter((c) => String(c[1]).includes('not here'));
    expect(lines).toEqual([[{ err: expect.any(Error), userId: 'u1', blockId: 'b1' }, 'not here: marker not saved (the time may come back at the next replan)']]);
  });

  it('a future habit occurrence: its slot is remembered for its habit (that day is skipped)', async () => {
    const a = await app([block({ taskId: null, habitId: 'h1', engineKey: 'habit:h1:x' })], '08:00');
    expect((await a.send('DELETE', '/schedule/b1')).statusCode).toBe(204);
    expect(a.notHere.all()).toEqual([expect.objectContaining({ taskId: null, habitId: 'h1' })]);
  });

  it('a future hand-placed (pinned) block: removed and remembered too', async () => {
    const a = await app([block({ pinned: true, engineKey: null })], '08:00');
    expect((await a.send('DELETE', '/schedule/b1')).statusCode).toBe(204);
    expect(a.notHere.all()).toHaveLength(1);
  });

  it('a mirrored future block: its Google event is removed as before, and the slot remembered', async () => {
    const removed: string[] = [];
    const a = await app([block({ googleEventId: 'g-1', googleCalendarId: 'cal-auto' })], '08:00', { deleteEvent: (id) => removed.push(id) });
    expect((await a.send('DELETE', '/schedule/b1')).statusCode).toBe(204);
    expect(removed).toEqual(['g-1']);
    expect(a.notHere.all()).toHaveLength(1);
  });

  it.each([
    ['a past task block (remove from record)', block({ startsAt: iso('06:00'), endsAt: iso('07:00') }), 1],
    ['a past habit block', block({ taskId: null, habitId: 'h1', engineKey: 'habit:h1:x', startsAt: iso('06:00'), endsAt: iso('07:00') }), 0],
    ['a habit occurrence that has begun', block({ taskId: null, habitId: 'h1', engineKey: 'habit:h1:x', startsAt: iso('07:30'), endsAt: iso('08:30') }), 0],
  ])('%s: nothing remembered (unchanged)', async (_label, row, replans) => {
    const a = await app([row], '08:00');
    expect((await a.send('DELETE', '/schedule/b1')).statusCode).toBe(204);
    expect(a.notHere.all()).toEqual([]);
    await new Promise((r) => setImmediate(r));
    expect(a.reconcileCalls).toHaveLength(replans);
  });

  it('a running Started block: still refused (400), nothing remembered', async () => {
    const a = await app([block({ pinned: true, startedAt: iso('09:00') })], '09:30');
    expect((await a.send('DELETE', '/schedule/b1')).statusCode).toBe(400);
    expect(a.notHere.all()).toEqual([]);
  });
});

describe('DELETE /schedule/not-here/:id (Undo)', () => {
  it('forgets the slot, announces the schedule change and re-plans; 404 for an unknown or another user\'s marker', async () => {
    const notHere = fakeNotHereRepo();
    const mine = await notHere.create('u1', { taskId: 't1', startsAt: iso('09:00'), endsAt: iso('10:00') });
    const theirs = await notHere.create('u2', { taskId: 't9', startsAt: iso('09:00'), endsAt: iso('10:00') });
    const ctx = buildTestApp({ settings: settings(), notHere, now: () => iso('08:00').getTime() });
    const token = await tokenFor(ctx.app);
    const undo = (id: string) => ctx.app.inject({ method: 'DELETE', url: `/schedule/not-here/${id}`, headers: { authorization: `Bearer ${token}` } });
    expect((await undo(mine.id)).statusCode).toBe(204);
    expect(notHere.all().map((m) => m.id)).toEqual([theirs.id]);
    await vi.waitFor(() => expect(ctx.reconcileCalls).toHaveLength(1));
    expect(ctx.emitted).toContainEqual({ type: 'data.changed', userId: 'u1', resources: ['schedule'] });
    expect((await undo(mine.id)).statusCode).toBe(404);
    expect((await undo(theirs.id)).statusCode).toBe(404);
    expect(notHere.all().map((m) => m.id)).toEqual([theirs.id]);
  });
});

describe('end to end through planLocally: × moves the time elsewhere, Undo brings it back', () => {
  it('X planned 09:00–10:00; × at 08:00 → X at 10:00–11:00; Undo → back at 09:00–10:00', async () => {
    let ctx!: ReturnType<typeof buildTestApp>;
    const replan = makeReplan({
      reconcile: async () => { throw new Error('not connected'); },
      planLocally: (userId, now, report) => planLocally({
        settings: ctx.settings, calendarEvents: ctx.calendarEvents, tasks: { listByUser: async () => [taskRow('t1')] },
        habits: { listByUser: async () => [] }, scheduledBlocks: ctx.scheduledBlocks, categories: { listByUser: async () => [] },
        notHere: ctx.notHere,
      }, ctx.scheduledBlocks, userId, now, undefined, report),
      isConnected: async () => false,
    });
    ctx = buildTestApp({ settings: settings(), replan, now: () => iso('08:00').getTime() });
    await replan('u1', iso('08:00').getTime());
    const times = async () => (await ctx.scheduledBlocks.listByUserInRange('u1', new Date(0), new Date('9999-12-31T23:59:59.999Z')))
      .filter((b) => b.taskId === 't1').map((b) => `${b.startsAt.toISOString().slice(11, 16)}–${b.endsAt.toISOString().slice(11, 16)}`);
    expect(await times()).toEqual(['09:00–10:00']);
    const [row] = await ctx.scheduledBlocks.listByUserInRange('u1', new Date(0), new Date('9999-12-31T23:59:59.999Z'));
    const token = await tokenFor(ctx.app);
    const res = await ctx.app.inject({ method: 'DELETE', url: `/schedule/${row!.id}`, headers: { authorization: `Bearer ${token}` } });
    await vi.waitFor(async () => expect(await times()).toEqual(['10:00–11:00']));
    expect(res.statusCode).toBe(204);
    const undo = await ctx.app.inject({ method: 'DELETE', url: `/schedule/not-here/${row!.id}`, headers: { authorization: `Bearer ${token}` } });
    expect(undo.statusCode).toBe(204);
    await vi.waitFor(async () => expect(await times()).toEqual(['09:00–10:00']));
  });
});
