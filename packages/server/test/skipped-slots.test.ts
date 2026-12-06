/**
 * Skipped slots (2026-12-02): GET /schedule/not-here lists the user's "not here" markers whose slot
 * is still ahead, with the task's or habit's title, soonest first — so Undo is possible after the
 * 8-second toast has gone.
 */
import { describe, it, expect } from 'vitest';
import type { Habit, Settings, Task } from '@notreclaim/db';
import { buildTestApp, fakeNotHereRepo, tokenFor } from './fakes.js';

const iso = (hm: string, day = '2026-01-05') => new Date(`${day}T${hm}:00.000Z`);
const settings = (): Settings => ({
  id: 's1', userId: 'u1', timezone: 'utc', workingHours: [] as unknown as Settings['workingHours'],
  horizonDays: 7, defaultMinChunkMs: 1_800_000, defaultMaxChunkMs: 3_600_000,
  meetingBufferMs: 0, taskBufferMs: 0, requireStartToTrack: false, requireStartSince: null, dayStartMinute: 0, fillShortGaps: false,
  createdAt: new Date(0), updatedAt: new Date(0),
});
const taskRow = (id: string, title: string, userId = 'u1'): Task => ({
  id, userId, title, priority: 1, sortOrder: 0, durationMs: 3_600_000, dueBy: null, notBefore: null, pausedUntil: null,
  minChunkMs: 1_800_000, maxChunkMs: 3_600_000, categoryId: null, status: 'pending', completedAt: null,
  createdAt: new Date(0), updatedAt: new Date(0),
});
const habitRow = (id: string, title: string): Habit => ({
  id, userId: 'u1', title, priority: 2, chunkMs: 1_800_000, perPeriod: 3, periodType: 'week',
  preferredStartMinute: null, preferredEndMinute: null, eligibleDays: [1, 2, 3], status: 'active',
  createdAt: new Date(0), updatedAt: new Date(0),
});

async function setup() {
  const notHere = fakeNotHereRepo();
  await notHere.create('u1', { id: 'later', taskId: 't1', engineKey: 'task:t1:1', startsAt: iso('14:00'), endsAt: iso('15:00') }, { now: iso('08:00') });
  await notHere.create('u1', { id: 'habit', habitId: 'h1', startsAt: iso('09:00', '2026-01-06'), endsAt: iso('09:30', '2026-01-06') }, { now: iso('08:01') });
  await notHere.create('u1', { id: 'soon', taskId: 't1', startsAt: iso('11:00'), endsAt: iso('12:00') }, { now: iso('08:02') });
  await notHere.create('u1', { id: 'passed', taskId: 't1', startsAt: iso('08:30'), endsAt: iso('09:00') }, { now: iso('08:03') }); // ended at 09:00
  await notHere.create('u1', { id: 'orphan', taskId: 'gone', startsAt: iso('13:00'), endsAt: iso('13:30') }, { now: iso('08:04') });
  await notHere.create('u2', { id: 'theirs', taskId: 't9', startsAt: iso('13:00'), endsAt: iso('14:00') }, { now: iso('08:05') });
  const ctx = buildTestApp({
    settings: settings(), notHere, now: () => iso('10:00').getTime(),
    tasks: [taskRow('t1', 'Write spec'), taskRow('t9', 'Not mine', 'u2')], habits: [habitRow('h1', 'Walk')],
  });
  return ctx;
}

describe('GET /schedule/not-here', () => {
  it('lists the user\'s skipped slots still ahead, with titles, soonest first', async () => {
    const ctx = await setup();
    const res = await ctx.app.inject({ method: 'GET', url: '/schedule/not-here', headers: { authorization: `Bearer ${await tokenFor(ctx.app)}` } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual([
      { id: 'soon', taskId: 't1', habitId: null, title: 'Write spec', startsAt: '2026-01-05T11:00:00.000Z', endsAt: '2026-01-05T12:00:00.000Z', createdAt: '2026-01-05T08:02:00.000Z' },
      { id: 'later', taskId: 't1', habitId: null, title: 'Write spec', startsAt: '2026-01-05T14:00:00.000Z', endsAt: '2026-01-05T15:00:00.000Z', createdAt: '2026-01-05T08:00:00.000Z' },
      { id: 'habit', taskId: null, habitId: 'h1', title: 'Walk', startsAt: '2026-01-06T09:00:00.000Z', endsAt: '2026-01-06T09:30:00.000Z', createdAt: '2026-01-05T08:01:00.000Z' },
    ]);
  });

  it('a slot ending exactly now is no longer listed', async () => {
    const ctx = await setup();
    const atNoon = buildTestApp({ settings: settings(), notHere: ctx.notHere, now: () => iso('12:00').getTime(), tasks: [taskRow('t1', 'Write spec')], habits: [habitRow('h1', 'Walk')] });
    const res = await atNoon.app.inject({ method: 'GET', url: '/schedule/not-here', headers: { authorization: `Bearer ${await tokenFor(atNoon.app)}` } });
    expect(res.json().map((r: { id: string }) => r.id)).toEqual(['later', 'habit']);
  });

  it('needs a session (401)', async () => {
    const ctx = await setup();
    expect((await ctx.app.inject({ method: 'GET', url: '/schedule/not-here' })).statusCode).toBe(401);
  });

  it('the Undo route still answers to DELETE (the GET does not shadow it)', async () => {
    const ctx = await setup();
    const res = await ctx.app.inject({ method: 'DELETE', url: '/schedule/not-here/soon', headers: { authorization: `Bearer ${await tokenFor(ctx.app)}` } });
    expect(res.statusCode).toBe(204);
  });
});
