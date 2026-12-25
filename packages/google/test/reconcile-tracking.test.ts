/**
 * Automatic time tracking through the real Google path: detectDrift + compute + apply, polled
 * every 5 minutes against a calendar that remembers what was written to it. A running or
 * finished task piece must neither be moved (in the DB or on Google) nor be misread by drift.
 */
import { describe, it, expect } from 'vitest';
import type { ScheduledBlock, CreateScheduledBlockInput, UpdateScheduledBlockInput, Settings, Task, CalendarEvent, NotHereSlot } from '@notreclaim/db';
import { computeSpentMs, exactStartMs, MAX_HORIZON_DAYS, MS_PER_DAY, startBlockPatch, stopBlockEndMs, stopPauseUntilMs, type SchedulingRepositories } from '@notreclaim/core';
import { reconcile } from '../src/reconcile.js';
import type { GoogleEvent, GoogleEventWrite, ListEventsArgs, ListEventsResult } from '../src/client.js';
import { FakeGoogleClient, fakeTokenProvider, fakeUserRepo, makeScheduledBlock, makeSettings, makeTask, makeUser } from './fakes.js';

const at = (hhmm: string, day = '2026-01-05') => Date.parse(`${day}T${hhmm}:00.000Z`); // Monday 5 Jan 2026, UTC
/** "HH:MM–HH:MM" on Monday 5 Jan, "MM-DD HH:MM–HH:MM" on any other day. */
const span = (start: string, end: string) =>
  `${start.slice(0, 10) === '2026-01-05' ? '' : `${start.slice(5, 10)} `}${start.slice(11, 16)}–${end.slice(11, 16)}`;
const H = 3_600_000;
const M = 60_000;

/** Google keeps whole seconds: milliseconds sent are dropped. */
const toWholeSecond = (iso: string) => new Date(Math.floor(Date.parse(iso) / 1000) * 1000).toISOString();

/** A calendar that keeps its events (to the whole second) and lists the ones overlapping [timeMin, timeMax), like Google. */
class CalendarClient extends FakeGoogleClient {
  readonly events = new Map<string, GoogleEvent>();
  clock = 0;
  private n = 0;

  private store(id: string, e: GoogleEventWrite) {
    this.events.set(id, {
      id, status: 'confirmed', summary: e.summary,
      start: { dateTime: toWholeSecond(e.startDateTime) }, end: { dateTime: toWholeSecond(e.endDateTime) }, updated: new Date(this.clock).toISOString(),
    });
  }

  override async insertEvent(token: string, calendarId: string, e: GoogleEventWrite) {
    await super.insertEvent(token, calendarId, e);
    const googleEventId = `ev-${++this.n}`;
    this.store(googleEventId, e);
    return { googleEventId };
  }

  override async updateEvent(token: string, calendarId: string, id: string, e: GoogleEventWrite) {
    await super.updateEvent(token, calendarId, id, e);
    this.store(id, e);
  }

  override async deleteEvent(token: string, calendarId: string, id: string) {
    await super.deleteEvent(token, calendarId, id);
    this.events.delete(id);
  }

  override async listEvents(args: ListEventsArgs): Promise<ListEventsResult> {
    this.listCalls.push(args);
    const min = Date.parse(args.timeMin!);
    const max = Date.parse(args.timeMax!);
    return {
      events: [...this.events.values()].filter((e) => Date.parse(e.end!.dateTime!) > min && Date.parse(e.start!.dateTime!) < max),
    };
  }

  /** Every event's span (see `span`), sorted. */
  times(): string[] {
    return [...this.events.values()].map((e) => span(e.start!.dateTime!, e.end!.dateTime!)).sort();
  }
}

/** Block store honouring the range and the unique (userId, engineKey); `updatedAt` follows the clock. */
function blockStore(clock: () => number) {
  let rows: ScheduledBlock[] = [];
  let n = 0;
  const keyFree = (key: string | null | undefined, self: string | null) => {
    if (key != null && rows.some((r) => r.engineKey === key && r.id !== self)) throw new Error(`unique engineKey violated: ${key}`);
  };
  return {
    rows: () => rows,
    async listByUserInRange(_u: string, s: Date, e: Date) { return rows.filter((b) => b.startsAt < e && b.endsAt > s).map((b) => ({ ...b })); },
    async create(userId: string, data: CreateScheduledBlockInput) {
      keyFree(data.engineKey, null);
      const row = makeScheduledBlock({ id: `r${++n}`, userId, taskId: null, ...data, updatedAt: new Date(clock()) });
      rows.push(row);
      return { ...row };
    },
    async update(_u: string, id: string, data: UpdateScheduledBlockInput) {
      const row = rows.find((r) => r.id === id);
      if (!row) throw Object.assign(new Error(`ScheduledBlock ${id} not found`), { name: 'NotFoundError' });
      if ('engineKey' in data) keyFree(data.engineKey, id);
      Object.assign(row, data, { updatedAt: new Date(clock()) });
      return { ...row };
    },
    async delete(_u: string, id: string) { rows = rows.filter((r) => r.id !== id); },
    async clearGoogleIdsForCalendar(): Promise<number> { throw new Error('unused: the calendar is never lost here'); },
  };
}

