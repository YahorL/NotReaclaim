import { describe, it, expect } from 'vitest';
import { prisma } from '../../src/client.js';
import { NotFoundError } from '../../src/errors.js';
import { createUserRepository } from '../../src/repositories/user-repository.js';
import { createTaskRepository } from '../../src/repositories/task-repository.js';
import { createHabitRepository } from '../../src/repositories/habit-repository.js';
import { createNotHereSlotRepository } from '../../src/repositories/not-here-slot-repository.js';

const users = createUserRepository(prisma);
const tasks = createTaskRepository(prisma);
const habits = createHabitRepository(prisma);
const repo = createNotHereSlotRepository(prisma);
const at = (h: number) => new Date(Date.parse('2026-12-01T00:00:00.000Z') + h * 3_600_000);
const task = (userId: string) => tasks.create(userId, { title: 'T', priority: 1, durationMs: 3_600_000, minChunkMs: 1_800_000, maxChunkMs: 3_600_000 });

describe('NotHereSlotRepository', () => {
  it('records a task or a habit marker; lists the live ones (ended under a day ago included), oldest first', async () => {
    const u = await users.create({ email: 'n1@example.com' });
    const t = await task(u.id);
    const h = await habits.create(u.id, { title: 'Walk', priority: 2, chunkMs: 1_800_000, perPeriod: 3, eligibleDays: [1, 2, 3] });
    const a = await repo.create(u.id, { taskId: t.id, startsAt: at(9), endsAt: at(10) }, { now: at(8) });
    const b = await repo.create(u.id, { habitId: h.id, startsAt: at(11), endsAt: at(11.5) }, { now: at(8.5) });
    expect(a).toMatchObject({ userId: u.id, taskId: t.id, habitId: null, startsAt: at(9), endsAt: at(10) });
    expect((await repo.listLive(u.id, at(8))).map((r) => r.id)).toEqual([a.id, b.id]);
    // 23 h after a's end it is still listed (a habit's day may still be on); 25 h after, not.
    expect((await repo.listLive(u.id, at(33))).map((r) => r.id)).toEqual([a.id, b.id]);
    expect((await repo.listLive(u.id, at(35))).map((r) => r.id)).toEqual([b.id]);
  });

  it('a new marker deletes the user\'s markers that ended over a day ago and keeps at most maxPerUser (oldest dropped)', async () => {
    const u = await users.create({ email: 'n2@example.com' });
    const t = await task(u.id);
    const old = await repo.create(u.id, { taskId: t.id, startsAt: at(1), endsAt: at(2) }, { now: at(0) });
    const m1 = await repo.create(u.id, { taskId: t.id, startsAt: at(40), endsAt: at(41) }, { now: at(30), maxPerUser: 2 });
    expect(await prisma.notHereSlot.findUnique({ where: { id: old.id } })).toBeNull(); // ended 28 h before: cleaned up
    const m2 = await repo.create(u.id, { taskId: t.id, startsAt: at(42), endsAt: at(43) }, { now: at(31), maxPerUser: 2 });
    const m3 = await repo.create(u.id, { taskId: t.id, startsAt: at(44), endsAt: at(45) }, { now: at(32), maxPerUser: 2 });
    expect((await repo.listLive(u.id, at(32))).map((r) => r.id)).toEqual([m2.id, m3.id]);
    expect(m1.id).not.toBe(m3.id);
  });

  it('takes the removed block\'s id as its own when given (Undo by the tile\'s id)', async () => {
    const u = await users.create({ email: 'n3@example.com' });
    const t = await task(u.id);
    const m = await repo.create(u.id, { id: 'block-123', taskId: t.id, startsAt: at(9), endsAt: at(10) }, { now: at(8) });
    expect(m.id).toBe('block-123');
    expect((await repo.remove(u.id, 'block-123')).id).toBe('block-123');
  });

  it('remove is scoped by user (NotFoundError otherwise); markers go with their task, habit or user', async () => {
    const a = await users.create({ email: 'na@example.com' });
    const b = await users.create({ email: 'nb@example.com' });
    const t = await task(a.id);
    const m = await repo.create(a.id, { taskId: t.id, startsAt: at(9), endsAt: at(10) }, { now: at(8) });
    await expect(repo.remove(b.id, m.id)).rejects.toBeInstanceOf(NotFoundError);
    const removed = await repo.remove(a.id, m.id);
    expect(removed.id).toBe(m.id);
    await expect(repo.remove(a.id, m.id)).rejects.toBeInstanceOf(NotFoundError);
    await repo.create(a.id, { taskId: t.id, startsAt: at(9), endsAt: at(10) }, { now: at(8) });
    await prisma.task.delete({ where: { id: t.id } });
    expect(await prisma.notHereSlot.count()).toBe(0);
  });
});
