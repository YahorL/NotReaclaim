import { describe, it, expect } from 'vitest';
import type { ScheduledBlock, Settings, Task, User } from '@notreclaim/db';
import { GoogleApiError, reconcile } from '@notreclaim/google';
import { withBlockEndWake, WAKE_SLACK_MS, type TimerApi } from '../src/block-end-wake.js';
import { makeReplan } from '../src/replan-router.js';
import { buildTestApp, tokenFor } from './fakes.js';

/**
 * The B2c Google sync fixes combined with the re-plan-after-Started batch (block-end wake-up):
 * the ONE wrapped replan, a real reconcile over the test app's repos, a fake Google calendar and
 * a manual clock.
 */

const at = (hm: string) => Date.parse(`2026-01-05T${hm}:00.000Z`); // Monday
const flush = () => new Promise((r) => setImmediate(r));

/** A manual clock and timer queue (as in block-end-wake.test.ts). */
function fakeTime(start: number) {
  let now = start;
  let n = 0;
  const queue = new Map<number, { at: number; fn: () => void }>();
  const timers: TimerApi = {
    set: (fn, ms) => { const id = ++n; queue.set(id, { at: now + ms, fn }); return id; },
    clear: (handle) => { queue.delete(handle as number); },
  };
  return {
    timers,
    now: () => now,
    pending: () => [...queue.values()].map((t) => t.at).sort((a, b) => a - b),
    async advance(to: number) {
      for (;;) {
        const due = [...queue.entries()].filter(([, t]) => t.at <= to).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        queue.delete(due[0]);
        now = due[1].at;
        due[1].fn();
        for (let i = 0; i < 20; i++) await flush();
      }
      now = to;
      for (let i = 0; i < 5; i++) await flush();
    },
  };
}

/** A Google calendar that keeps its events, honours client-chosen ids, and can refuse inserts. */
function fakeCalendar() {
  const events = new Map<string, { summary: string; start: string; end: string }>();
  let n = 0;
  const state = { insertFailure: null as Error | null, inserts: 0, deletes: [] as string[] };
  const client = {
    async listEvents() {
      return { events: [...events].map(([id, e]) => ({ id, status: 'confirmed', summary: e.summary, start: { dateTime: e.start }, end: { dateTime: e.end } })) };
    },
    async createCalendar(): Promise<{ calendarId: string }> { throw new Error('unused: the user has a calendar'); },
    async calendarExists() { return true; },
    async insertEvent(_t: string, _c: string, ev: { summary: string; startDateTime: string; endDateTime: string }, opts?: { id?: string }) {
      if (state.insertFailure) throw state.insertFailure;
      const id = opts?.id ?? `g${++n}`;
      if (events.has(id)) throw new GoogleApiError(409, 'duplicate', 'duplicate', 'global');
      state.inserts += 1;
      events.set(id, { summary: ev.summary, start: ev.startDateTime, end: ev.endDateTime });
      return { googleEventId: id };
    },
    async updateEvent(_t: string, _c: string, id: string, ev: { summary: string; startDateTime: string; endDateTime: string }) {
      if (!events.has(id)) throw new GoogleApiError(404, 'Not Found');
      events.set(id, { summary: ev.summary, start: ev.startDateTime, end: ev.endDateTime });
    },
    async patchEvent(): Promise<void> { throw new Error('unused'); },
    async deleteEvent(_t: string, _c: string, id: string) { state.deletes.push(id); events.delete(id); },
  };
  return { events, client, state };
}

const settings: Settings = {
  id: 's1', userId: 'u1', timezone: 'utc',
  workingHours: [{ weekday: 1, startMinute: 540, endMinute: 1020 }] as unknown as Settings['workingHours'],
  horizonDays: 1, defaultMinChunkMs: 1800000, defaultMaxChunkMs: 1800000,
  meetingBufferMs: 0, taskBufferMs: 0, requireStartToTrack: false, requireStartSince: null, dayStartMinute: 0, fillShortGaps: false,
  createdAt: new Date(0), updatedAt: new Date(0),
};
const task: Task = {
  id: 'X', userId: 'u1', title: 'X', priority: 1, sortOrder: 0, durationMs: 3_600_000, dueBy: null, notBefore: null, pausedUntil: null,
  minChunkMs: 1_800_000, maxChunkMs: 1_800_000, categoryId: null, status: 'pending', completedAt: null,
  createdAt: new Date(0), updatedAt: new Date(0),
};
const user = {
  id: 'u1', email: 'a@example.com', passwordHash: null, isAdmin: false, googleId: 'g-1',
  googleRefreshToken: 'enc', googleAuthBrokenAt: null, autoScheduledCalendarId: 'cal-auto',
  createdAt: new Date(0), updatedAt: new Date(0),
} as User;
/** X Started at 09:00, running to 09:30, mirrored. */
const started = (): ScheduledBlock => ({
  id: 's', userId: 'u1', taskId: 'X', habitId: null, title: 'X',
  startsAt: new Date(at('09:00')), endsAt: new Date(at('09:30')), pinned: true, startedAt: new Date(at('09:00')), stoppedAt: null,
  engineKey: 'task:X:0', googleEventId: 'g-s', googleCalendarId: 'cal-auto', createdAt: new Date(0), updatedAt: new Date(0),
});

