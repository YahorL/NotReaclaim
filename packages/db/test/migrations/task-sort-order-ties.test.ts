import { readFileSync } from 'node:fs';
import { describe, it, expect } from 'vitest';
import type { Task } from '@prisma/client';
import { prisma } from '../../src/client.js';
import { createUserRepository } from '../../src/repositories/user-repository.js';
import { createTaskRepository } from '../../src/repositories/task-repository.js';

/**
 * The one-time backfill that breaks legacy `Task.sortOrder` ties (the column was added with
 * `DEFAULT 0` and no backfill, so older tasks share 0). global-setup already applied every
 * migration to the empty database, so each test seeds tied rows and runs the migration's SQL itself.
 */

const users = createUserRepository(prisma);
const repo = createTaskRepository(prisma);
const MIGRATION = readFileSync(
  new URL('../../prisma/migrations/20261217000000_task_sort_order_ties/migration.sql', import.meta.url),
  'utf8',
);
const runMigration = () => prisma.$executeRawUnsafe(MIGRATION);

const day = (d: number) => new Date(Date.UTC(2026, 0, d, 17));

type Seed = { title: string; priority: number; sortOrder: number; dueBy?: Date | null; status?: 'backlog' | 'completed' | 'archived' | 'scheduled' };

/** Legacy rows, written straight to the table: the repository no longer lets a column tie. */
async function seed(userId: string, rows: Seed[]): Promise<void> {
  for (const r of rows) {
    await prisma.task.create({
      data: {
        userId, title: r.title, priority: r.priority, sortOrder: r.sortOrder, dueBy: r.dueBy ?? null,
        durationMs: 3600000, minChunkMs: 900000, maxChunkMs: 1800000, ...(r.status ? { status: r.status } : {}),
      },
    });
  }
}

/**
 * The Priorities board's columns, as the web builds them (pages/Priorities.tsx + priorityBucket.ts,
 * mirrored by the MCP board.ts): active tasks by priority bucket and Backlog, each a STABLE sort by
 * sortOrder then due date (undated last) over the GET /tasks order (listByUser). Completed is
 * ordered by completedAt and archived is not shown, so neither depends on sortOrder.
 */
function boardColumns(tasks: Task[]): Record<string, string[]> {
  const bucket = (p: number) => (p <= 1 ? 'critical' : p === 2 ? 'high' : p === 3 ? 'medium' : 'low');
  const due = (t: Task) => (t.dueBy ? t.dueBy.getTime() : Infinity);
  const cols: Record<string, Task[]> = { critical: [], high: [], medium: [], low: [], backlog: [] };
  for (const t of tasks) {
    if (t.status === 'pending' || t.status === 'scheduled') cols[bucket(t.priority)]!.push(t);
    else if (t.status === 'backlog') cols.backlog!.push(t);
  }
  return Object.fromEntries(Object.entries(cols).map(([k, ts]) =>
    [k, [...ts].sort((a, b) => a.sortOrder - b.sortOrder || due(a) - due(b)).map((t) => t.title)]));
}

const board = async (userId: string) => boardColumns(await repo.listByUser(userId));
const sortOrders = async (userId: string) =>
  Object.fromEntries((await repo.listByUser(userId)).map((t) => [t.title, t.sortOrder]));

