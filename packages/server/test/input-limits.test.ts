import { describe, it, expect } from 'vitest';
import type { CalendarEvent, Category, Habit, Settings, Subtask, Task } from '@notreclaim/db';
import { buildTestApp, tokenFor } from './fakes.js';

// Owner-approved input limits (core limits.ts). Each: the boundary is accepted, one past it is a
// 400 validation_error with a plain message (never a 500 from the 32-bit Int column), and a row
// stored past it before the limit stays editable in every other field. Nothing here plans
// (the default fake replan only records), so huge values are safe.

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY; // 604,800,000
const INT32_OVER = 2 ** 31;
const chars = (n: number) => 'x'.repeat(n);

const taskRow = (over: Partial<Task> = {}): Task => ({
  id: 't1', userId: 'u1', title: 'T', priority: 4, sortOrder: 0, durationMs: HOUR,
  dueBy: null, notBefore: null, minChunkMs: 30 * MIN, maxChunkMs: HOUR, categoryId: null, pausedUntil: null,
  status: 'pending', completedAt: null, createdAt: new Date(0), updatedAt: new Date(0), ...over,
}) as Task;
const habitRow = (over: Partial<Habit> = {}): Habit => ({
  id: 'h1', userId: 'u1', title: 'Gym', priority: 2, chunkMs: 30 * MIN, perPeriod: 3, eligibleDays: [1, 3, 5],
  periodType: 'week', preferredStartMinute: null, preferredEndMinute: null, status: 'active',
  createdAt: new Date(0), updatedAt: new Date(0), ...over,
}) as unknown as Habit;
const categoryRow = (over: Partial<Category> = {}): Category => ({
  id: 'c1', userId: 'u1', name: 'Personal', color: null, windows: null, isDefault: false,
  createdAt: new Date(0), updatedAt: new Date(0), ...over,
}) as Category;
const subtaskRow = (over: Partial<Subtask> = {}): Subtask => ({
  id: 's1', taskId: 't1', title: 'Step', done: false, sortOrder: 0, createdAt: new Date(0), updatedAt: new Date(0), ...over,
});
const eventRow = (over: Partial<CalendarEvent> = {}): CalendarEvent => ({
  id: 'e1', userId: 'u1', googleCalendarId: null, googleEventId: null, title: 'Standup', source: 'app', kind: 'event',
  startsAt: new Date('2026-01-06T10:00:00.000Z'), endsAt: new Date('2026-01-06T10:30:00.000Z'),
  createdAt: new Date(0), updatedAt: new Date(0), ...over,
});
const settingsRow = (over: Partial<Settings> = {}): Settings => ({
  id: 'st1', userId: 'u1', timezone: 'UTC',
  workingHours: [{ weekday: 1, startMinute: 540, endMinute: 1020 }] as unknown as Settings['workingHours'],
  horizonDays: 14, defaultMinChunkMs: 30 * MIN, defaultMaxChunkMs: 2 * HOUR,
  meetingBufferMs: 0, taskBufferMs: 0, requireStartToTrack: false, requireStartSince: null, dayStartMinute: 0, fillShortGaps: false,
  createdAt: new Date(0), updatedAt: new Date(0), ...over,
});

async function setup(opts: Parameters<typeof buildTestApp>[0] = {}) {
  const built = buildTestApp({
    settings: settingsRow(), tasks: [taskRow()], habits: [habitRow()], categories: [categoryRow()],
    subtasks: [subtaskRow()], calendarEvents: [eventRow()], ...opts,
  });
  const headers = { authorization: `Bearer ${await tokenFor(built.app)}` };
  const send = (method: 'POST' | 'PATCH' | 'PUT', url: string, payload: object) => built.app.inject({ method, url, headers, payload });
  return { ...built, send, headers };
}

