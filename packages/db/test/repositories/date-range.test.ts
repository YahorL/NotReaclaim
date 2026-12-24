/**
 * The DateTime range a repository call can carry. Postgres' timestamptz holds 4713 BC..294276 AD,
 * but Prisma's query engine converts every DateTime argument first and refuses any year outside
 * 0000..9999 ("Could not convert argument value … to ArgumentValue") before Postgres sees it; an
 * Invalid Date is refused by the client's validation. So a caller that reads "everything" must use
 * an end no later than 9999-12-31T23:59:59.999Z (the END_OF_TIME constants in core and server), never
 * `new Date(8.64e15)` (year +275760: POST /schedule/:id/stop answered 500 on every call with it).
 *
 * The bounds pinned here are the ones the server suite's fake repositories enforce
 * (packages/server/test/fakes.ts, assertStorableDate): if a Prisma upgrade moves them, this file
 * fails and the fakes must follow.
 */
import { describe, it, expect } from 'vitest';
import { prisma } from '../../src/client.js';
import { createUserRepository } from '../../src/repositories/user-repository.js';
import { createTaskRepository } from '../../src/repositories/task-repository.js';
import { createScheduledBlockRepository } from '../../src/repositories/scheduled-block-repository.js';
import { createCalendarEventRepository } from '../../src/repositories/calendar-event-repository.js';

const MIN = new Date('0000-01-01T00:00:00.000Z');
const MAX = new Date('9999-12-31T23:59:59.999Z');
const below = new Date(MIN.getTime() - 1);
const above = new Date(MAX.getTime() + 1);
const JS_MAX = new Date(8.64e15); // the largest Date JS can hold: year +275760

const users = createUserRepository(prisma);
const tasks = createTaskRepository(prisma);
const blocks = createScheduledBlockRepository(prisma);
const events = createCalendarEventRepository(prisma);

let userId: string;
let taskId: string;

// Called from each test, not a beforeEach: vitest runs beforeEach hooks in parallel, so one here
// would race setup-each.ts's TRUNCATE.
async function seed(): Promise<void> {
  userId = (await users.create({ email: 'range@example.com' })).id;
  taskId = (await tasks.create(userId, {
    title: 'T', priority: 1, durationMs: 3_600_000, dueBy: null, minChunkMs: 900_000, maxChunkMs: 1_800_000,
  })).id;
  await blocks.create(userId, {
    taskId, habitId: null, title: 'B', startsAt: new Date('2026-01-01T10:00:00.000Z'), endsAt: new Date('2026-01-01T11:00:00.000Z'),
  });
  await events.create(userId, {
    title: 'E', startsAt: new Date('2026-01-01T12:00:00.000Z'), endsAt: new Date('2026-01-01T13:00:00.000Z'),
  });
}

const ranges = [
  ['ScheduledBlockRepository', (s: Date, e: Date) => blocks.listByUserInRange(userId, s, e)],
  ['CalendarEventRepository', (s: Date, e: Date) => events.listByUserInRange(userId, s, e)],
] as const;

describe.each(ranges)('%s.listByUserInRange: the DateTime range Prisma accepts', (_name, list) => {
  it('reads every row from new Date(0) to 9999-12-31T23:59:59.999Z (END_OF_TIME)', async () => {
    await seed();
    expect(await list(new Date(0), MAX)).toHaveLength(1);
  });

  it('takes 0000-01-01T00:00:00.000Z as a bound', async () => {
    await seed();
    expect(await list(MIN, MAX)).toHaveLength(1);
  });

  it('refuses one millisecond past 9999-12-31T23:59:59.999Z, and new Date(8.64e15)', async () => {
    await seed();
    await expect(list(new Date(0), above)).rejects.toThrow(/Could not convert argument value/);
    await expect(list(new Date(0), JS_MAX)).rejects.toThrow(/\+275760-09-13T00:00:00\.000Z/);
  });

  it('refuses one millisecond before 0000-01-01', async () => {
    await seed();
    await expect(list(below, MAX)).rejects.toThrow(/Could not convert argument value/);
  });

  it('is half-open: a row that only touches the range, ending at its start or starting at its end, is left out', async () => {
    await seed();
    const [row] = await list(new Date(0), MAX);
    const start = row!.startsAt.getTime();
    const end = row!.endsAt.getTime();
    expect(await list(new Date(0), new Date(start))).toEqual([]);
    expect(await list(new Date(0), new Date(start + 1))).toHaveLength(1);
    expect(await list(new Date(end), MAX)).toEqual([]);
    expect(await list(new Date(end - 1), MAX)).toHaveLength(1);
  });

  it('refuses an Invalid Date', async () => {
    await seed();
    await expect(list(new Date(0), new Date(Number.NaN))).rejects.toThrow(/Provided Date object is invalid/);
  });
});

describe('writes: the same range', () => {
  it('stores 9999-12-31T23:59:59.999Z and refuses a millisecond later (task notBefore)', async () => {
    await seed();
    const stored = await tasks.update(userId, taskId, { notBefore: MAX });
    expect(stored.notBefore).toEqual(MAX);
    await expect(tasks.update(userId, taskId, { notBefore: above })).rejects.toThrow(/Could not convert argument value/);
  });
});
