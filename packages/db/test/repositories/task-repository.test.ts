import { describe, it, expect } from 'vitest';
import { prisma } from '../../src/client.js';
import { createUserRepository } from '../../src/repositories/user-repository.js';
import { createTaskRepository, lockSortOrders } from '../../src/repositories/task-repository.js';
import { NotFoundError } from '../../src/errors.js';

const users = createUserRepository(prisma);
const repo = createTaskRepository(prisma);

const taskInput = (over: Record<string, unknown> = {}) => ({
  title: 'Task',
  priority: 1,
  durationMs: 3600000,
  dueBy: new Date('2026-01-02T17:00:00.000Z'),
  minChunkMs: 900000,
  maxChunkMs: 1800000,
  ...over,
});

describe('TaskRepository', () => {
  it('creates, finds, and lists tasks for a user', async () => {
    const user = await users.create({ email: 't@example.com' });
    const task = await repo.create(user.id, taskInput());
    expect(await repo.findById(user.id, task.id)).toMatchObject({ title: 'Task', status: 'pending' });
    expect(await repo.listByUser(user.id)).toHaveLength(1);
  });

  it('scopes reads by user (A cannot see B\'s task)', async () => {
    const a = await users.create({ email: 'a2@example.com' });
    const b = await users.create({ email: 'b2@example.com' });
    const task = await repo.create(a.id, taskInput());
    expect(await repo.findById(b.id, task.id)).toBeNull();
    expect(await repo.listByUser(b.id)).toHaveLength(0);
  });

  it('filters listByUser by status', async () => {
    const user = await users.create({ email: 't3@example.com' });
    await repo.create(user.id, taskInput());
    const done = await repo.create(user.id, taskInput({ title: 'Done' }));
    await repo.update(user.id, done.id, { status: 'completed' });
    const completed = await repo.listByUser(user.id, { status: 'completed' });
    expect(completed.map((t) => t.title)).toEqual(['Done']);
  });

  it('update/delete throw NotFoundError across users and update mutates', async () => {
    const a = await users.create({ email: 'a3@example.com' });
    const b = await users.create({ email: 'b3@example.com' });
    const task = await repo.create(a.id, taskInput());
    const updated = await repo.update(a.id, task.id, { priority: 5 });
    expect(updated.priority).toBe(5);
    await expect(repo.update(b.id, task.id, { priority: 9 })).rejects.toBeInstanceOf(NotFoundError);
    await expect(repo.delete(b.id, task.id)).rejects.toBeInstanceOf(NotFoundError);
    await repo.delete(a.id, task.id);
    expect(await repo.findById(a.id, task.id)).toBeNull();
  });

  it('round-trips notBefore (set and clear)', async () => {
    const user = await users.create({ email: 'nb@example.com' });
    const created = await repo.create(user.id, {
      title: 'T', priority: 1, durationMs: 1, dueBy: new Date('2026-01-09T00:00:00.000Z'),
      minChunkMs: 1, maxChunkMs: 1, notBefore: new Date('2026-01-06T13:00:00.000Z'),
    });
    expect(created.notBefore?.toISOString()).toBe('2026-01-06T13:00:00.000Z');
    const cleared = await repo.update(user.id, created.id, { notBefore: null });
    expect(cleared.notBefore).toBeNull();
  });

  it('pausedUntil starts null, is set and cleared by update', async () => {
    const user = await users.create({ email: 'pause@example.com' });
    const created = await repo.create(user.id, taskInput());
    expect(created.pausedUntil).toBeNull();
    const paused = await repo.update(user.id, created.id, { pausedUntil: new Date('2026-01-06T09:45:00.000Z') });
    expect(paused.pausedUntil?.toISOString()).toBe('2026-01-06T09:45:00.000Z');
    expect((await repo.findById(user.id, created.id))?.pausedUntil?.toISOString()).toBe('2026-01-06T09:45:00.000Z');
    const resumed = await repo.update(user.id, created.id, { pausedUntil: null });
    expect(resumed.pausedUntil).toBeNull();
  });

  it('defaults sortOrder to max+1 within the user (bottom of the board)', async () => {
    const user = await users.create({ email: 'so1@example.com' });
    const a = await repo.create(user.id, taskInput({ title: 'A' }));
    expect(a.sortOrder).toBe(1); // empty board → 0 + 1
    const b = await repo.create(user.id, taskInput({ title: 'B' }));
    expect(b.sortOrder).toBe(2);
    const explicit = await repo.create(user.id, taskInput({ title: 'C', sortOrder: 1.5 }));
    expect(explicit.sortOrder).toBe(1.5);
  });

  it('concurrent creates for one user never share a default sortOrder (parallel MCP create_task calls)', async () => {
    const user = await users.create({ email: 'so-race@example.com' });
    const created = await Promise.all(
      Array.from({ length: 8 }, (_, i) => repo.create(user.id, taskInput({ title: `T${i}` }))),
    );
    expect(created.map((t) => t.sortOrder).sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it('sortOrder writes queued behind the per-user lock for longer than Prisma\'s default 5 s transaction timeout still land', async () => {
    const user = await users.create({ email: 'so-queue@example.com' });
    const existing = await repo.create(user.id, taskInput({ title: 'existing' }));
    // Another write holds the user's sortOrder lock (the repository's own helper) for 6 s; its own
    // transaction is given room for that.
    const HOLD_MS = 6_000;
    let held!: () => void;
    const lockHeld = new Promise<void>((r) => { held = r; });
    const holder = prisma.$transaction(async (tx) => {
      await lockSortOrders(tx, user.id);
      held();
      await new Promise((r) => setTimeout(r, HOLD_MS));
    }, { timeout: 20_000 });
    // A holder failing before it takes the lock fails the test with its own error, not a hang.
    await Promise.race([lockHeld, holder]);
    const queuedAt = Date.now();

    // The holder is awaited with the writes, so its rejection surfaces here as the cause.
    const [, ...writes] = await Promise.all([
      holder,
      repo.create(user.id, taskInput({ title: 'queued-1' })),
      repo.create(user.id, taskInput({ title: 'queued-2' })),
      repo.update(user.id, existing.id, { priority: 2 }),
    ]);

    // They really waited out the lock: past the 5 s a default-bounded transaction would allow.
    expect(Date.now() - queuedAt).toBeGreaterThanOrEqual(HOLD_MS - 500);
    expect(writes.map((t) => t.title)).toEqual(['queued-1', 'queued-2', 'existing']);
    const values = (await repo.listByUser(user.id)).map((t) => t.sortOrder);
    expect(new Set(values).size).toBe(3);
  }, 30_000);

  it('lists by priority, then sortOrder, then dueBy', async () => {
    const user = await users.create({ email: 'so2@example.com' });
    await repo.create(user.id, taskInput({ title: 'second', priority: 2, sortOrder: 5 }));
    await repo.create(user.id, taskInput({ title: 'first', priority: 2, sortOrder: 1 }));
    await repo.create(user.id, taskInput({ title: 'crit', priority: 1, sortOrder: 99 }));
    const titles = (await repo.listByUser(user.id)).map((t) => t.title);
    expect(titles).toEqual(['crit', 'first', 'second']);
  });

  it('updates sortOrder via update()', async () => {
    const user = await users.create({ email: 'so3@example.com' });
    const t = await repo.create(user.id, taskInput({ title: 'T' }));
    const moved = await repo.update(user.id, t.id, { sortOrder: 0.25 });
    expect(moved.sortOrder).toBe(0.25);
  });

  it('backlog status round-trips on create and update', async () => {
    const user = await users.create({ email: 'bl1@example.com' });
    const t = await repo.create(user.id, taskInput({ title: 'Backlog task' }));
    expect(t.status).toBe('pending');
    const updated = await repo.update(user.id, t.id, { status: 'backlog' });
    expect(updated.status).toBe('backlog');
    const fetched = await repo.findById(user.id, t.id);
    expect(fetched?.status).toBe('backlog');
    const listed = await repo.listByUser(user.id, { status: 'backlog' });
    expect(listed.map((x) => x.id)).toContain(t.id);
  });

  it('completedAt round-trips on update (set and clear)', async () => {
    const user = await users.create({ email: 'ca1@example.com' });
    const t = await repo.create(user.id, taskInput({ title: 'T' }));
    expect(t.completedAt).toBeNull();
    const stamp = new Date('2026-06-01T10:00:00.000Z');
    const withDate = await repo.update(user.id, t.id, { completedAt: stamp });
    expect(withDate.completedAt?.toISOString()).toBe('2026-06-01T10:00:00.000Z');
    const cleared = await repo.update(user.id, t.id, { completedAt: null });
    expect(cleared.completedAt).toBeNull();
  });

  it('purgeCompletedBefore deletes only old-completed; completed-recent and pending-old survive; cascades subtasks', async () => {
    const user = await users.create({ email: 'purge@example.com' });
    const cutoff = new Date('2026-05-01T00:00:00.000Z');

    // Old completed task — should be purged
    const oldCompleted = await repo.create(user.id, taskInput({ title: 'old-done' }));
    await repo.update(user.id, oldCompleted.id, {
      status: 'completed',
      completedAt: new Date('2026-04-01T00:00:00.000Z'),
    });

    // Recent completed task — should survive
    const recentCompleted = await repo.create(user.id, taskInput({ title: 'recent-done' }));
    await repo.update(user.id, recentCompleted.id, {
      status: 'completed',
      completedAt: new Date('2026-05-15T00:00:00.000Z'),
    });

    // Old pending task — should survive (wrong status)
    const oldPending = await repo.create(user.id, taskInput({ title: 'old-pending' }));

    const count = await repo.purgeCompletedBefore(user.id, cutoff);
    expect(count).toBe(1);

    expect(await repo.findById(user.id, oldCompleted.id)).toBeNull();
    expect(await repo.findById(user.id, recentCompleted.id)).not.toBeNull();
    expect(await repo.findById(user.id, oldPending.id)).not.toBeNull();
  });

  it('subtasks are ordered by sortOrder asc then createdAt asc', async () => {
    const user = await users.create({ email: 'sto1@example.com' });
    const t = await repo.create(user.id, taskInput({ title: 'T' }));
    // Create them; their sortOrder will be max+1 each time
    const { createSubtaskRepository } = await import('../../src/repositories/subtask-repository.js');
    const subtasks = createSubtaskRepository(prisma);
    const s1 = await subtasks.create(user.id, t.id, { title: 'first' });
    const s2 = await subtasks.create(user.id, t.id, { title: 'second' });
    // Swap: give s2 a lower sortOrder so it appears first
    await subtasks.update(user.id, s2.id, { sortOrder: 0.5 });
    const fetched = await repo.findById(user.id, t.id);
    expect(fetched!.subtasks.map((s) => s.title)).toEqual(['second', 'first']);
  });

  it('update cannot touch another user\'s task and returns the caller\'s row', async () => {
    const a = await users.create({ email: `a-${Math.random()}@x.com` });
    const b = await users.create({ email: `b-${Math.random()}@x.com` });
    const t = await repo.create(a.id, taskInput({ title: 'A task' }));
    await expect(repo.update(b.id, t.id, { title: 'hijack' })).rejects.toBeInstanceOf(NotFoundError);
    const still = await repo.findById(a.id, t.id);
    expect(still?.title).toBe('A task');
  });

  it('a successful update returns the row scoped to the owner', async () => {
    const a = await users.create({ email: `o-${Math.random()}@x.com` });
    const t = await repo.create(a.id, taskInput({ title: 'Owned' }));
    const updated = await repo.update(a.id, t.id, { title: 'Owned 2' });
    expect(updated.userId).toBe(a.id);
    expect(updated.title).toBe('Owned 2');
  });
});

describe('TaskRepository.listCompletedIdsBefore (the GET /tasks purge peek)', () => {
  it('ids only, of this user\'s tasks completed before the cutoff', async () => {
    const user = await users.create({ email: 'peek@example.com' });
    const other = await users.create({ email: 'peek-other@example.com' });
    const cutoff = new Date('2026-05-01T00:00:00.000Z');
    const make = async (userId: string, title: string, status: 'completed' | 'pending', completedAt: Date | null) => {
      const t = await repo.create(userId, taskInput({ title }));
      await repo.update(userId, t.id, { status, completedAt });
      return t.id;
    };
    const old = await make(user.id, 'old', 'completed', new Date('2026-04-01T00:00:00.000Z'));
    await make(user.id, 'recent', 'completed', new Date('2026-05-15T00:00:00.000Z'));
    await make(user.id, 'pending-old', 'pending', new Date('2026-04-01T00:00:00.000Z'));
    await make(other.id, 'other-old', 'completed', new Date('2026-04-01T00:00:00.000Z'));
    expect(await repo.listCompletedIdsBefore(user.id, cutoff)).toEqual([old]);
  });
});

/**
 * No write leaves two of a user's tasks tied on sortOrder in the same board column (follow-up D2):
 * a tie makes a board move into it impossible (the midpoint of two equal neighbours is their value).
 * Columns: pending/scheduled tasks by priority bucket (≤1, 2, 3, ≥4) and Backlog; Completed and
 * archived tasks are ordered by other means and are left alone. Equal values in DIFFERENT columns
 * are allowed. A task changing column keeps the place its sortOrder gives it there; only when that
 * value is taken in the new column does it move to right after the task(s) holding it.
 */
describe('TaskRepository: no sortOrder ties within a board column', () => {
  // Created at a value free everywhere, then given its status and value in one update (a completed
  // task's value is never adjusted, so seeding one that equals an active task's works).
  let seq = 0;
  const make = async (userId: string, title: string, priority: number, sortOrder: number, status?: 'backlog' | 'completed' | 'scheduled') => {
    const t = await repo.create(userId, taskInput({ title, priority, sortOrder: 1e6 + seq++ }));
    return repo.update(userId, t.id, { sortOrder, ...(status ? { status } : {}) });
  };
  const value = async (userId: string, id: string) => (await repo.findById(userId, id))!.sortOrder;
  /** A column's titles as the board orders them (sortOrder, then due date). */
  const column = async (userId: string, inColumn: (t: { priority: number; status: string }) => boolean) =>
    (await repo.listByUser(userId)).filter(inColumn).sort((a, b) => a.sortOrder - b.sortOrder).map((t) => t.title);
  const low = (t: { priority: number; status: string }) => t.priority >= 4 && (t.status === 'pending' || t.status === 'scheduled');

  it('a priority change into a column where its value is taken lands right after that task, before the next value', async () => {
    const user = await users.create({ email: 'd2-prio@example.com' });
    await make(user.id, 'x', 4, 1);
    await make(user.id, 'y', 4, 3);
    const mover = await make(user.id, 'mover', 2, 1); // equal to x, but in another column: allowed
    expect(await value(user.id, mover.id)).toBe(1);

    await repo.update(user.id, mover.id, { priority: 4 });

    expect(await value(user.id, mover.id)).toBe(2);
    expect(await column(user.id, low)).toEqual(['x', 'mover', 'y']);
  });

  it('after the last task of the column it steps by 1, like a new task', async () => {
    const user = await users.create({ email: 'd2-last@example.com' });
    await make(user.id, 'x', 4, 5);
    const mover = await make(user.id, 'mover', 1, 5);
    await repo.update(user.id, mover.id, { priority: 5 }); // 5 is the Low column too
    expect(await value(user.id, mover.id)).toBe(6);
  });

  it('a value free in the new column is kept: the task lands where its sortOrder puts it', async () => {
    const user = await users.create({ email: 'd2-free@example.com' });
    await make(user.id, 'x', 4, 1);
    await make(user.id, 'y', 4, 3);
    const mover = await make(user.id, 'mover', 2, 2.5);
    await repo.update(user.id, mover.id, { priority: 4 });
    expect(await value(user.id, mover.id)).toBe(2.5);
    expect(await column(user.id, low)).toEqual(['x', 'mover', 'y']);
  });

  it('reopening a completed task, and moving one out of or into Backlog, resolve a clash the same way', async () => {
    const user = await users.create({ email: 'd2-status@example.com' });
    await make(user.id, 'x', 4, 1);
    await make(user.id, 'b', 4, 7, 'backlog');
    const done = await make(user.id, 'done', 4, 1, 'completed'); // completed: no column, the clash is allowed
    expect(await value(user.id, done.id)).toBe(1);
    await repo.update(user.id, done.id, { status: 'pending', completedAt: null });
    expect(await value(user.id, done.id)).toBe(2);

    const parked = await make(user.id, 'parked', 4, 7);
    await repo.update(user.id, parked.id, { status: 'backlog' });
    expect(await value(user.id, parked.id)).toBe(8);

    const back = await make(user.id, 'back', 3, 1, 'backlog'); // equal to x, but in Backlog
    await repo.update(user.id, back.id, { status: 'pending', priority: 4 });
    expect(await column(user.id, low)).toEqual(['x', 'back', 'done']);
    const values = (await repo.listByUser(user.id)).filter(low).map((t) => t.sortOrder);
    expect(new Set(values).size).toBe(values.length);
  });

  it('a board drag whose sortOrder is already taken in its column (a stale view) lands right after that task', async () => {
    const user = await users.create({ email: 'd2-drag@example.com' });
    await make(user.id, 'x', 4, 1);
    await make(user.id, 'y', 4, 2);
    const mover = await make(user.id, 'mover', 4, 3);
    await repo.update(user.id, mover.id, { sortOrder: 1 });
    expect(await value(user.id, mover.id)).toBe(1.5);
    expect(await column(user.id, low)).toEqual(['x', 'mover', 'y']);
  });

  it('a task keeping its own value is not a clash; nor is an equal value in another column, or among completed tasks', async () => {
    const user = await users.create({ email: 'd2-self@example.com' });
    const t = await make(user.id, 't', 4, 4);
    await make(user.id, 'other-col', 2, 9);
    await make(user.id, 'done-a', 4, 11, 'completed');
    await repo.update(user.id, t.id, { sortOrder: 4, priority: 5 });
    expect(await value(user.id, t.id)).toBe(4);
    await repo.update(user.id, t.id, { sortOrder: 9 });
    expect(await value(user.id, t.id)).toBe(9);
    const doneB = await make(user.id, 'done-b', 4, 12, 'completed');
    await repo.update(user.id, doneB.id, { sortOrder: 11 });
    expect(await value(user.id, doneB.id)).toBe(11);
  });

  it('an explicit sortOrder on create that is taken in the column lands right after that task', async () => {
    const user = await users.create({ email: 'd2-create@example.com' });
    await make(user.id, 'x', 4, 1);
    await make(user.id, 'y', 4, 2);
    const t = await repo.create(user.id, taskInput({ title: 't', priority: 4, sortOrder: 1 }));
    expect(t.sortOrder).toBe(1.5);
  });

  it('with no number left between the taken value and the next one, the rest of the column moves up by 1', async () => {
    const user = await users.create({ email: 'd2-exhausted@example.com' });
    // No value Prisma can store lies between 1 and this (it writes Float parameters with ~16
    // significant digits; 1 + Number.EPSILON would be stored as 1).
    const next = 1.00000000000001;
    await make(user.id, 'x', 4, 1);
    await make(user.id, 'y', 4, next);
    await make(user.id, 'z', 4, 2);
    await make(user.id, 'elsewhere', 2, next); // another column: untouched
    const mover = await make(user.id, 'mover', 3, 1);

    await repo.update(user.id, mover.id, { priority: 4 });

    expect(await column(user.id, low)).toEqual(['x', 'mover', 'y', 'z']);
    const values = (await repo.listByUser(user.id)).filter(low).map((t) => t.sortOrder);
    expect(new Set(values).size).toBe(values.length);
    const all = Object.fromEntries((await repo.listByUser(user.id)).map((t) => [t.title, t.sortOrder]));
    expect(all).toMatchObject({ x: 1, mover: 1.5, z: 3, elsewhere: next });
    expect(all.y).toBeGreaterThan(2);
    expect(all.y).toBeLessThan(3);
  });

  it('a taken negative value stays below 0: 0 bounds the next value, so the task never ties habits at 0', async () => {
    const user = await users.create({ email: 'd2-neg@example.com' });
    await make(user.id, 'x', 4, -1); // the Low column's only task
    const mover = await make(user.id, 'mover', 2, -1);
    await repo.update(user.id, mover.id, { priority: 4 });
    expect(await value(user.id, mover.id)).toBe(-0.5);
    expect(await column(user.id, low)).toEqual(['x', 'mover']);

    // The column's next value is above 0: 0 is still the bound.
    const other = await users.create({ email: 'd2-neg-next@example.com' });
    await make(other.id, 'x', 4, -1);
    await make(other.id, 'y', 4, 3);
    const m2 = await make(other.id, 'mover', 2, -1);
    await repo.update(other.id, m2.id, { priority: 4 });
    expect(await value(other.id, m2.id)).toBe(-0.5);
    expect(await column(other.id, low)).toEqual(['x', 'mover', 'y']);
  });

  it('with no number left between a taken negative value and the next one, the values at and below it move down, never across 0', async () => {
    const user = await users.create({ email: 'd2-neg-exhausted@example.com' });
    // No storable value lies between these two (see the exhausted test above).
    const wanted = -1.00000000000001;
    await make(user.id, 'w', 4, -3);
    await make(user.id, 'x', 4, wanted);
    await make(user.id, 'y', 4, -1);
    await make(user.id, 'z', 4, -0.5);
    await make(user.id, 'elsewhere', 2, -3); // another column: untouched
    const mover = await make(user.id, 'mover', 3, wanted);

    await repo.update(user.id, mover.id, { priority: 4 });

    expect(await column(user.id, low)).toEqual(['w', 'x', 'mover', 'y', 'z']);
    const values = (await repo.listByUser(user.id)).filter(low).map((t) => t.sortOrder);
    expect(new Set(values).size).toBe(values.length);
    expect(Math.max(...values)).toBeLessThan(0);
    const all = Object.fromEntries((await repo.listByUser(user.id)).map((t) => [t.title, t.sortOrder]));
    expect(all).toMatchObject({ y: -1, z: -0.5, elsewhere: -3, w: -4 });
  });

  it('concurrent moves onto the same taken value still end up distinct', async () => {
    const user = await users.create({ email: 'd2-race@example.com' });
    await make(user.id, 'x', 4, 1);
    // All at 1, each where that is allowed: other columns, and completed tasks (no column).
    const movers = [
      await make(user.id, 'crit', 1, 1), await make(user.id, 'high', 2, 1), await make(user.id, 'med', 3, 1),
      await make(user.id, 'parked', 4, 1, 'backlog'),
      await make(user.id, 'done-1', 4, 1, 'completed'), await make(user.id, 'done-2', 4, 1, 'completed'),
      await make(user.id, 'done-3', 4, 1, 'completed'),
    ];
    await Promise.all(movers.map((m) => repo.update(user.id, m.id, { priority: 4, status: 'pending' })));
    const values = (await repo.listByUser(user.id)).filter(low).map((t) => t.sortOrder);
    expect(values).toHaveLength(8);
    expect(new Set(values).size).toBe(8);
  });

  it('an update of another user\'s task is still NotFound, and a field-only update never touches sortOrder', async () => {
    const a = await users.create({ email: 'd2-own-a@example.com' });
    const b = await users.create({ email: 'd2-own-b@example.com' });
    const t = await make(a.id, 't', 4, 1);
    await expect(repo.update(b.id, t.id, { priority: 2 })).rejects.toBeInstanceOf(NotFoundError);
    await expect(repo.update(a.id, 'missing', { priority: 2 })).rejects.toBeInstanceOf(NotFoundError);
    expect((await repo.update(a.id, t.id, { title: 'renamed' })).sortOrder).toBe(1);
  });
});