function world(opts: { requireStartToTrack: boolean; tasks: Task[]; events?: CalendarEvent[]; taskBufferMs?: number; notHere?: NotHereSlot[] }) {
  const client = new CalendarClient();
  const store = blockStore(() => client.clock);
  const settings: Settings = makeSettings({
    requireStartToTrack: opts.requireStartToTrack, horizonDays: 7, taskBufferMs: opts.taskBufferMs ?? 0,
    workingHours: [1, 2, 3, 4, 5].map((weekday) => ({ weekday, startMinute: 540, endMinute: 1020 })) as never,
  });
  const schedulingRepos: SchedulingRepositories = {
    settings: { getByUserId: async () => ({ ...settings }) }, // a copy per read, like a row off the wire
    calendarEvents: { listByUserInRange: async () => opts.events ?? [] },
    tasks: { listByUser: async () => opts.tasks },
    habits: { listByUser: async () => [] },
    scheduledBlocks: { listByUserInRange: (u, s, e) => store.listByUserInRange(u, s, e) },
    categories: { listByUser: async () => [] },
    ...(opts.notHere ? { notHere: { listLive: async () => opts.notHere! } } : {}),
  };
  const deps = {
    client, tokens: fakeTokenProvider(), scheduledBlocks: store, schedulingRepos,
    users: fakeUserRepo([makeUser({ id: 'u1', autoScheduledCalendarId: 'cal-auto' })]),
  };
  const poll = async (now: number) => {
    client.clock = now;
    const res = await reconcile(deps, 'u1', now);
    expect(res).not.toHaveProperty('createFailed');
    expect(res).not.toHaveProperty('updateFailed');
    expect(res).not.toHaveProperty('deleteFailed');
    return res;
  };
  const writes = () => ({ insert: client.insertedEvents.length, update: client.updatedEvents.length, delete: client.deletedEvents.length });
  const spentH = (now: number) => computeSpentMs('t1', store.rows(), settings.requireStartToTrack, now) / H;
  const rowTimes = () => store.rows().map((r) => span(r.startsAt.toISOString(), r.endsAt.toISOString())).sort();
  return { client, store, poll, writes, spentH, rowTimes, settings };
}

const task = (hours: number, id = 't1', priority = 1) => makeTask({
  id, title: id, priority, durationMs: hours * H, minChunkMs: 30 * M, maxChunkMs: 60 * M, dueBy: new Date('2026-01-09T17:00:00.000Z'),
});

async function pollDay(w: ReturnType<typeof world>) {
  await w.poll(at('08:00'));
  const first = w.writes();
  let pinnedByDrift = 0;
  for (let t = at('08:00') + 137_000; t <= at('17:30'); t += 5 * M) pinnedByDrift += (await w.poll(t)).pinned;
  const end = w.writes();
  return {
    spentH: w.spentH(at('17:30')),
    writes: { insert: end.insert - first.insert, update: end.update - first.update, delete: end.delete - first.delete },
    pinnedByDrift,
  };
}

describe('reconcile, polled every 5 minutes for a day (Google + drift)', () => {
  // Before the freeze, automatic tracking did exactly what manual tracking does: 0 h recorded,
  // 159 event updates, both pieces pushed to Tuesday.
  it('automatic tracking: the 2 h task is recorded where it ran, and the calendar keeps showing it there', async () => {
    const w = world({ requireStartToTrack: false, tasks: [task(2)] });
    const r = await pollDay(w);
    expect(r.spentH).toBe(2);
    expect(r.pinnedByDrift).toBe(0); // drift never mistook a frozen piece for a Google-side edit
    expect(w.rowTimes()).toEqual(['09:00–10:00', '10:00–11:00']);
    expect(w.client.times()).toEqual(['09:00–10:00', '10:00–11:00']);
    expect(r.writes).toEqual({ insert: 0, update: 0, delete: 0 }); // without stable keys: 1 insert + 1 delete
  });

  it('automatic tracking with a 10-minute task buffer: back-to-back pieces keep their gaps (no creep after a piece ends)', async () => {
    const w = world({ requireStartToTrack: false, tasks: [task(3), task(2, 't2', 2)], taskBufferMs: 10 * M });
    await w.poll(at('08:00'));
    const planned = w.rowTimes();
    expect(planned).toEqual(['09:00–10:00', '10:10–11:10', '11:20–12:20', '12:30–13:30', '13:40–14:40']);
    const r = await pollDay(w);
    // Before: a poll inside a finished piece's trailing buffer re-planned the next piece from now,
    // so each gap shrank to 5 minutes (09:00, 10:05, 11:10 | 12:15, 13:20) with 10 event updates.
    expect(w.rowTimes()).toEqual(planned);
    expect(w.client.times()).toEqual(planned);
    expect(r.writes).toEqual({ insert: 0, update: 0, delete: 0 });
  });

  it('manual tracking (never pressing Start): unchanged, the pieces chase the clock', async () => {
    const w = world({ requireStartToTrack: true, tasks: [task(2)] });
    const r = await pollDay(w);
    expect(r.spentH).toBe(0);
    expect(r.writes).toEqual({ insert: 0, update: 159, delete: 0 });
    expect(w.rowTimes()).toEqual(['01-06 09:00–10:00', '01-06 10:00–11:00']);
  });

  it('a running piece with a Google event gets no update on a poll', async () => {
    const w = world({ requireStartToTrack: false, tasks: [task(1)] });
    await w.poll(at('08:00'));
    const before = w.writes();
    await w.poll(at('09:05'));
    expect(w.writes()).toEqual(before);
    expect(w.client.times()).toEqual(['09:00–10:00']);
  });
});