const taskBody = { title: 'T', priority: 4, durationMs: HOUR, minChunkMs: 30 * MIN, maxChunkMs: HOUR };
const habitBody = { title: 'Gym', priority: 2, chunkMs: 30 * MIN, perPeriod: 3, eligibleDays: [1, 3, 5] };
const settingsBody = {
  timezone: 'UTC', workingHours: [{ weekday: 1, startMinute: 540, endMinute: 1020 }], defaultMinChunkMs: 30 * MIN, defaultMaxChunkMs: 2 * HOUR,
};
const hours = (n: number) => Array.from({ length: n }, (_, i) => ({ weekday: i % 7, startMinute: Math.floor(i / 7) * 60, endMinute: Math.floor(i / 7) * 60 + 30 }));

interface Case {
  name: string;
  method: 'POST' | 'PATCH' | 'PUT';
  url: string;
  ok: object[];
  bad: Array<[object, string]>;
}

const cases: Case[] = [
  // ── tasks ──
  {
    name: 'task title ≤ 500 characters', method: 'POST', url: '/tasks',
    ok: [{ ...taskBody, title: chars(500) }],
    bad: [[{ ...taskBody, title: chars(501) }, 'title: must be at most 500 characters']],
  },
  {
    name: 'task durationMs ≤ 7 days', method: 'POST', url: '/tasks',
    ok: [{ ...taskBody, durationMs: WEEK, minChunkMs: WEEK, maxChunkMs: WEEK }],
    bad: [
      [{ ...taskBody, durationMs: WEEK + 1, minChunkMs: WEEK, maxChunkMs: WEEK }, 'durationMs: must be at most 7 days'],
      [{ ...taskBody, durationMs: INT32_OVER, minChunkMs: WEEK, maxChunkMs: WEEK }, 'durationMs: must be at most 7 days'],
    ],
  },
  {
    name: 'task minChunkMs ≤ 7 days', method: 'POST', url: '/tasks',
    ok: [{ ...taskBody, durationMs: WEEK, minChunkMs: WEEK, maxChunkMs: WEEK }],
    bad: [
      // The create schema's chunk-order refine also reports (zod runs it on the dirty object).
      [{ ...taskBody, durationMs: WEEK, minChunkMs: WEEK + 1, maxChunkMs: WEEK }, 'minChunkMs: must be at most 7 days; minChunkMs: must not exceed maxChunkMs'],
      [{ ...taskBody, minChunkMs: INT32_OVER, maxChunkMs: WEEK }, 'minChunkMs: must be at most 7 days; minChunkMs: must not exceed maxChunkMs'],
    ],
  },
  {
    name: 'task maxChunkMs ≤ 7 days', method: 'POST', url: '/tasks',
    ok: [{ ...taskBody, maxChunkMs: WEEK }],
    bad: [
      [{ ...taskBody, maxChunkMs: WEEK + 1 }, 'maxChunkMs: must be at most 7 days'],
      [{ ...taskBody, maxChunkMs: INT32_OVER }, 'maxChunkMs: must be at most 7 days'],
    ],
  },
  {
    name: 'task priority 1..4', method: 'POST', url: '/tasks',
    ok: [{ ...taskBody, priority: 1 }, { ...taskBody, priority: 4 }],
    bad: [
      [{ ...taskBody, priority: 0 }, 'priority: must be between 1 and 4'],
      [{ ...taskBody, priority: 5 }, 'priority: must be between 1 and 4'],
      [{ ...taskBody, priority: -5 }, 'priority: must be between 1 and 4'],
      [{ ...taskBody, priority: INT32_OVER }, 'priority: must be between 1 and 4'],
    ],
  },
  {
    // No magnitude bound (owner 2026-12-19): any finite number, as before.
    name: 'task sortOrder: any finite number', method: 'POST', url: '/tasks',
    ok: [{ ...taskBody, sortOrder: 1e9 }, { ...taskBody, sortOrder: 1e12 }, { ...taskBody, sortOrder: -1e12 }],
    bad: [],
  },
  {
    name: 'task pieces: ceil(durationMs / minChunkMs) ≤ 200', method: 'POST', url: '/tasks',
    ok: [{ ...taskBody, durationMs: 200 * 15 * MIN, minChunkMs: 15 * MIN, maxChunkMs: 2 * HOUR }],
    bad: [[
      { ...taskBody, durationMs: 200 * 15 * MIN + 1, minChunkMs: 15 * MIN, maxChunkMs: 2 * HOUR },
      'minChunkMs: must be at least durationMs / 200 (a task is cut into at most 200 pieces)',
    ]],
  },
  {
    name: 'PATCH task fields', method: 'PATCH', url: '/tasks/t1',
    ok: [{ title: chars(500) }, { durationMs: 200 * 30 * MIN }, { maxChunkMs: WEEK }, { sortOrder: -1e12 }, { priority: 1 }],
    bad: [
      [{ title: chars(501) }, 'title: must be at most 500 characters'],
      [{ durationMs: INT32_OVER }, 'durationMs: must be at most 7 days'],
      [{ maxChunkMs: WEEK + 1 }, 'maxChunkMs: must be at most 7 days'],
      [{ minChunkMs: INT32_OVER }, 'minChunkMs: must be at most 7 days'],
      [{ priority: 5 }, 'priority: must be between 1 and 4'],
      [{ priority: INT32_OVER }, 'priority: must be between 1 and 4'],
    ],
  },
  // ── habits ──
  {
    name: 'habit perPeriod 1..7', method: 'POST', url: '/habits',
    ok: [{ ...habitBody, perPeriod: 1 }, { ...habitBody, perPeriod: 7 }],
    bad: [
      [{ ...habitBody, perPeriod: 8 }, 'perPeriod: must be at most 7 times per week'],
      [{ ...habitBody, perPeriod: INT32_OVER }, 'perPeriod: must be at most 7 times per week'],
    ],
  },
  {
    name: 'habit chunkMs 5 min..24 h', method: 'POST', url: '/habits',
    ok: [{ ...habitBody, chunkMs: 5 * MIN }, { ...habitBody, chunkMs: DAY }],
    bad: [
      [{ ...habitBody, chunkMs: 5 * MIN - 1 }, 'chunkMs: must be at least 5 minutes'],
      [{ ...habitBody, chunkMs: DAY + 1 }, 'chunkMs: must be at most 24 hours'],
      [{ ...habitBody, chunkMs: INT32_OVER }, 'chunkMs: must be at most 24 hours'],
    ],
  },
  {
    name: 'habit priority 1..4', method: 'POST', url: '/habits',
    ok: [{ ...habitBody, priority: 1 }, { ...habitBody, priority: 4 }],
    bad: [
      [{ ...habitBody, priority: 0 }, 'priority: must be between 1 and 4'],
      [{ ...habitBody, priority: 5 }, 'priority: must be between 1 and 4'],
      [{ ...habitBody, priority: INT32_OVER }, 'priority: must be between 1 and 4'],
    ],
  },
  {
    name: 'habit eligibleDays ≤ 7, unique', method: 'POST', url: '/habits',
    ok: [{ ...habitBody, eligibleDays: [0, 1, 2, 3, 4, 5, 6] }],
    bad: [
      [{ ...habitBody, eligibleDays: [1, 1] }, 'eligibleDays: must not repeat a day'],
      [{ ...habitBody, eligibleDays: [0, 1, 2, 3, 4, 5, 6, 0] }, 'eligibleDays: must be at most 7 days'],
    ],
  },
  {
    name: 'habit title ≤ 500 characters', method: 'POST', url: '/habits',
    ok: [{ ...habitBody, title: chars(500) }],
    bad: [[{ ...habitBody, title: chars(501) }, 'title: must be at most 500 characters']],
  },
  {
    name: 'PATCH habit fields', method: 'PATCH', url: '/habits/h1',
    ok: [{ perPeriod: 7 }, { chunkMs: DAY }, { priority: 1 }, { eligibleDays: [6, 0] }, { title: chars(500) }],
    bad: [
      [{ perPeriod: 8 }, 'perPeriod: must be at most 7 times per week'],
      [{ chunkMs: DAY + 1 }, 'chunkMs: must be at most 24 hours'],
      [{ priority: 5 }, 'priority: must be between 1 and 4'],
      [{ eligibleDays: [2, 2] }, 'eligibleDays: must not repeat a day'],
      [{ title: chars(501) }, 'title: must be at most 500 characters'],
    ],
  },
  // ── settings ──
  {
    name: 'settings workingHours ≤ 28 and default chunks (PUT)', method: 'PUT', url: '/settings',
    ok: [
      { ...settingsBody, workingHours: hours(28) },
      { ...settingsBody, defaultMinChunkMs: 5 * MIN, defaultMaxChunkMs: WEEK },
    ],
    bad: [
      [{ ...settingsBody, workingHours: hours(29) }, 'workingHours: must be at most 28 windows'],
      [{ ...settingsBody, defaultMinChunkMs: 5 * MIN - 1 }, 'defaultMinChunkMs: must be at least 5 minutes'],
      [{ ...settingsBody, defaultMaxChunkMs: WEEK + 1 }, 'defaultMaxChunkMs: must be at most 7 days'],
      [{ ...settingsBody, defaultMaxChunkMs: INT32_OVER }, 'defaultMaxChunkMs: must be at most 7 days'],
      [{ ...settingsBody, defaultMinChunkMs: INT32_OVER, defaultMaxChunkMs: WEEK }, 'defaultMinChunkMs: must be at most 7 days; defaultMinChunkMs: must not exceed defaultMaxChunkMs'],
    ],
  },
  {
    name: 'settings PATCH', method: 'PATCH', url: '/settings',
    ok: [{ workingHours: hours(28) }, { defaultMinChunkMs: 5 * MIN }, { defaultMaxChunkMs: WEEK }],
    bad: [
      [{ workingHours: hours(29) }, 'workingHours: must be at most 28 windows'],
      [{ defaultMinChunkMs: 5 * MIN - 1 }, 'defaultMinChunkMs: must be at least 5 minutes'],
      [{ defaultMaxChunkMs: WEEK + 1 }, 'defaultMaxChunkMs: must be at most 7 days'],
    ],
  },
  // ── categories ──
  {
    name: 'category name ≤ 100, windows ≤ 28', method: 'POST', url: '/categories',
    ok: [{ name: chars(100), windows: hours(28) }],
    bad: [
      [{ name: chars(101), windows: hours(1) }, 'name: must be at most 100 characters'],
      [{ name: 'C', windows: hours(29) }, 'windows: must be at most 28 windows'],
    ],
  },
  {
    name: 'PATCH category', method: 'PATCH', url: '/categories/c1',
    ok: [{ name: chars(100) }, { windows: hours(28) }],
    bad: [
      [{ name: chars(101) }, 'name: must be at most 100 characters'],
      [{ windows: hours(29) }, 'windows: must be at most 28 windows'],
    ],
  },
  // ── subtasks ──
  {
    name: 'subtask title ≤ 500', method: 'POST', url: '/subtasks',
    ok: [{ taskId: 't1', title: chars(500) }],
    bad: [[{ taskId: 't1', title: chars(501) }, 'title: must be at most 500 characters']],
  },
  {
    name: 'PATCH subtask title and sortOrder', method: 'PATCH', url: '/subtasks/s1',
    ok: [{ title: chars(500) }, { sortOrder: 1e12 }],
    bad: [
      [{ title: chars(501) }, 'title: must be at most 500 characters'],
    ],
  },
  // ── calendar events (and blocked time) ──
  {
    name: 'calendar event title ≤ 500', method: 'POST', url: '/calendar/events',
    ok: [
      { title: chars(500), startsAt: '2026-01-06T12:00:00Z', endsAt: '2026-01-06T13:00:00Z' },
      { title: chars(500), startsAt: '2026-01-06T14:00:00Z', endsAt: '2026-01-06T15:00:00Z', kind: 'blocked' },
    ],
    bad: [[{ title: chars(501), startsAt: '2026-01-06T12:00:00Z', endsAt: '2026-01-06T13:00:00Z' }, 'title: must be at most 500 characters']],
  },
  {
    name: 'PATCH calendar event title', method: 'PATCH', url: '/calendar/events/e1',
    ok: [{ title: chars(500) }],
    bad: [[{ title: chars(501) }, 'title: must be at most 500 characters']],
  },
];

