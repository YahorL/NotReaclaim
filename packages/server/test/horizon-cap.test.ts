import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import * as core from '@notreclaim/core';
import { MAX_HORIZON_DAYS, MS_PER_DAY, planLocally } from '@notreclaim/core';
import type { CalendarEvent, ScheduledBlock, Settings, Task } from '@notreclaim/db';
import { makeReplan } from '../src/replan-router.js';
import { buildTestApp, tokenFor } from './fakes.js';

// FIXED_NOW in fakes.ts: the app's clock in these tests.
const NOW = Date.parse('2026-01-05T00:00:00.000Z');
const at = (days: number) => new Date(NOW + days * MS_PER_DAY);

const body = {
  timezone: 'UTC',
  workingHours: [{ weekday: 1, startMinute: 540, endMinute: 1020 }],
  defaultMinChunkMs: 1800000, defaultMaxChunkMs: 1800000,
};

const stored = (horizonDays: number): Settings => ({
  id: 's1', userId: 'u1', timezone: 'UTC',
  workingHours: [{ weekday: 1, startMinute: 540, endMinute: 1020 }] as unknown as Settings['workingHours'],
  horizonDays, defaultMinChunkMs: 1800000, defaultMaxChunkMs: 1800000,
  meetingBufferMs: 0, taskBufferMs: 0, requireStartToTrack: false, requireStartSince: null, dayStartMinute: 0, fillShortGaps: false,
  createdAt: new Date(0), updatedAt: new Date(0),
});

const block = (id: string, day: number): ScheduledBlock => ({
  id, userId: 'u1', taskId: 't1', habitId: null, engineKey: null, pinned: true, startedAt: null,
  startsAt: at(day), endsAt: new Date(at(day).getTime() + 1800000),
  googleEventId: null, googleCalendarId: null, createdAt: new Date(0), updatedAt: new Date(0),
} as ScheduledBlock);

const event = (id: string, day: number): CalendarEvent => ({
  id, userId: 'u1', googleCalendarId: null, googleEventId: null, title: id, source: 'app', kind: 'event',
  startsAt: at(day), endsAt: new Date(at(day).getTime() + 1800000), createdAt: new Date(0), updatedAt: new Date(0),
} as CalendarEvent);

const task: Task = {
  id: 't1', userId: 'u1', title: 'T', priority: 1, durationMs: 3600000, dueBy: null,
  minChunkMs: 1800000, maxChunkMs: 1800000, sortOrder: 0, notBefore: null, categoryId: null,
  status: 'pending', completedAt: null, createdAt: new Date(0), updatedAt: new Date(0),
} as Task;

// Only placeable past day 90: Monday 13 Apr 2026 (day 98) is a working day inside a 120-day horizon.
const lateTask: Task = { ...task, id: 't2', title: 'Late', notBefore: at(98) } as Task;

