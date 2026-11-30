import { describe, it, expect } from 'vitest';
import { prisma } from '../../src/client.js';
import { createUserRepository } from '../../src/repositories/user-repository.js';
import { createPendingGoogleDeleteRepository } from '../../src/repositories/pending-google-delete-repository.js';

const users = createUserRepository(prisma);
const repo = createPendingGoogleDeleteRepository(prisma);
const at = (m: number) => new Date(Date.parse('2026-11-30T08:00:00.000Z') + m * 60_000);

describe('PendingGoogleDeleteRepository', () => {
  it('enqueues idempotently per (user, calendar, event); lists oldest first', async () => {
    const u = await users.create({ email: 'p1@example.com' });
    await repo.enqueue(u.id, [{ calendarId: 'cal', eventId: 'b' }], { now: at(2) });
    await repo.enqueue(u.id, [{ calendarId: 'cal', eventId: 'a', speculative: true }, { calendarId: 'cal', eventId: 'b' }], { now: at(1) });
    const rows = await repo.listOldest(u.id, 10);
    expect(rows.map((r) => [r.googleEventId, r.speculative, r.attempts])).toEqual([['a', true, 0], ['b', false, 0]]);
    expect(rows[1]!.createdAt).toEqual(at(2)); // the first enqueue's time is kept
  });

  it('is scoped by user and removed with the user', async () => {
    const a = await users.create({ email: 'pa@example.com' });
    const b = await users.create({ email: 'pb@example.com' });
    await repo.enqueue(a.id, [{ calendarId: 'cal', eventId: 'x' }]);
    expect(await repo.listOldest(b.id, 10)).toEqual([]);
    await prisma.user.delete({ where: { id: a.id } });
    expect(await prisma.pendingGoogleDelete.count()).toBe(0);
    expect((await repo.enqueue(b.id, [])).evicted).toEqual([]);
  });

  it('keeps at most maxPerUser per user: the oldest are evicted and returned', async () => {
    const u = await users.create({ email: 'pc@example.com' });
    for (const i of [1, 2, 3]) await repo.enqueue(u.id, [{ calendarId: 'cal', eventId: `e${i}` }], { now: at(i), maxPerUser: 3 });
    const { evicted } = await repo.enqueue(u.id, [{ calendarId: 'cal', eventId: 'e4' }, { calendarId: 'cal', eventId: 'e5' }], { now: at(5), maxPerUser: 3 });
    expect(evicted.map((r) => r.googleEventId).sort()).toEqual(['e1', 'e2']);
    const kept = (await repo.listOldest(u.id, 10)).map((r) => r.googleEventId);
    expect(kept[0]).toBe('e3'); // oldest first; e4/e5 share a time
    expect(kept.slice(1).sort()).toEqual(['e4', 'e5']);
  });

  it('remove, recordAttempt, takeOlderThan, pendingEventIds', async () => {
    const u = await users.create({ email: 'pd@example.com' });
    await repo.enqueue(u.id, [{ calendarId: 'primary', eventId: 'old' }], { now: at(0) });
    await repo.enqueue(u.id, [{ calendarId: 'primary', eventId: 'new' }, { calendarId: 'cal', eventId: 'other' }], { now: at(10) });
    const [old] = await repo.listOldest(u.id, 1);
    await repo.recordAttempt(u.id, [old!.id]);
    expect((await repo.listOldest(u.id, 1))[0]).toMatchObject({ googleEventId: 'old', attempts: 1 });
    expect([...(await repo.pendingEventIds(u.id, 'primary', ['old', 'new', 'other', 'none']))].sort()).toEqual(['new', 'old']);
    const taken = await repo.takeOlderThan(u.id, at(5));
    expect(taken.map((r) => r.googleEventId)).toEqual(['old']);
    const rest = await repo.listOldest(u.id, 10);
    await repo.remove(u.id, [rest.find((r) => r.googleEventId === 'new')!.id]);
    expect((await repo.listOldest(u.id, 10)).map((r) => r.googleEventId)).toEqual(['other']);
    await repo.removeEvents(u.id, 'cal', ['other']);
    expect(await repo.listOldest(u.id, 10)).toEqual([]);
  });

  it('listToTry: fewest failed attempts first, then oldest — an entry Google keeps failing sinks behind the others', async () => {
    const u = await users.create({ email: 'pe@example.com' });
    await repo.enqueue(u.id, [{ calendarId: 'cal', eventId: 'stuck' }], { now: at(0) });
    await repo.enqueue(u.id, [{ calendarId: 'cal', eventId: 'later' }], { now: at(5) });
    await repo.enqueue(u.id, [{ calendarId: 'cal', eventId: 'latest' }], { now: at(9) });
    const [stuck] = await repo.listToTry(u.id, 1);
    expect(stuck!.googleEventId).toBe('stuck');
    await repo.recordAttempt(u.id, [stuck!.id]);
    expect((await repo.listToTry(u.id, 10)).map((r) => r.googleEventId)).toEqual(['later', 'latest', 'stuck']);
    expect((await repo.listToTry(u.id, 2)).map((r) => r.googleEventId)).toEqual(['later', 'latest']);
  });
});