describe('Stop on a frozen running piece reaches Google (automatic tracking)', () => {
  /** POST /schedule/:id/stop's write, at `now`: end = stopBlockEndMs, pinned. */
  async function stop(w: ReturnType<typeof world>, now: number) {
    w.client.clock = now;
    const row = w.store.rows().find((r) => r.startsAt.getTime() <= now && r.endsAt.getTime() > now)!;
    await w.store.update('u1', row.id, { endsAt: new Date(stopBlockEndMs(row.startsAt.getTime(), row.endsAt.getTime(), now)), pinned: true });
  }

  it.each([
    ['09:37', 'rounds DOWN to 09:30, so the row has already ended', '09:00–09:30', 0.5],
    ['09:38', 'rounds UP to 09:45', '09:00–09:45', 0.75],
  ])('stopped at %s (%s): the event is shortened on the next poll, once, and the time counts', async (when, _why, shortened, spentH) => {
    const w = world({ requireStartToTrack: false, tasks: [task(1)] });
    await w.poll(at('08:00'));
    await w.poll(at('09:05'));
    await stop(w, at(when));
    const before = w.writes();
    await w.poll(at('09:40'));
    expect(w.writes().update - before.update).toBe(1);
    expect(w.client.times()).toContain(shortened);
    expect(w.client.times()).not.toContain('09:00–10:00');
    const after = w.writes();
    await w.poll(at('09:50'));
    await w.poll(at('10:30'));
    expect(w.writes().update).toBe(after.update); // pushed once
    expect(w.spentH(at('09:50'))).toBe(spentH); // the stopped piece; the re-planned rest is running
    expect(w.spentH(at('10:30'))).toBe(1); // and once the rest has run too, the full hour
    expect(w.rowTimes()).toContain(shortened); // drift never pulled the old end back
  });
});

describe('reconcile reads the tracking mode once, inside the section', () => {
  it.each([
    [true, 'switched to automatic while drift ran: the running piece stays whole, nothing is created over it', 0],
    [false, 'switched to manual while drift ran: plain manual behaviour (the un-started piece slides), no echo copy', 2],
  ] as const)('%s → %s', async (from, _label, moved) => {
    const w = world({ requireStartToTrack: from, tasks: [task(2)] });
    await w.poll(at('08:00'));
    const settings = w.settings;
    // The PUT /settings lands after the pre-lock settings read (drift's horizon) and before the section.
    const listEvents = w.client.listEvents.bind(w.client);
    w.client.listEvents = async (args) => { settings.requireStartToTrack = !from; return listEvents(args); };
    const before = w.writes();
    const res = await w.poll(at('09:30'));
    expect(res).toMatchObject({ created: 0, deleted: 0, updated: moved });
    expect(w.writes().insert).toBe(before.insert);
    expect(w.store.rows().map((r) => r.engineKey).sort()).toEqual(['task:t1:0', 'task:t1:1']);
    expect(w.rowTimes()).toEqual(from ? ['09:00–10:00', '10:00–11:00'] : ['09:30–10:30', '10:30–11:30']);
  });
});