describe(`horizonDays is capped at ${MAX_HORIZON_DAYS} days`, () => {
  it('is 90 in core', () => {
    expect(MAX_HORIZON_DAYS).toBe(90);
  });

  // The web cannot import core, so it keeps its own copy: this keeps the two from drifting apart.
  it("the web Settings form's MAX_HORIZON_DAYS equals core's", () => {
    const webForm = readFileSync(new URL('../../web/src/app/settings/settingsForm.ts', import.meta.url), 'utf8');
    expect(webForm).toContain(`export const MAX_HORIZON_DAYS = ${MAX_HORIZON_DAYS};`);
  });

  it('PUT /settings accepts 1 and 90; refuses 91 with a plain message; refuses 0 and negatives as before', async () => {
    const { app } = buildTestApp();
    const auth = { authorization: `Bearer ${await tokenFor(app)}` };
    for (const horizonDays of [1, 90]) {
      const res = await app.inject({ method: 'PUT', url: '/settings', headers: auth, payload: { ...body, horizonDays } });
      expect(res.statusCode, String(horizonDays)).toBe(200);
      expect(res.json().horizonDays).toBe(horizonDays);
    }
    for (const horizonDays of [91, 3_000_000]) {
      const res = await app.inject({ method: 'PUT', url: '/settings', headers: auth, payload: { ...body, horizonDays } });
      expect(res.statusCode, String(horizonDays)).toBe(400);
      expect(res.json()).toEqual({ code: 'validation_error', message: 'horizonDays: must be at most 90 days' });
    }
    for (const horizonDays of [0, -1, 1.5]) {
      const res = await app.inject({ method: 'PUT', url: '/settings', headers: auth, payload: { ...body, horizonDays } });
      expect(res.statusCode, String(horizonDays)).toBe(400);
      expect(res.json().code).toBe('validation_error');
    }
    expect((await app.inject({ method: 'GET', url: '/settings', headers: auth })).json().horizonDays).toBe(90);
  });

  it('PATCH /settings accepts 90; refuses 91 with the same message and changes nothing; refuses 0 and negatives', async () => {
    const { app, reconcileCalls } = buildTestApp({ settings: stored(14) });
    const auth = { authorization: `Bearer ${await tokenFor(app)}` };
    for (const horizonDays of [91, 0, -1]) {
      const res = await app.inject({ method: 'PATCH', url: '/settings', headers: auth, payload: { horizonDays } });
      expect(res.statusCode, String(horizonDays)).toBe(400);
      if (horizonDays === 91) expect(res.json().message).toBe('horizonDays: must be at most 90 days');
    }
    expect(reconcileCalls).toEqual([]);
    expect((await app.inject({ method: 'GET', url: '/settings', headers: auth })).json().horizonDays).toBe(14);
    const ok = await app.inject({ method: 'PATCH', url: '/settings', headers: auth, payload: { horizonDays: 90 } });
    expect(ok.statusCode).toBe(200);
    expect(ok.json().horizonDays).toBe(90);
  });
});

// A row saved before the cap is not rewritten: GET /settings shows it, planning and every
// horizon-bound read use the cap. LEGACY only where nothing plans: the fake repositories refuse
// dates past year 9999 like the real database, so without the clamp those reads were 500s.
// Planning tests use OVER (just past the day-98 fixture): planning millions of days is
// synchronous, so a regressed clamp would hang them instead of failing an assertion.
describe('a stored horizonDays above the cap (saved before it)', () => {
  const LEGACY = 3_000_000;
  const OVER = 120;

  it('GET /settings shows the stored value, unchanged', async () => {
    const { app } = buildTestApp({ settings: stored(LEGACY) });
    const auth = { authorization: `Bearer ${await tokenFor(app)}` };
    const res = await app.inject({ method: 'GET', url: '/settings', headers: auth });
    expect(res.statusCode).toBe(200);
    expect(res.json().horizonDays).toBe(LEGACY);
  });

  it('GET /schedule lists up to now + 90 days, not further', async () => {
    const { app } = buildTestApp({ settings: stored(LEGACY), blocks: [block('in', 89), block('out', 91)] });
    const auth = { authorization: `Bearer ${await tokenFor(app)}` };
    const res = await app.inject({ method: 'GET', url: '/schedule', headers: auth });
    expect(res.statusCode).toBe(200);
    expect((res.json() as ScheduledBlock[]).map((b) => b.id)).toEqual(['in']);
  });

  it('GET /calendar/events lists up to now + 90 days, not further', async () => {
    const { app } = buildTestApp({ settings: stored(LEGACY), calendarEvents: [event('in', 89), event('out', 91)] });
    const auth = { authorization: `Bearer ${await tokenFor(app)}` };
    const res = await app.inject({ method: 'GET', url: '/calendar/events', headers: auth });
    expect(res.statusCode).toBe(200);
    expect((res.json() as CalendarEvent[]).map((e) => e.id)).toEqual(['in']);
  });

  it('GET /schedule/preview plans exactly as a stored 90 does (nothing past day 90)', async () => {
    const preview = async (horizonDays: number) => {
      const { app } = buildTestApp({ settings: stored(horizonDays), tasks: [task, lateTask] });
      const auth = { authorization: `Bearer ${await tokenFor(app)}` };
      return app.inject({ method: 'GET', url: '/schedule/preview', headers: auth });
    };
    const over = await preview(OVER);
    expect(over.statusCode).toBe(200);
    expect(over.json()).toEqual((await preview(90)).json());
    const blocks = over.json().blocks as Array<{ sourceId: string }>;
    expect(blocks.length).toBeGreaterThan(0);
    expect(blocks.some((b) => b.sourceId === 't2')).toBe(false);
  });

  it('POST /schedule/replan (a real local replan) answers 200 and places nothing past day 90', async () => {
    let ctx!: ReturnType<typeof buildTestApp>;
    const replan = makeReplan({
      reconcile: async () => { throw new Error('not connected'); },
      planLocally: (userId, now) => planLocally({
        settings: ctx.settings, calendarEvents: ctx.calendarEvents, tasks: { listByUser: async () => [task, lateTask] },
        habits: { listByUser: async () => [] }, scheduledBlocks: ctx.scheduledBlocks, categories: { listByUser: async () => [] },
      }, ctx.scheduledBlocks, userId, now),
      isConnected: async () => false,
    });
    ctx = buildTestApp({ settings: stored(OVER), replan });
    const auth = { authorization: `Bearer ${await tokenFor(ctx.app)}` };
    const res = await ctx.app.inject({ method: 'POST', url: '/schedule/replan', headers: auth });
    expect(res.statusCode).toBe(200);
    const rows = await ctx.scheduledBlocks.listByUserInRange('u1', new Date(0), at(1000));
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.filter((r) => r.startsAt.getTime() >= at(MAX_HORIZON_DAYS).getTime())).toEqual([]);
    expect((await ctx.app.inject({ method: 'GET', url: '/settings', headers: auth })).json().horizonDays).toBe(OVER);
  });

  it('saving another field with PATCH works, and the stored horizon is kept', async () => {
    const { app } = buildTestApp({ settings: stored(LEGACY) });
    const auth = { authorization: `Bearer ${await tokenFor(app)}` };
    const res = await app.inject({ method: 'PATCH', url: '/settings', headers: auth, payload: { timezone: 'Europe/Berlin', taskBufferMs: 600000 } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ timezone: 'Europe/Berlin', taskBufferMs: 600000, horizonDays: LEGACY });
  });
});

