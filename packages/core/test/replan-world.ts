/**
 * A replan harness shared by the churn tests: planLocally's compute + apply through a counting
 * mirror (a stand-in for Google), over a block store that enforces the real unique
 * (userId, engineKey) key — loudly, so a collision fails the test instead of being isolated as a
 * row failure. Same shape as the harness in replan-after-started.test.ts.
 */
import { expect } from 'vitest';
import type {
  ScheduledBlock as DbScheduledBlock, CreateScheduledBlockInput, UpdateScheduledBlockInput, Settings, Task, CalendarEvent, Habit,
} from '@notreclaim/db';
import { computeDesiredSchedule } from '../src/compute.js';
import { applyDesiredSchedule, type ApplyCounts, type ScheduleMirror } from '../src/apply.js';
import { horizonEndMs } from '../src/time-windows.js';
import { computeSpentMs } from '../src/spent.js';
import { startBlockPatch } from '../src/block-timer.js';
import { fakeRepos, makeSettings, makeBlock } from './fakes.js';

export const MON = '2026-01-05';
export const TUE = '2026-01-06';
/** Monday 5 Jan 2026 (or `day`), UTC. */
export const at = (hhmm: string, day = MON) => Date.parse(`${day}T${hhmm}:00.000Z`);
export const M = 60_000;

/** Mon–Fri 09:00–17:00, a 7-day horizon. */
export function weekdaySettings(over: Partial<Settings> = {}): Settings {
  return makeSettings({
    workingHours: [1, 2, 3, 4, 5].map((weekday) => ({ weekday, startMinute: 540, endMinute: 1020 })) as never,
    horizonDays: 7,
    ...over,
  });
}

export function blockStore() {
  let rows: DbScheduledBlock[] = [];
  let n = 0;
  const assertKeyFree = (key: string | null | undefined, selfId: string | null) => {
    if (key != null && rows.some((r) => r.engineKey === key && r.id !== selfId)) {
      throw new Error(`unique (userId, engineKey) violated: ${key}`);
    }
  };
  return {
    rows: () => rows,
    listByUserInRange: async (_u: string, s: Date, e: Date) => rows.filter((b) => b.startsAt < e && b.endsAt > s),
    create: async (userId: string, data: CreateScheduledBlockInput) => {
      assertKeyFree(data.engineKey, null);
      const row = makeBlock({ id: `r${++n}`, userId, taskId: null, ...data });
      rows.push(row);
      return row;
    },
    update: async (_u: string, id: string, data: UpdateScheduledBlockInput) => {
      const row = rows.find((r) => r.id === id);
      if (!row) throw Object.assign(new Error(`ScheduledBlock ${id} not found`), { name: 'NotFoundError' });
      if ('engineKey' in data) assertKeyFree(data.engineKey, id);
      Object.assign(row, data);
      return row;
    },
    delete: async (_u: string, id: string) => { rows = rows.filter((r) => r.id !== id); },
  };
}

/** Counts writes; every created block gets an event id. `ofTask` tells task rows from habit rows. */
export function countingMirror() {
  const calls = { create: 0, update: 0, delete: 0 };
  const taskCalls = { create: 0, update: 0, delete: 0 };
  let n = 0;
  const isTask = (b: { taskId?: string | null }) => b?.taskId != null;
  const mirror: ScheduleMirror = {
    create: async (...args: unknown[]) => {
      calls.create++; if (args.some((a) => isTask(a as never))) taskCalls.create++;
      return { googleEventId: `g${++n}`, googleCalendarId: 'auto' };
    },
    update: async (...args: unknown[]) => { calls.update++; if (args.some((a) => isTask(a as never))) taskCalls.update++; return undefined; },
    delete: async (...args: unknown[]) => { calls.delete++; if (args.some((a) => isTask(a as never))) taskCalls.delete++; },
  };
  return { calls, taskCalls, mirror };
}

export type Writes = { create: number; update: number; delete: number };
export type Replanned = ApplyCounts & { google: Writes };

export function world(tasks: Task[], over: Partial<Settings> = {}, events: CalendarEvent[] = [], habits: Habit[] = []) {
  const settings = weekdaySettings(over);
  const store = blockStore();
  const google = countingMirror();
  const repos = () => ({
    ...fakeRepos({ settings, tasks, events, habits }),
    scheduledBlocks: { listByUserInRange: store.listByUserInRange },
  });
  const replan = async (now: number): Promise<Replanned> => {
    const before = { ...google.calls };
    const desired = await computeDesiredSchedule(repos(), 'u1', now);
    const counts = await applyDesiredSchedule(store, 'u1', desired, {
      now, horizonEnd: horizonEndMs(now, settings.horizonDays), mirror: google.mirror,
      requireStartToTrack: settings.requireStartToTrack, requireStartSince: settings.requireStartSince,
    });
    expect(counts).not.toHaveProperty('createFailed');
    expect(counts).not.toHaveProperty('updateFailed');
    expect(counts).not.toHaveProperty('deleteFailed');
    return {
      ...counts,
      google: { create: google.calls.create - before.create, update: google.calls.update - before.update, delete: google.calls.delete - before.delete },
    };
  };
  const preview = (now: number) => computeDesiredSchedule(repos(), 'u1', now);
  const rowsOf = (taskId?: string) => store.rows()
    .filter((r) => r.taskId != null && (taskId == null || r.taskId === taskId))
    .sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
  /** "HH:MM–HH:MM" per task row ("Tue " etc. off Monday, * for a Started one), sorted by start. */
  const times = (taskId?: string) => rowsOf(taskId).map((r) => {
    const hm = (d: Date) => d.toISOString().slice(11, 16) + (d.getTime() % M ? '½' : '');
    const day = r.startsAt.toISOString().slice(0, 10) === MON ? '' : `${['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'][r.startsAt.getUTCDay()]} `;
    return `${day}${hm(r.startsAt)}–${hm(r.endsAt)}${r.startedAt ? '*' : ''}`;
  });
  const spentMin = (taskId: string, now: number) => computeSpentMs(taskId, store.rows(), settings.requireStartToTrack, now) / M;
  /** POST /schedule/:id/start's own write on that row. */
  const start = (r: DbScheduledBlock, now: number) => Object.assign(r, startBlockPatch(r.startsAt.getTime(), r.endsAt.getTime(), now));
  const snapshot = () => store.rows().map((r) => `${r.id}:${r.startsAt.getTime()}-${r.endsAt.getTime()}:${r.engineKey}`).sort();
  return { settings, store, google, replan, preview, rowsOf, times, spentMin, start, snapshot };
}

export const noWrites = { created: 0, updated: 0, deleted: 0, google: { create: 0, update: 0, delete: 0 } };

/** A fixed LCG: deterministic, no clock. */
export function rng(seed: number) {
  let s = seed;
  const next = () => (s = (s * 1103515245 + 12345) % 2 ** 31) / 2 ** 31;
  const pick = <T,>(a: readonly T[]): T => a[Math.floor(next() * a.length)]!;
  return { next, pick };
}
