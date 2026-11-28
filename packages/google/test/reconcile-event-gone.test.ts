import { describe, it, expect } from 'vitest';
import { reconcile } from '../src/reconcile.js';
import { eventIdFor } from '../src/event-ids.js';
import { GoogleApiError } from '../src/errors.js';
import {
  FakeGoogleClient, fakeUserRepo, fakeScheduledBlockStore, fakeSchedulingRepos, fakeTokenProvider,
  makeUser, makeSettings, makeTask, makeScheduledBlock,
} from './fakes.js';

/**
 * A row OUTSIDE drift's window (here: beyond a horizon that was shortened) whose event the user
 * deleted in Google. Drift never lists it, so when the engine reissues its key into the horizon
 * the PUT answers 404/410. It used to fail (updateFailed) on every cycle, forever; now the row is
 * replaced: deleted, and a fresh row is created and sent under its own new id.
 */
const NOW = Date.parse('2026-01-05T00:00:00.000Z');

function world() {
  const blocks = fakeScheduledBlockStore([makeScheduledBlock({
    id: 'far', engineKey: 'task:t1:0', googleEventId: 'g-far', googleCalendarId: 'cal-auto',
    startsAt: new Date('2026-02-01T09:00:00.000Z'), endsAt: new Date('2026-02-01T09:30:00.000Z'),
  })]);
  // Range-aware reads, like the real repository: drift reads only [now, horizon], so it never
  // sees the far row (the plain fake hands every row to every read).
  const all = blocks.listByUserInRange.bind(blocks);
  blocks.listByUserInRange = async (...args: Parameters<typeof all>) => {
    const [, start, end] = args as unknown as [string, Date, Date];
    return (await all()).filter((b) => b.startsAt < end && b.endsAt > start);
  };
  const client = new FakeGoogleClient();
  client.eventStore = { reserveDeletedIds: true, writeToDeleted: 'notFound' }; // g-far is not in Google
  const deps = {
    client, tokens: fakeTokenProvider(),
    users: fakeUserRepo([makeUser({ id: 'u1', autoScheduledCalendarId: 'cal-auto' })]),
    scheduledBlocks: blocks,
    schedulingRepos: fakeSchedulingRepos({ settings: makeSettings(), tasks: [makeTask({ id: 't1' })], blockStore: blocks }),
  };
  return { blocks, client, deps };
}

describe('reconcile: an update answered "event gone" replaces the row', () => {
  it('404: the row is replaced in the same cycle, sent under the new row\'s id; the next cycle is a no-op', async () => {
    const { blocks, client, deps } = world();

    const res = await reconcile(deps, 'u1', NOW);

    expect(res).toMatchObject({ created: 1, deleted: 1, updated: 0 });
    expect(res).not.toHaveProperty('updateFailed');
    const [row] = blocks.all();
    expect(blocks.all()).toHaveLength(1);
    expect(row).toMatchObject({ engineKey: 'task:t1:0', startsAt: new Date('2026-01-05T09:00:00.000Z'), googleEventId: eventIdFor('block', row!.id) });
    expect(row!.id).not.toBe('far');
    expect(client.liveEvents('cal-auto').map((e) => e.id)).toEqual([eventIdFor('block', row!.id)]);

    const next = await reconcile(deps, 'u1', NOW);
    expect(next).toMatchObject({ created: 0, updated: 0, deleted: 0, removed: 0 });
    expect(next).not.toHaveProperty('updateFailed');
  });

  it('410 too', async () => {
    const { blocks, client, deps } = world();
    client.eventStore = null; // scripted: the PUT answers 410
    client.onUpdateEvent = () => { throw new GoogleApiError(410, 'Resource has been deleted', 'deleted', 'global'); };
    expect(await reconcile(deps, 'u1', NOW)).toMatchObject({ created: 1, deleted: 1 });
    expect(blocks.all().map((b) => b.id)).not.toContain('far');
  });

  it('any other answer about the event stays an isolated updateFailed (the row is kept)', async () => {
    const { blocks, client, deps } = world();
    client.eventStore = null;
    client.onUpdateEvent = () => { throw new GoogleApiError(403, 'forbidden'); };
    expect(await reconcile(deps, 'u1', NOW)).toMatchObject({ created: 0, deleted: 0, updateFailed: 1 });
    expect(blocks.all().map((b) => b.id)).toEqual(['far']);
  });
});