// The web cannot import core: packages/web/src/app/lib/limits.ts keeps literal copies of the input
// limits its forms have a control for. This keeps every copy equal to core's (a new mirror goes here).
describe('web mirrors of core limits (drift guard)', () => {
  const webLimits = readFileSync(new URL('../../web/src/app/lib/limits.ts', import.meta.url), 'utf8');
  const mirrored = [
    'MAX_TITLE_LENGTH', 'MAX_CATEGORY_NAME_LENGTH', 'MAX_TASK_DURATION_MS', 'MAX_CHUNK_MS', 'MAX_TASK_PIECES',
    'MIN_DEFAULT_CHUNK_MS', 'MAX_HABIT_PER_PERIOD', 'MIN_HABIT_CHUNK_MS', 'MAX_HABIT_CHUNK_MS', 'MIN_PRIORITY', 'MAX_PRIORITY',
  ] as const;

  it.each(mirrored)('%s equals core', (name) => {
    const value = core[name];
    expect(typeof value).toBe('number');
    expect(webLimits).toContain(`export const ${name} = ${value};`);
  });

  // Every constant in the file is a plain integer literal on one line, and is one of the list: a
  // mirror written as 1e9, 604_800_000, 7 * DAY, a negative or a typed declaration would slip past
  // the string match above, so this refuses any such declaration outright. (String messages are fine.)
  it('declares its numeric constants only as plain integer literals, all of them checked above', () => {
    const declared = [...webLimits.matchAll(/^export const ([A-Za-z_$][\w$]*)\s*(?::[^=]*)?=\s*(.+?);?$/gm)]
      .map((m) => ({ name: m[1]!, value: m[2]!.trim() }))
      .filter((d) => !/^[`'"]/.test(d.value));
    for (const d of declared) expect(d.value, d.name).toMatch(/^\d+;?$/);
    expect(declared.map((d) => d.name).sort()).toEqual([...mirrored].sort());
  });
});