describe('input limits: boundary accepted, one past refused with a plain message', () => {
  for (const c of cases) {
    it(`${c.method} ${c.url}: ${c.name}`, async () => {
      const { send } = await setup();
      for (const body of c.bad) {
        const res = await send(c.method, c.url, body[0]);
        expect(res.statusCode, JSON.stringify(body[0]).slice(0, 120)).toBe(400);
        expect(res.json()).toEqual({ code: 'validation_error', message: body[1] });
      }
      for (const body of c.ok) {
        const res = await send(c.method, c.url, body);
        expect(res.statusCode, `${JSON.stringify(body).slice(0, 120)} → ${res.body.slice(0, 200)}`).toBeLessThan(300);
      }
    });
  }
});

describe('the task piece limit on PATCH (merged with the stored row)', () => {
  const TOO_MANY = { code: 'validation_error', message: 'minChunkMs: must be at least durationMs / 200 (a task is cut into at most 200 pieces)' };

  it('refuses a duration or min chunk that makes more than 200 pieces with the stored other one; changes nothing', async () => {
    const { send, deps } = await setup(); // stored: 1 h at 30 min
    expect((await send('PATCH', '/tasks/t1', { durationMs: 200 * 30 * MIN + 1 })).json()).toEqual(TOO_MANY);
    expect((await send('PATCH', '/tasks/t1', { minChunkMs: Math.floor(HOUR / 201) })).json()).toEqual(TOO_MANY);
    expect(await deps.repos.tasks.findById('u1', 't1')).toMatchObject({ durationMs: HOUR, minChunkMs: 30 * MIN });
    expect((await send('PATCH', '/tasks/t1', { durationMs: 200 * 30 * MIN })).statusCode).toBe(200);
    expect((await send('PATCH', '/tasks/t1', { durationMs: HOUR, minChunkMs: Math.ceil(HOUR / 200) })).statusCode).toBe(200);
  });

  it('a row stored past every task limit stays editable in every other field (title-only, status, due, max chunk)', async () => {
    const legacy = taskRow({
      title: chars(600), durationMs: 10_000 * MIN, minChunkMs: MIN, maxChunkMs: 8 * DAY, priority: 9, sortOrder: 5e9,
    });
    const { send, deps } = await setup({ tasks: [legacy] });
    for (const patch of [
      { title: 'Renamed' }, { dueBy: '2026-02-01T17:00:00Z' }, { status: 'backlog' }, { categoryId: 'c1' }, { maxChunkMs: 2 * HOUR },
    ]) {
      const res = await send('PATCH', '/tasks/t1', patch);
      expect(res.statusCode, JSON.stringify(patch)).toBe(200);
    }
    // Absent fields are unchanged: nothing was rewritten to fit a limit.
    expect(await deps.repos.tasks.findById('u1', 't1')).toMatchObject({
      title: 'Renamed', durationMs: 10_000 * MIN, minChunkMs: MIN, maxChunkMs: 2 * HOUR, priority: 9, sortOrder: 5e9,
    });
    // Touching the duration or min chunk holds the row to the rule.
    expect((await send('PATCH', '/tasks/t1', { durationMs: 9_000 * MIN })).json()).toEqual(TOO_MANY);
    expect((await send('PATCH', '/tasks/t1', { minChunkMs: 2 * MIN })).json()).toEqual(TOO_MANY);
    expect((await send('PATCH', '/tasks/t1', { minChunkMs: 50 * MIN })).statusCode).toBe(200);
  });
});