describe('Start on the next piece while one runs reaches Google (automatic tracking)', () => {
  it('the running piece is shortened and the started one moved, on the next poll, once', async () => {
    const w = world({ requireStartToTrack: false, tasks: [task(2)] });
    await w.poll(at('08:00'));
    // POST /schedule/<next>/start at 09:30: the running piece gets Stop's write, the next one Start's.
    const now = at('09:30');
    w.client.clock = now;
    const [p0, p1] = [...w.store.rows()].sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
    await w.store.update('u1', p0!.id, { endsAt: new Date(stopBlockEndMs(p0!.startsAt.getTime(), p0!.endsAt.getTime(), now)), pinned: true });
    await w.store.update('u1', p1!.id, startBlockPatch(p1!.startsAt.getTime(), p1!.endsAt.getTime(), now));
    const before = w.writes();
    await w.poll(at('09:35'));
    expect(w.writes().update - before.update).toBe(2);
    expect(w.client.times()).toEqual(['09:00–09:30', '09:30–10:30']);
    await w.poll(at('10:40'));
    expect(w.writes().update - before.update).toBe(2);
    expect(w.spentH(at('10:40'))).toBe(1.5);
  });

  it('"Start next" on a STARTED running piece: its shortened end reaches Google once, the next one moves', async () => {
    // Two one-hour tasks, so the next piece is t2's.
    const w = world({ requireStartToTrack: false, tasks: [task(1), task(1, 't2', 2)] });
    await w.poll(at('08:00'));
    const [p0, p1] = [...w.store.rows()].sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
    expect([p0!.taskId, p1!.taskId]).toEqual(['t1', 't2']);
    // POST /schedule/<p0>/start at 09:00, then polls while it runs.
    w.client.clock = at('09:00');
    await w.store.update('u1', p0!.id, startBlockPatch(p0!.startsAt.getTime(), p0!.endsAt.getTime(), at('09:00')));
    await w.poll(at('09:05'));
    // POST /schedule/<p1>/start at 09:30: the Started p0 ends at p1's new start (keeping startedAt), p1 gets Start's write.
    const now = at('09:30');
    w.client.clock = now;
    const patch = startBlockPatch(p1!.startsAt.getTime(), p1!.endsAt.getTime(), now);
    await w.store.update('u1', p0!.id, { endsAt: patch.startsAt!, pinned: true });
    await w.store.update('u1', p1!.id, patch);
    const before = w.writes();
    await w.poll(at('09:35'));
    expect(w.writes().update - before.update).toBe(2);
    // t1's Started piece is over, so its other 30 minutes are planned again, after t2's: inserted once.
    expect(w.writes().insert - before.insert).toBe(1);
    expect(w.client.times()).toEqual(['09:00–09:30', '09:30–10:30', '10:30–11:00']);
    await w.poll(at('10:40'));
    expect(w.writes().update - before.update).toBe(2); // pushed once
    expect(w.writes().insert - before.insert).toBe(1);
    expect(w.store.rows().find((r) => r.id === p0!.id)).toMatchObject({ startedAt: new Date(at('09:00')), endsAt: new Date(at('09:30')) });
    expect(w.spentH(at('10:40'))).toBe(0.5); // t1: 09:00–09:30
    expect(computeSpentMs('t2', w.store.rows(), false, at('10:40')) / H).toBe(1); // t2: 09:30–10:30
  });

  it('Start at the exact minute: the cut hand-placed block and the off-grid Started one reach Google, once', async () => {
    const w = world({ requireStartToTrack: false, tasks: [task(1)] });
    // A hand-placed block for another task, 09:15–10:15; the first poll mirrors it and plans t1 around it.
    await w.store.create('u1', { taskId: 'tH', title: 'tH', startsAt: new Date(at('09:15')), endsAt: new Date(at('10:15')), pinned: true });
    await w.poll(at('08:00'));
    const handPlaced = w.store.rows().find((r) => r.taskId === 'tH')!;
    const next = w.store.rows().find((r) => r.taskId === 't1')!;
    expect(handPlaced.googleEventId).not.toBeNull();
    // POST /schedule/<t1>/start at 09:17: H ends at the exact minute, the Started block begins there.
    const now = at('09:17');
    w.client.clock = now;
    const from = exactStartMs(now, [handPlaced.startsAt.getTime()])!;
    await w.store.update('u1', handPlaced.id, { endsAt: new Date(from), pinned: true });
    await w.store.update('u1', next.id, startBlockPatch(next.startsAt.getTime(), next.endsAt.getTime(), now, [], from));
    const before = w.writes();
    await w.poll(at('09:20'));
    expect(w.writes().update - before.update).toBe(2);
    expect(w.client.times()).toEqual(['09:15–09:17', '09:17–10:17']);
    await w.poll(at('10:40'));
    expect(w.writes().update - before.update).toBe(2); // pushed once
    expect(w.rowTimes()).toEqual(['09:15–09:17', '09:17–10:17']); // drift never pulled the old times back
  });

  it('pressed within the second the hand-placed block began (09:15:00.400): no cut, no milliseconds, no zero-length event', async () => {
    const w = world({ requireStartToTrack: false, tasks: [task(1)] });
    await w.store.create('u1', { taskId: 'tH', title: 'tH', startsAt: new Date(at('09:15')), endsAt: new Date(at('10:15')), pinned: true });
    await w.poll(at('08:00'));
    const handPlaced = w.store.rows().find((r) => r.taskId === 'tH')!;
    const next = w.store.rows().find((r) => r.taskId === 't1')!;
    // The route's writes at 09:15:00.400: the hand-placed block is cut only when exactStartMs gives a start.
    const now = at('09:15') + 400;
    w.client.clock = now;
    const from = exactStartMs(now, [handPlaced.startsAt.getTime()]);
    if (from != null) await w.store.update('u1', handPlaced.id, { endsAt: new Date(from), pinned: true });
    await w.store.update('u1', next.id, startBlockPatch(next.startsAt.getTime(), next.endsAt.getTime(), now, [], from ?? undefined));
    for (const t of [at('09:20'), at('09:25')]) {
      await w.poll(t);
      for (const e of w.client.events.values()) expect(e.start!.dateTime, e.id).not.toBe(e.end!.dateTime);
      for (const r of w.store.rows()) expect([r.startsAt.getTime() % 1000, r.endsAt.getTime() % 1000], r.id).toEqual([0, 0]);
    }
    expect(w.rowTimes()).toEqual(['09:15–10:15', '09:15–10:15']); // H whole beside the Started block (the same-second residual)
    expect(w.store.rows().find((r) => r.id === next.id)!.engineKey).toBe(next.engineKey); // drift never rewrote it
  });
});