function world() {
  const t = fakeTime(at('09:00'));
  const google = fakeCalendar();
  google.events.set('g-s', { summary: 'X', start: new Date(at('09:00')).toISOString(), end: new Date(at('09:30')).toISOString() });
  let ctx!: ReturnType<typeof buildTestApp>;
  const replanCalls: number[] = [];
  const inner = makeReplan({
    reconcile: (userId, now, onRowFailure) => {
      replanCalls.push(now);
      return reconcile({
        client: google.client as never,
        tokens: { getAccessToken: async () => 'access-1' },
        users: ctx.users,
        scheduledBlocks: ctx.scheduledBlocks,
        schedulingRepos: {
          settings: ctx.settings, calendarEvents: ctx.calendarEvents, tasks: ctx.tasks,
          habits: ctx.habits, scheduledBlocks: ctx.scheduledBlocks, categories: ctx.categories,
        },
        exclusive: (fn) => ctx.withUserLock(userId, fn),
        onRowFailure,
      }, userId, now);
    },
    planLocally: async () => { throw new Error('unused: the user is connected'); },
    isConnected: async () => true,
  });
  // Built before the app: listBlocks and the replan reach `ctx` only once they run.
  const wrapped = (() => {
    let w: ReturnType<typeof withBlockEndWake> | null = null;
    return () => w ??= withBlockEndWake(inner, {
      listBlocks: (userId, from, to) => ctx.scheduledBlocks.listByUserInRange(userId, from, to),
      bus: ctx.events, now: t.now, timers: t.timers,
    });
  })();
  ctx = buildTestApp({
    settings, tasks: [task], blocks: [started()], users: [user], now: t.now,
    accessToken: 'access-1', deleteEvent: google.client.deleteEvent,
    replan: (userId, now) => wrapped().replan(userId, now),
  });
  const rows = () => ctx.scheduledBlocks.listByUserInRange('u1', new Date(0), new Date('9999-12-31T23:59:59.999Z'));
  return { t, google, ctx, replan: (now: number) => wrapped().replan('u1', now), rows, replanCalls };
}

describe('B2c × re-plan after Started', () => {
  it('the wake-up\'s replan with Google refusing inserts: the rest of the task is saved at once (app first), counted attachFailed; the timer does not spin; the next replan sends it', async () => {
    const w = world();
    expect(await w.replan(at('09:00'))).toMatchObject({ created: 0, deleted: 0, attached: 0 }); // held: nothing more planned
    await flush();
    expect(w.t.pending()).toEqual([at('09:30') + WAKE_SLACK_MS]);

    w.google.state.insertFailure = new GoogleApiError(503, 'backend error');
    await w.t.advance(at('09:31'));

    expect(w.replanCalls).toEqual([at('09:00'), at('09:30') + WAKE_SLACK_MS]);
    const rest = (await w.rows()).filter((r) => r.id !== 's');
    expect(rest.map((r) => [r.taskId, r.googleEventId])).toEqual([['X', null]]); // saved, unmirrored
    const updated = w.ctx.emitted.filter((e) => e.type === 'schedule.updated');
    expect(updated.at(-1)).toMatchObject({ counts: { created: 1, attachFailed: 1 } });
    expect(w.t.pending()).toEqual([]); // no Started block ends after it: no re-arm, no spin
    await w.t.advance(at('10:30'));
    expect(w.replanCalls).toHaveLength(2);

    // Google is back before that piece begins: the next replan sends it under its row's id.
    w.google.state.insertFailure = null;
    const startsAt = rest[0]!.startsAt.getTime();
    expect(await w.replan(startsAt - 60_000)).toMatchObject({ created: 0, attached: 1 });
    expect(w.google.events.size).toBe(2);
  });

  // Was the known limit "… is never sent" (attached: 0, still null ids, 1 event). Changed on
  // purpose 2026-11-29 (owner decision 2026-11-28): a piece still running when Google is back is
  // sent once, then never written again.
  it('a piece saved while Google refused it that has BEGUN before Google is back (automatic tracking: frozen) is sent once while it still runs', async () => {
    const w = world();
    await w.replan(at('09:00'));
    w.google.state.insertFailure = new GoogleApiError(503, 'backend error');
    await w.t.advance(at('09:31'));
    const [rest] = (await w.rows()).filter((r) => r.id !== 's');
    w.google.state.insertFailure = null;
    const res = await w.replan(rest!.startsAt.getTime() + 60_000);
    expect(res).toMatchObject({ created: 0, attached: 1 });
    expect((await w.rows()).find((r) => r.id === rest!.id)!.googleEventId).not.toBeNull();
    expect(w.google.events.size).toBe(2);
    // Sent once: the next cycle writes nothing for it.
    const again = await w.replan(rest!.startsAt.getTime() + 2 * 60_000);
    expect(again).toMatchObject({ created: 0, attached: 0, updated: 0 });
    expect(w.google.events.size).toBe(2);
  });

  it('deleting a task with a running Started block removes its in-progress event and the after-mutation replan cancels the wake-up', async () => {
    const w = world();
    await w.replan(at('09:00'));
    await flush();
    expect(w.t.pending()).toEqual([at('09:30') + WAKE_SLACK_MS]);

    const res = await w.ctx.app.inject({ method: 'DELETE', url: '/tasks/X', headers: { authorization: `Bearer ${await tokenFor(w.ctx.app)}` } });
    expect(res.statusCode).toBe(204);
    for (let i = 0; i < 20; i++) await flush();

    expect(w.google.state.deletes).toEqual(['g-s']); // ends after now: removed (owner decision)
    expect(await w.rows()).toEqual([]);
    expect(w.t.pending()).toEqual([]); // the replan after the delete re-armed from the rows: none left
    await w.t.advance(at('10:00'));
    expect(w.replanCalls).toHaveLength(2); // the initial one and the delete's; no wake-up
  });
});
