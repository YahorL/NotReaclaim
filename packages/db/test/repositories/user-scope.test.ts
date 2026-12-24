/**
 * Every read that lists one user's rows returns that user's only. Two users hold the same data,
 * down to the Google ids, so a read that drops its `userId` filter returns the other user's row
 * too. A new listing read gets a line in `lists`.
 */
import { describe, it, expect } from 'vitest';
import { prisma } from '../../src/client.js';
import { createUserRepository } from '../../src/repositories/user-repository.js';
import { createCalendarEventRepository } from '../../src/repositories/calendar-event-repository.js';
import { createCategoryRepository } from '../../src/repositories/category-repository.js';
import { createHabitRepository } from '../../src/repositories/habit-repository.js';
import { createNotHereSlotRepository } from '../../src/repositories/not-here-slot-repository.js';
import { createOAuthRepository } from '../../src/repositories/oauth-repository.js';
import { createPendingGoogleDeleteRepository } from '../../src/repositories/pending-google-delete-repository.js';
import { createScheduledBlockRepository } from '../../src/repositories/scheduled-block-repository.js';
import { createTaskRepository } from '../../src/repositories/task-repository.js';

const users = createUserRepository(prisma);
const events = createCalendarEventRepository(prisma);
const categories = createCategoryRepository(prisma);
const habits = createHabitRepository(prisma);
const notHere = createNotHereSlotRepository(prisma);
const oauth = createOAuthRepository(prisma);
const pendingDeletes = createPendingGoogleDeleteRepository(prisma);
const blocks = createScheduledBlockRepository(prisma);
const tasks = createTaskRepository(prisma);

const NOW = new Date('2026-01-01T08:00:00.000Z');
const span = { startsAt: new Date('2026-01-01T10:00:00.000Z'), endsAt: new Date('2026-01-01T11:00:00.000Z') };
const DAY = [new Date('2026-01-01T00:00:00.000Z'), new Date('2026-01-02T00:00:00.000Z')] as const;
const LATER = new Date('2026-02-01T00:00:00.000Z');

/** One user with one row in everything that is listed per user. */
async function seedUser(name: string): Promise<string> {
  const { id } = await users.create({ email: `${name}@example.com` });
  await categories.create(id, { name: 'Errands', windows: [] });
  await habits.create(id, { title: 'Walk', priority: 2, chunkMs: 1_800_000, perPeriod: 3, eligibleDays: [1, 2, 3] });
  const task = await tasks.create(id, { title: 'T', priority: 1, durationMs: 3_600_000, minChunkMs: 900_000, maxChunkMs: 1_800_000 });
  await tasks.update(id, task.id, { status: 'completed', completedAt: NOW });
  await blocks.create(id, { taskId: task.id, habitId: null, title: 'T', ...span });
  await events.create(id, { title: 'Dentist', ...span });
  await notHere.create(id, { taskId: task.id, ...span }, { now: NOW });
  await pendingDeletes.enqueue(id, [{ calendarId: 'cal', eventId: 'e1' }], { now: NOW });
  await oauth.createAuthCode({
    codeHash: `code-${name}`, userId: id, clientId: 'client', clientName: 'Claude', codeChallenge: 'c',
    redirectUri: 'https://client.example.test/cb', resource: 'https://mcp.example.test/mcp', expiresAt: LATER,
  });
  const redeemed = await oauth.redeemAuthCode(`code-${name}`, NOW);
  if (redeemed.kind !== 'ok') throw new Error('setup: redeem failed');
  await oauth.createGrant({
    userId: id, clientId: 'client', clientName: 'Claude', authCodeId: redeemed.code.id,
    access: { tokenHash: `at-${name}`, expiresAt: LATER, resource: 'https://mcp.example.test/mcp' },
    refresh: { tokenHash: `rt-${name}`, expiresAt: LATER },
  });
  return id;
}

const lists: Array<[string, (userId: string) => Promise<Array<{ userId: string }>>]> = [
  ['categories.listByUser', (u) => categories.listByUser(u)],
  ['habits.listByUser', (u) => habits.listByUser(u)],
  ['tasks.listByUser', (u) => tasks.listByUser(u)],
  ['tasks.listByUser with a status', (u) => tasks.listByUser(u, { status: 'completed' })],
  ['scheduledBlocks.listByUserInRange', (u) => blocks.listByUserInRange(u, ...DAY)],
  ['calendarEvents.listByUserInRange', (u) => events.listByUserInRange(u, ...DAY)],
  ['notHere.listLive', (u) => notHere.listLive(u, NOW)],
  ['oauth.listActiveGrants', (u) => oauth.listActiveGrants(u, NOW)],
  ['pendingGoogleDeletes.listOldest', (u) => pendingDeletes.listOldest(u, 10)],
  ['pendingGoogleDeletes.listToTry', (u) => pendingDeletes.listToTry(u, 10)],
  ['pendingGoogleDeletes.listToTry with a back-off', (u) => pendingDeletes.listToTry(u, 10, { now: LATER, waitMs: [1000] })],
  ['pendingGoogleDeletes.takeOlderThan', (u) => pendingDeletes.takeOlderThan(u, LATER)],
];

describe('listing reads return the given user\'s rows only', () => {
  it.each(lists)('%s', async (_name, list) => {
    const a = await seedUser('a');
    const b = await seedUser('b');
    expect((await list(a)).map((r) => r.userId)).toEqual([a]);
    expect((await list(b)).map((r) => r.userId)).toEqual([b]);
  });

  it('pendingGoogleDeletes.pendingEventIds', async () => {
    const a = await seedUser('a');
    const b = await users.create({ email: 'b@example.com' });
    expect(await pendingDeletes.pendingEventIds(a, 'cal', ['e1'])).toEqual(new Set(['e1']));
    expect(await pendingDeletes.pendingEventIds(b.id, 'cal', ['e1'])).toEqual(new Set());
  });

  it('tasks.listCompletedIdsBefore and purgeCompletedBefore (which deletes what it matches)', async () => {
    const a = await seedUser('a');
    const b = await seedUser('b');
    const [mine] = await tasks.listByUser(a);
    expect(await tasks.listCompletedIdsBefore(a, LATER)).toEqual([mine!.id]);
    expect(await tasks.purgeCompletedBefore(a, LATER)).toBe(1);
    expect(await tasks.listByUser(a)).toEqual([]);
    expect(await tasks.listByUser(b)).toHaveLength(1);
  });
});