describe('switching manual tracking on keeps the automatically tracked history (through reconcile)', () => {
  it('kept rows and their events are never written by manual polls, do not count, and count again once switched back', async () => {
    const w = world({ requireStartToTrack: false, tasks: [task(2)] });
    await w.poll(at('08:00'));
    for (let t = at('08:02'); t <= at('10:27'); t += 5 * M) await w.poll(t);
    const kept = w.store.rows().find((r) => r.startsAt.getTime() === at('09:00'))!;
    const keptRow = { ...kept };
    const keptEvent = { ...w.client.events.get(kept.googleEventId!)! };
    // PUT /settings at 10:30 (09:00–10:00 has ended; 10:00–11:00 is running, so it is not kept).
    Object.assign(w.settings, { requireStartToTrack: true, requireStartSince: new Date(at('10:30')) });
    const touched = (id: string) => [...w.client.updatedEvents, ...w.client.deletedEvents].some((e) => e.googleEventId === id);
    for (let t = at('10:32'); t <= at('17:30'); t += 5 * M) await w.poll(t);
    expect(w.store.rows().find((r) => r.id === kept.id)).toMatchObject({
      startsAt: keptRow.startsAt, endsAt: keptRow.endsAt, googleEventId: keptRow.googleEventId, pinned: false,
    });
    expect(touched(kept.googleEventId!)).toBe(false);
    expect(w.client.events.get(kept.googleEventId!)).toEqual(keptEvent);
    expect(w.spentH(at('17:30'))).toBe(0); // manual: only Started blocks count
    Object.assign(w.settings, { requireStartToTrack: false, requireStartSince: null });
    expect(w.spentH(at('17:30'))).toBeGreaterThanOrEqual(1);
    expect(computeSpentMs('t1', [w.store.rows().find((r) => r.id === kept.id)!], false, at('17:30'))).toBe(H);
  });
});

describe('a Started task through Google: nothing changes at the press, the rest returns once the block is over', () => {
  it('late Start on a 2-part task: no Google write while it runs; the rest is written once after it ends; tracked == wall time', async () => {
    const w = world({ requireStartToTrack: false, tasks: [task(2)], taskBufferMs: 10 * M });
    await w.poll(at('08:00'));
    expect(w.client.times()).toEqual(['09:00–10:00', '10:10–11:10']);
    // POST /schedule/<p0>/start at 09:20: the block becomes 09:15–10:00 (pinned, Started).
    const p0 = [...w.store.rows()].sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime())[0]!;
    w.client.clock = at('09:20');
    await w.store.update('u1', p0.id, startBlockPatch(p0.startsAt.getTime(), p0.endsAt.getTime(), at('09:20')));
    const before = w.writes();
    await w.poll(at('09:20')); // the Start's own replan: pushes the Started block's new start, nothing else
    await w.poll(at('09:45'));
    expect(w.writes()).toEqual({ ...before, update: before.update + 1 });
    expect(w.client.times()).toEqual(['09:15–10:00', '10:10–11:10']); // the 10:10 part was never deleted
    await w.poll(at('10:00')); // the block is over: 75 minutes left, in two parts
    await w.poll(at('10:05'));
    const after = w.writes();
    expect(after.insert - before.insert).toBe(1);
    expect(after.delete - before.delete).toBe(0);
    expect(w.spentH(at('10:00'))).toBe(0.75);
    expect(w.store.rows().reduce((sum, r) => sum + r.endsAt.getTime() - r.startsAt.getTime(), 0)).toBe(2 * H);
  });

  it('Stop on a Started block: the rest of the task is inserted on Google once', async () => {
    const w = world({ requireStartToTrack: false, tasks: [task(1)] });
    await w.poll(at('08:00'));
    const p0 = w.store.rows()[0]!;
    w.client.clock = at('09:00');
    await w.store.update('u1', p0.id, startBlockPatch(p0.startsAt.getTime(), p0.endsAt.getTime(), at('09:00')));
    await w.poll(at('09:00'));
    w.client.clock = at('09:15');
    await w.store.update('u1', p0.id, { endsAt: new Date(stopBlockEndMs(p0.startsAt.getTime(), p0.endsAt.getTime(), at('09:15'))), pinned: true });
    const before = w.writes();
    await w.poll(at('09:15'));
    await w.poll(at('09:20'));
    expect(w.writes().insert - before.insert).toBe(1);
    expect(w.client.times()).toEqual(['09:00–09:15', '09:15–10:00']);
    expect(w.spentH(at('10:00'))).toBe(1);
  });
});