describe('rows stored past a limit before it existed stay editable', () => {
  it('a habit past every habit limit: other fields save, the stored values are kept', async () => {
    const legacy = habitRow({ title: chars(600), perPeriod: 1000, priority: 9, chunkMs: 2 * DAY, eligibleDays: [1, 1, 2] });
    const { send, deps, app, headers } = await setup({ habits: [legacy] });
    for (const patch of [{ status: 'paused' }, { preferredStartMinute: 480, preferredEndMinute: 600 }, { title: 'Run' }]) {
      const res = await send('PATCH', '/habits/h1', patch);
      expect(res.statusCode, JSON.stringify(patch)).toBe(200);
    }
    expect(await deps.repos.habits.findById('u1', 'h1')).toMatchObject({
      title: 'Run', perPeriod: 1000, priority: 9, chunkMs: 2 * DAY, eligibleDays: [1, 1, 2], status: 'paused',
    });
    // GET shows the stored values as they are.
    const listed = (await app.inject({ method: 'GET', url: '/habits', headers })).json() as Habit[];
    expect(listed[0]).toMatchObject({ perPeriod: 1000, priority: 9 });
  });

  it('settings past the chunk and hours limits: another field saves with PATCH', async () => {
    const { send } = await setup({
      settings: settingsRow({
        defaultMinChunkMs: MIN, defaultMaxChunkMs: 30 * DAY, workingHours: hours(40) as unknown as Settings['workingHours'],
      }),
    });
    const res = await send('PATCH', '/settings', { timezone: 'Europe/Berlin', taskBufferMs: 10 * MIN });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ timezone: 'Europe/Berlin', defaultMinChunkMs: MIN, defaultMaxChunkMs: 30 * DAY });
    expect(res.json().workingHours).toHaveLength(40);
  });

  it('a category past the name and windows limits: its colour still saves', async () => {
    const { send } = await setup({ categories: [categoryRow({ name: chars(150), windows: hours(40) as never })] });
    const res = await send('PATCH', '/categories/c1', { color: '#1a2b3c' });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ name: chars(150), color: '#1a2b3c' });
  });

  it('an app event and a subtask with long titles: times and done still save', async () => {
    const { send } = await setup({ calendarEvents: [eventRow({ title: chars(600) })], subtasks: [subtaskRow({ title: chars(600) })] });
    expect((await send('PATCH', '/calendar/events/e1', { startsAt: '2026-01-06T11:00:00Z', endsAt: '2026-01-06T11:30:00Z' })).statusCode).toBe(200);
    expect((await send('PATCH', '/subtasks/s1', { done: true })).statusCode).toBe(200);
  });
});