describe('migration 20261217000000_task_sort_order_ties', () => {
  it('breaks every tie in exactly the order the board shows today: sortOrder, then due date (undated last), then priority', async () => {
    const user = await users.create({ email: 'ties@example.com' });
    await seed(user.id, [
      // Low: legacy 0s with mixed due dates and priorities 4/5 (one column), then newer tasks.
      { title: 'low-undated-p4', priority: 4, sortOrder: 0 },
      { title: 'low-due3', priority: 4, sortOrder: 0, dueBy: day(3) },
      { title: 'low-undated-p5', priority: 5, sortOrder: 0 },
      { title: 'low-due1', priority: 5, sortOrder: 0, dueBy: day(1) },
      { title: 'low-new-a', priority: 4, sortOrder: 3 },
      { title: 'low-new-b', priority: 4, sortOrder: 4 },
      // High: a tie between two newer tasks (a midpoint between tied neighbours lands on the tie).
      { title: 'high-1', priority: 2, sortOrder: 1 },
      { title: 'high-2-late', priority: 2, sortOrder: 2, dueBy: day(9) },
      { title: 'high-2-early', priority: 2, sortOrder: 2, dueBy: day(2), status: 'scheduled' },
      { title: 'high-5', priority: 2, sortOrder: 5 },
      // Backlog: tied too, priorities mixed (Backlog holds every priority).
      { title: 'backlog-p3', priority: 3, sortOrder: 0, status: 'backlog' },
      { title: 'backlog-p1', priority: 1, sortOrder: 0, status: 'backlog' },
      // Off the board, sharing the tied value.
      { title: 'done-0', priority: 4, sortOrder: 0, status: 'completed' },
      { title: 'archived-0', priority: 4, sortOrder: 0, status: 'archived' },
    ]);
    const before = await board(user.id);
    expect(before.low).toEqual(['low-due1', 'low-due3', 'low-undated-p4', 'low-undated-p5', 'low-new-a', 'low-new-b']);
    expect(before.high).toEqual(['high-1', 'high-2-early', 'high-2-late', 'high-5']);
    expect(before.backlog).toEqual(['backlog-p1', 'backlog-p3']);

    await runMigration();

    expect(await board(user.id)).toEqual(before);
    // No two of the user's tasks share a sortOrder any more, on the board or off it: a later
    // priority change or reopen (which keeps the value) cannot land on a tie either.
    const values = Object.values(await sortOrders(user.id));
    expect(new Set(values).size).toBe(values.length);
  });

  it('keeps every untied value, and keeps each tied group inside its own gap (the engine still orders tasks against habits, which sit at 0, as before)', async () => {
    const user = await users.create({ email: 'gaps@example.com' });
    await seed(user.id, [
      { title: 'neg-a', priority: 4, sortOrder: -1, dueBy: day(1) },
      { title: 'neg-b', priority: 4, sortOrder: -1, dueBy: day(2) },
      { title: 'neg-c', priority: 4, sortOrder: -1, dueBy: day(3) },
      { title: 'pos', priority: 4, sortOrder: 2 },
      { title: 'half-a', priority: 3, sortOrder: 0.5, dueBy: day(1) },
      { title: 'half-b', priority: 3, sortOrder: 0.5, dueBy: day(2) },
      { title: 'top-a', priority: 3, sortOrder: 7, dueBy: day(1) },
      { title: 'top-b', priority: 3, sortOrder: 7, dueBy: day(2) },
    ]);

    await runMigration();

    const s = await sortOrders(user.id);
    // The first of each tied group and every untied task keep their value.
    expect(s).toMatchObject({ 'neg-a': -1, pos: 2, 'half-a': 0.5, 'top-a': 7 });
    // A negative group stays below 0 even though the user's next value (0.5) is above it.
    expect(s['neg-b']).toBeGreaterThan(-1);
    expect(s['neg-c']).toBeGreaterThan(s['neg-b']!);
    expect(s['neg-c']).toBeLessThan(0);
    // A group stays below the user's next value; the last group steps by 1, like a new task.
    expect(s['half-b']).toBeGreaterThan(0.5);
    expect(s['half-b']).toBeLessThan(2);
    expect(s['top-b']).toBe(8);
  });

  it('leaves a user without ties untouched, and other users\' values do not count as ties', async () => {
    const a = await users.create({ email: 'clean@example.com' });
    const b = await users.create({ email: 'other@example.com' });
    await seed(a.id, [
      { title: 'a1', priority: 4, sortOrder: 0 },
      { title: 'a2', priority: 4, sortOrder: 1.5 },
      { title: 'a3', priority: 2, sortOrder: 2 },
    ]);
    await seed(b.id, [
      { title: 'b1', priority: 4, sortOrder: 0 },
      { title: 'b2', priority: 4, sortOrder: 1.5 },
    ]);

    await runMigration();

    expect(await sortOrders(a.id)).toEqual({ a1: 0, a2: 1.5, a3: 2 });
    expect(await sortOrders(b.id)).toEqual({ b1: 0, b2: 1.5 });
  });

  it('breaks a tie on every key by task id (byte order), as the scheduler does', async () => {
    const user = await users.create({ email: 'fulltie@example.com' });
    await seed(user.id, [
      { title: 'x', priority: 4, sortOrder: 0 },
      { title: 'y', priority: 4, sortOrder: 0 },
      { title: 'z', priority: 4, sortOrder: 0 },
    ]);
    const ids = (await repo.listByUser(user.id)).map((t) => t.id).sort();

    await runMigration();

    const after = [...await repo.listByUser(user.id)].sort((p, q) => p.sortOrder - q.sortOrder).map((t) => t.id);
    expect(after).toEqual(ids);
  });

  it('a second run changes nothing, and a new task still lands at the end of its column', async () => {
    const user = await users.create({ email: 'again@example.com' });
    await seed(user.id, [
      { title: 'a', priority: 4, sortOrder: 0, dueBy: day(1) },
      { title: 'b', priority: 4, sortOrder: 0, dueBy: day(2) },
      { title: 'c', priority: 4, sortOrder: 0 },
    ]);
    await runMigration();
    const once = await sortOrders(user.id);

    expect(await runMigration()).toBe(0);
    expect(await sortOrders(user.id)).toEqual(once);

    await repo.create(user.id, { title: 'new', priority: 4, durationMs: 3600000, minChunkMs: 900000, maxChunkMs: 1800000 });
    expect((await board(user.id)).low).toEqual(['a', 'b', 'c', 'new']);
  });
});