describe('pause after Stop through Google (2026-12-05)', () => {
  it.each([false, true])('Stop at 09:15: the rest is inserted once at 09:45, and polls across the pause end write nothing more (manual tracking: %s)', async (manual) => {
    const t = task(1);
    const w = world({ requireStartToTrack: manual, tasks: [t] });
    await w.poll(at('08:00'));
    const p0 = w.store.rows()[0]!;
    w.client.clock = at('09:00');
    await w.store.update('u1', p0.id, startBlockPatch(p0.startsAt.getTime(), p0.endsAt.getTime(), at('09:00')));
    await w.poll(at('09:00'));
    w.client.clock = at('09:15');
    const end = stopBlockEndMs(p0.startsAt.getTime(), p0.endsAt.getTime(), at('09:15'));
    await w.store.update('u1', p0.id, { endsAt: new Date(end), pinned: true });
    t.pausedUntil = new Date(stopPauseUntilMs(at('09:15'), end)); // the Stop route's task write
    const before = w.writes();
    await w.poll(at('09:15'));
    expect(w.writes().insert - before.insert).toBe(1);
    expect(w.writes().delete - before.delete).toBe(0);
    expect(w.client.times()).toEqual(['09:00–09:15', '09:45–10:30']);
    const settled = w.writes();
    // During the pause, at its end, and (automatic: the piece is then frozen) after it.
    for (const tick of manual ? ['09:20', '09:40', '09:45'] : ['09:20', '09:40', '09:45', '09:50', '10:30', '10:35']) await w.poll(at(tick));
    expect(w.writes()).toEqual(settled);
    expect(w.client.times()).toEqual(['09:00–09:15', '09:45–10:30']);
    if (!manual) expect(w.spentH(at('10:35'))).toBe(1);
  });
});

describe('an UN-pinned Started block through Google (left by the old Unpin button; decision 2026-11-30)', () => {
  it.each([false, true])('is kept where it is and costs no Google write, poll after poll (manual tracking: %s)', async (manual) => {
    const w = world({ requireStartToTrack: manual, tasks: [task(2)] });
    await w.poll(at('08:00'));
    const p0 = [...w.store.rows()].sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime())[0]!;
    w.client.clock = at('09:00');
    await w.store.update('u1', p0.id, startBlockPatch(p0.startsAt.getTime(), p0.endsAt.getTime(), at('09:00')));
    await w.poll(at('09:00'));
    await w.store.update('u1', p0.id, { pinned: false }); // the old Unpin
    const before = w.writes();
    await w.poll(at('09:05'));
    await w.poll(at('09:10'));
    await w.poll(at('09:55'));
    expect(w.writes()).toEqual(before);
    expect(w.store.rows().find((r) => r.id === p0.id)).toMatchObject({ startsAt: new Date(at('09:00')), endsAt: new Date(at('10:00')) });
    expect(w.client.times()).toEqual(['09:00–10:00', '10:00–11:00']);
    await w.poll(at('10:05'));
    expect(w.spentH(at('10:05'))).toBe(1);
  });
});

describe('"not here" through Google (2026-12-01)', () => {
  it('the task is planned around the remembered range, and an idle poll after it writes nothing', async () => {
    const marker: NotHereSlot = {
      id: 'm1', userId: 'u1', taskId: 't1', habitId: null, engineKey: null,
      startsAt: new Date(at('09:00')), endsAt: new Date(at('10:00')), createdAt: new Date(at('08:00')),
    };
    const w = world({ requireStartToTrack: false, tasks: [task(1)], notHere: [marker] });
    await w.poll(at('08:00'));
    expect(w.client.times()).toEqual(['10:00–11:00']);
    const before = w.writes();
    await w.poll(at('08:05'));
    await w.poll(at('08:10'));
    expect(w.writes()).toEqual(before);
  });
});

