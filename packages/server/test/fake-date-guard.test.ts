/**
 * The fakes refuse the dates the real repositories refuse (fakes.ts, assertStorableDate; the bounds
 * are pinned against Postgres by packages/db/test/repositories/date-range.test.ts). Without this
 * guard POST /schedule/:id/stop read up to `new Date(8.64e15)` and passed this suite while every
 * Stop answered 500 in production.
 */
import { describe, it, expect } from 'vitest';
import { fakeScheduledBlockRepo, fakeCalendarEventRepo, fakeTaskRepo } from './fakes.js';

const END_OF_TIME = new Date('9999-12-31T23:59:59.999Z');
const MIN = new Date('0000-01-01T00:00:00.000Z');

describe('fake repositories: the real database\'s DateTime range', () => {
  it('range reads take 0000-01-01..9999-12-31T23:59:59.999Z and refuse beyond, new Date(8.64e15) and an Invalid Date', async () => {
    for (const repo of [fakeScheduledBlockRepo(), fakeCalendarEventRepo()]) {
      await expect(repo.listByUserInRange('u1', MIN, END_OF_TIME)).resolves.toEqual([]);
      await expect(repo.listByUserInRange('u1', new Date(0), new Date(END_OF_TIME.getTime() + 1))).rejects.toThrow(/outside the DateTime range/);
      await expect(repo.listByUserInRange('u1', new Date(0), new Date(8.64e15))).rejects.toThrow(/outside the DateTime range/);
      await expect(repo.listByUserInRange('u1', new Date(MIN.getTime() - 1), END_OF_TIME)).rejects.toThrow(/outside the DateTime range/);
      await expect(repo.listByUserInRange('u1', new Date(0), new Date(Number.NaN))).rejects.toThrow(/Invalid Date/);
    }
  });

  it('writes refuse an out-of-range date field', async () => {
    const tasks = fakeTaskRepo();
    const t = await tasks.create('u1', { title: 'T', priority: 1, durationMs: 1, minChunkMs: 1, maxChunkMs: 1 });
    await expect(tasks.update('u1', t.id, { pausedUntil: END_OF_TIME })).resolves.toMatchObject({ pausedUntil: END_OF_TIME });
    await expect(tasks.update('u1', t.id, { pausedUntil: new Date(8.64e15) })).rejects.toThrow(/tasks\.update\.pausedUntil/);
    const blocks = fakeScheduledBlockRepo();
    await expect(blocks.create('u1', {
      taskId: t.id, habitId: null, title: 'B', startsAt: new Date(0), endsAt: new Date(8.64e15),
    })).rejects.toThrow(/scheduledBlocks\.create\.endsAt/);
  });
});