describe('sortOrder: a non-finite number is refused', () => {
  // JSON cannot spell Infinity, but 1e999 parses to it: z.number() refuses it (no other bound).
  it.each([['/tasks', 'POST', `{"title":"T","priority":4,"durationMs":3600000,"minChunkMs":1800000,"maxChunkMs":3600000,"sortOrder":1e999}`],
    ['/tasks/t1', 'PATCH', '{"sortOrder":1e999}'], ['/subtasks/s1', 'PATCH', '{"sortOrder":-1e999}']])('%s %s', async (url, method, payload) => {
    const { app, headers, deps } = await setup();
    const res = await app.inject({ method: method as 'POST' | 'PATCH', url, headers: { ...headers, 'content-type': 'application/json' }, payload });
    expect(res.statusCode).toBe(400);
    expect(res.json().code).toBe('validation_error');
    expect((await deps.repos.tasks.findById('u1', 't1'))!.sortOrder).toBe(0);
  });
});

describe('a task stored with a priority outside 1..4', () => {
  it('saves every other field (drawer save, column reorder) and keeps its priority; sending one holds it to 1..4', async () => {
    const { send, deps } = await setup({ tasks: [taskRow({ priority: 9 })] });
    for (const patch of [{ title: 'Renamed', durationMs: 2 * HOUR, minChunkMs: 30 * MIN, maxChunkMs: HOUR, dueBy: null, notBefore: null, categoryId: null }, { sortOrder: 12.5 }]) {
      expect((await send('PATCH', '/tasks/t1', patch)).statusCode, JSON.stringify(patch)).toBe(200);
    }
    expect(await deps.repos.tasks.findById('u1', 't1')).toMatchObject({ title: 'Renamed', priority: 9, sortOrder: 12.5 });
    expect((await send('PATCH', '/tasks/t1', { priority: 9 })).json()).toEqual({ code: 'validation_error', message: 'priority: must be between 1 and 4' });
    expect((await send('PATCH', '/tasks/t1', { priority: 2 })).statusCode).toBe(200);
  });
});