describe('"not here" on a HELD task through Google (review 2026-11-30)', () => {
  it('× on the 2nd of 3 pieces while the 1st (Started) runs: one insert for its hour elsewhere, no write to the untouched 3rd', async () => {
    const markers: NotHereSlot[] = [];
    const w = world({ requireStartToTrack: false, tasks: [task(3)], notHere: markers });
    await w.poll(at('08:00'));
    const [p0, p1, p2] = [...w.store.rows()].sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
    w.client.clock = at('09:00');
    await w.store.update('u1', p0!.id, startBlockPatch(p0!.startsAt.getTime(), p0!.endsAt.getTime(), at('09:00')));
    await w.poll(at('09:00'));
    // DELETE /schedule/<p1> at 09:05: row and event removed, marker recorded under the block's id.
    w.client.clock = at('09:05');
    await w.client.deleteEvent('access', 'cal-auto', p1!.googleEventId!);
    await w.store.delete('u1', p1!.id);
    markers.push({ id: p1!.id, userId: 'u1', taskId: 't1', habitId: null, engineKey: p1!.engineKey, startsAt: p1!.startsAt, endsAt: p1!.endsAt, createdAt: new Date(at('09:05')) });
    const before = w.writes();
    const third = { ...w.store.rows().find((r) => r.id === p2!.id)! };
    await w.poll(at('09:05'));
    await w.poll(at('09:10'));
    expect(w.writes()).toEqual({ ...before, insert: before.insert + 1 });
    expect(w.store.rows().find((r) => r.id === p2!.id)).toMatchObject({ engineKey: third.engineKey, startsAt: third.startsAt, googleEventId: third.googleEventId });
    expect(w.client.times()).toEqual(['09:00–10:00', '11:00–12:00', '12:00–13:00']);
  });
});

// A row saved before horizonDays was capped keeps its value; the Google path plans as the cap.
describe('a stored horizonDays above the cap (saved before it)', () => {
  it('drift lists the calendar, and planning places, only up to now + 90 days', async () => {
    const w = world({ requireStartToTrack: false, tasks: [task(2)] });
    // Just past the cap: a regressed clamp then fails the timeMax check instead of planning
    // millions of days synchronously (a hang vitest's timeout cannot interrupt).
    w.settings.horizonDays = MAX_HORIZON_DAYS + 1;
    const now = at('08:00');
    await w.poll(now);
    const timeMaxes = w.client.listCalls.map((c) => Date.parse(c.timeMax!));
    expect(timeMaxes.length).toBeGreaterThan(0);
    expect(timeMaxes.every((t) => t === now + MAX_HORIZON_DAYS * MS_PER_DAY)).toBe(true);
    expect(w.rowTimes()).toEqual(['09:00–10:00', '10:00–11:00']);
  });
});

