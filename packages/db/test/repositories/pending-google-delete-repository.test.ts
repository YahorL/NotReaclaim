import { describe, it, expect } from 'vitest';
import { prisma } from '../../src/client.js';
import { createUserRepository } from '../../src/repositories/user-repository.js';
import { createPendingGoogleDeleteRepository, isDueForRetry } from '../../src/repositories/pending-google-delete-repository.js';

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

  it('recordAttempt stamps lastAttemptAt (given, or the wall clock)', async () => {
    const u = await users.create({ email: 'pf@example.com' });
    await repo.enqueue(u.id, [{ calendarId: 'cal', eventId: 'a' }, { calendarId: 'cal', eventId: 'b' }], { now: at(0) });
    const [a, b] = await repo.listOldest(u.id, 10);
    expect(a!.lastAttemptAt).toBeNull();
    await repo.recordAttempt(u.id, [a!.id], at(3));
    const before = Date.now();
    await repo.recordAttempt(u.id, [b!.id]);
    const rows = await repo.listOldest(u.id, 10);
    expect(rows.find((r) => r.id === a!.id)).toMatchObject({ attempts: 1, lastAttemptAt: at(3) });
    expect(rows.find((r) => r.id === b!.id)!.lastAttemptAt!.getTime()).toBeGreaterThanOrEqual(before - 1000);
  });

  it('listToTry with a back-off: only entries due again, filtered BEFORE the limit; the same rule as isDueForRetry', async () => {
    const u = await users.create({ email: 'pg@example.com' });
    const M = 60_000;
    const backoff = { now: at(600), waitMs: [0, 10 * M, 20 * M, 40 * M, 60 * M] };
    // [event, attempts, minutes before now of the last failed try (null: never)] — created oldest first.
    const seed: Array<[string, number, number | null]> = [
      ['one-9min', 1, 9], ['one-10min', 1, 10], ['two-19min', 2, 19], ['two-20min', 2, 20],
      ['four-59min', 4, 59], ['nine-60min', 9, 60], ['legacy', 3, null], ['fresh', 0, null],
    ];
    for (const [i, [id, attempts, ago]] of seed.entries()) {
      await repo.enqueue(u.id, [{ calendarId: 'cal', eventId: id }], { now: at(i) });
      await prisma.pendingGoogleDelete.updateMany({
        where: { userId: u.id, googleEventId: id }, data: { attempts, lastAttemptAt: ago == null ? null : at(600 - ago) },
      });
    }
    const due = (await repo.listToTry(u.id, 10, backoff)).map((r) => r.googleEventId);
    expect(due).toEqual(['fresh', 'one-10min', 'two-20min', 'legacy', 'nine-60min']);
    const all = await repo.listToTry(u.id, 10);
    expect(all.filter((r) => isDueForRetry(r, backoff)).map((r) => r.googleEventId)).toEqual(due);
    // The two oldest entries wait: a limit of 1 still gets a due one.
    expect((await repo.listToTry(u.id, 1, backoff)).map((r) => r.googleEventId)).toEqual(['fresh']);
    // Without a back-off: every entry, as before — and an empty wait list is no back-off either,
    // in the query as in isDueForRetry.
    expect(all).toHaveLength(seed.length);
    const none = { now: backoff.now, waitMs: [] };
    expect(await repo.listToTry(u.id, 10, none)).toEqual(all);
    expect(all.every((r) => isDueForRetry(r, none))).toBe(true);
  });
});