// Google keeps whole seconds. Pieces cut to the millisecond (100 minutes in 7: 14:17.143) never matched
// their own events, so the next poll took every one for a user's edit in Google: it pinned them all
// and planned the few seconds lost by it as one more tile.
describe('whole seconds: a planned block and its Google event are the same time', () => {
  const uneven = () => makeTask({
    id: 't1', title: 't1', durationMs: 100 * M, minChunkMs: 10 * M, maxChunkMs: 15 * M, dueBy: new Date('2026-01-09T17:00:00.000Z'),
  });
  const fractions = (w: ReturnType<typeof world>) => w.store.rows().filter((r) => r.startsAt.getTime() % 1000 !== 0 || r.endsAt.getTime() % 1000 !== 0);
  const sorted = (w: ReturnType<typeof world>) => [...w.store.rows()].sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
  /** The plan as it was stored before: the same seven pieces, cut to the millisecond, their events in whole seconds. */
  async function legacyWorld(requireStartToTrack: boolean) {
    const w = world({ requireStartToTrack, tasks: [uneven()] });
    await w.poll(at('08:00'));
    for (const [i, r] of sorted(w).entries()) {
      r.endsAt = new Date(r.startsAt.getTime() + 857_142 + (i < 6 ? 1 : 0));
      await w.store.update('u1', r.id, { endsAt: r.endsAt });
      w.client.events.get(r.googleEventId!)!.end = { dateTime: toWholeSecond(r.endsAt.toISOString()) };
    }
    expect(fractions(w)).toHaveLength(7);
    return w;
  }

  it.each([['automatic', false], ['manual', true]])('%s: a task split unevenly is planned once; idle polls pin nothing, add nothing and write nothing', async (_label, manual) => {
    const w = world({ requireStartToTrack: manual, tasks: [uneven()] });
    await w.poll(at('08:00'));
    expect(fractions(w)).toEqual([]);
    const before = w.writes();
    for (const t of ['08:05', '08:10', '08:15']) expect(await w.poll(at(t))).toMatchObject({ pinned: 0, created: 0, updated: 0, deleted: 0 });
    expect(w.writes()).toEqual(before);
    expect(w.store.rows()).toHaveLength(7);
    expect(w.store.rows().some((r) => r.pinned)).toBe(false);
  });

  it('automatic, polled every 5 minutes for a day: tracked in full, no write', async () => {
    const w = world({ requireStartToTrack: false, tasks: [uneven()] });
    const r = await pollDay(w);
    expect(r).toEqual({ spentH: 100 / 60, writes: { insert: 0, update: 0, delete: 0 }, pinnedByDrift: 0 });
  });

  it.each([['automatic', false], ['manual', true]])('%s: a plan stored with fractions moves to whole seconds once, by under a second, and stays unpinned', async (_label, manual) => {
    const w = await legacyWorld(manual);
    const old = sorted(w).map((r) => ({ ...r }));
    const before = w.writes();
    expect(await w.poll(at('08:05'))).toMatchObject({ pinned: 0, created: 0, updated: 7, deleted: 0 });
    expect(fractions(w)).toEqual([]);
    for (const [i, r] of sorted(w).entries()) {
      expect(r).toMatchObject({ id: old[i]!.id, engineKey: old[i]!.engineKey, googleEventId: old[i]!.googleEventId, startsAt: old[i]!.startsAt, pinned: false });
      expect(Math.abs(r.endsAt.getTime() - old[i]!.endsAt.getTime())).toBeLessThan(1000);
    }
    const after = w.writes();
    expect(after).toEqual({ ...before, update: before.update + 7 });
    await w.poll(at('08:10'));
    await w.poll(at('08:15'));
    expect(w.writes()).toEqual(after);
  });

  it('automatic: first polled while a piece with a fraction runs: it stays as it is, the rest settles, then nothing more is written', async () => {
    const w = await legacyWorld(false);
    const first = { ...sorted(w)[0]! };
    expect(await w.poll(at('09:05'))).toMatchObject({ pinned: 0, created: 0, deleted: 0 });
    expect(sorted(w)[0]).toMatchObject({ startsAt: first.startsAt, endsAt: first.endsAt, pinned: false });
    expect(fractions(w)).toHaveLength(1);
    const after = w.writes();
    for (let t = at('09:10'); t <= at('11:00'); t += 5 * M) await w.poll(t);
    expect(w.writes()).toEqual(after);
    expect(w.store.rows()).toHaveLength(7); // no eighth tile for the fraction
  });

  it('Start right after such a piece ends inherits its fraction (recentEnds) and still settles: at most the one push of the Start', async () => {
    const w = await legacyWorld(false);
    await w.poll(at('09:05'));
    const [ended, , , , , , last] = sorted(w);
    const now = at('09:14') + 40_000; // the first piece ended at 09:14:17.143
    w.client.clock = now;
    await w.store.update('u1', last!.id, startBlockPatch(last!.startsAt.getTime(), last!.endsAt.getTime(), now, [ended!.endsAt.getTime()], at('09:14')));
    expect(w.store.rows().find((r) => r.id === last!.id)!.startsAt.getTime()).toBe(ended!.endsAt.getTime());
    await w.poll(at('09:15'));
    const after = w.writes();
    for (const t of ['09:16', '09:20', '09:25', '09:35']) await w.poll(at(t));
    expect(w.writes()).toEqual(after);
  });

  it('a pinned row with a fraction is neither pulled back nor pushed again, even when Google does not stamp the push', async () => {
    const w = world({ requireStartToTrack: false, tasks: [] });
    w.client.clock = at('08:00');
    const row = await w.store.create('u1', {
      taskId: 't1', title: 't1', startsAt: new Date(at('10:00') + 143), endsAt: new Date(at('11:00') + 143), pinned: true, engineKey: null,
    } as CreateScheduledBlockInput);
    await w.poll(at('08:00'));
    for (const updated of [undefined, new Date(at('07:00')).toISOString(), new Date(at('09:00')).toISOString()]) {
      w.client.events.get(w.store.rows()[0]!.googleEventId!)!.updated = updated;
      const before = w.writes();
      expect(await w.poll(at('08:05'))).toMatchObject({ pinned: 0, pinnedSynced: 0 });
      expect(w.writes()).toEqual(before);
    }
    expect(w.store.rows()[0]).toMatchObject({ id: row.id, startsAt: new Date(at('10:00') + 143) });
  });

  it('a real edit in Google of a row with a fraction is still pulled in', async () => {
    const w = await legacyWorld(false);
    const r = sorted(w)[0]!;
    w.client.events.get(r.googleEventId!)!.end = { dateTime: new Date(at('09:20')).toISOString() };
    expect(await w.poll(at('08:05'))).toMatchObject({ pinned: 1 });
    expect(w.store.rows().find((x) => x.id === r.id)).toMatchObject({ pinned: true, startsAt: new Date(at('09:00')), endsAt: new Date(at('09:20')) });
  });
});
