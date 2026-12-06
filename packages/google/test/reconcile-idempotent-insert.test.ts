import { describe, it, expect } from 'vitest';
import { reconcile } from '../src/reconcile.js';
import { eventIdFor } from '../src/event-ids.js';
import { GoogleApiError } from '../src/errors.js';
import {
  FakeGoogleClient, fakeUserRepo, fakeScheduledBlockStore, fakeSchedulingRepos, fakeTokenProvider,
  makeUser, makeSettings, makeTask, makeScheduledBlock,
} from './fakes.js';

/**
 * Every block insert carries an id derived from its row (eventIdFor), so an insert whose
 * outcome was lost — the id write after it failed, or the process died in between — is repeated
 * as the SAME event next cycle (409 → adopted), never as a second one. Google is the fake's
 * store mode here: it lists what it holds, so drift sees exactly the events that exist.
 */
const NOW = Date.parse('2026-01-05T00:00:00.000Z'); // Monday; the engine places t1 at 09:00–09:30

function world(
  seed: Parameters<typeof fakeScheduledBlockStore>[0], store: Partial<NonNullable<FakeGoogleClient['eventStore']>> = {},
  blockOpts: Parameters<typeof fakeScheduledBlockStore>[1] = {},
) {
  const blocks = fakeScheduledBlockStore(seed, blockOpts);
  const client = new FakeGoogleClient();
  client.eventStore = { reserveDeletedIds: false, writeToDeleted: 'notFound', ...store };
  const deps = {
    client,
    tokens: fakeTokenProvider(),
    users: fakeUserRepo([makeUser({ id: 'u1', autoScheduledCalendarId: 'cal-auto' })]),
    scheduledBlocks: blocks,
    schedulingRepos: fakeSchedulingRepos({ settings: makeSettings(), tasks: [makeTask({ id: 't1' })], blockStore: blocks }),
  };
  /**
   * The next DB write that stores an event id (an update, or a create carrying one) fails like a
   * reset connection — the process "dies" between Google's insert and the id write.
   */
  const failNextIdWrite = () => {
    const update = blocks.update.bind(blocks);
    const create = blocks.create.bind(blocks);
    const restore = () => { blocks.update = update; blocks.create = create; };
    const reset = () => Object.assign(new Error('Connection reset'), { code: 'P1017' });
    blocks.update = async (userId, id, data) => {
      if (data.googleEventId) { restore(); throw reset(); }
      return update(userId, id, data);
    };
    blocks.create = async (userId, data) => {
      if (data.googleEventId) { restore(); throw reset(); }
      return create(userId, data);
    };
  };
  return { blocks, client, deps, failNextIdWrite };
}

const at = (hhmm: string) => new Date(`2026-01-05T${hhmm}:00.000Z`);

describe('reconcile: a lost id write never duplicates the event', () => {
  it.each([
    ['an unchanged never-mirrored engine row (attach)', makeScheduledBlock({ id: 'b1', engineKey: 'task:t1:0', startsAt: at('09:00'), endsAt: at('09:30') })],
    ['a never-mirrored engine row the engine moves (attach with the move)', makeScheduledBlock({ id: 'b1', engineKey: 'task:t1:0', startsAt: at('13:00'), endsAt: at('13:30') })],
    ['a never-mirrored pinned row (pinned pass)', makeScheduledBlock({ id: 'b1', pinned: true, startsAt: at('13:00'), endsAt: at('13:30') })],
  ])('%s: the insert lands, its id write fails, the next cycle adopts it — one event, under the row\'s own id', async (_name, row) => {
    const { blocks, client, deps, failNextIdWrite } = world([row]);
    failNextIdWrite();
    // The diff loop aborts on it; the pinned pass counts it as a failed row.
    await reconcile(deps, 'u1', NOW).catch((err: Error) => expect(err.message).toBe('Connection reset'));
    expect(client.liveEvents('cal-auto')).toHaveLength(1);
    expect(blocks.all()[0]!.googleEventId).toBeNull();

    await reconcile(deps, 'u1', NOW);

    const events = client.liveEvents('cal-auto');
    expect(events.map((e) => e.id)).toEqual([eventIdFor('block', 'b1')]);
    expect(blocks.all().map((b) => [b.id, b.googleEventId, b.googleCalendarId])).toEqual([['b1', eventIdFor('block', 'b1'), 'cal-auto']]);
    // And a third cycle changes nothing.
    const inserts = client.insertedEvents.length;
    await reconcile(deps, 'u1', NOW);
    expect(client.insertedEvents).toHaveLength(inserts);
    expect(client.liveEvents('cal-auto')).toHaveLength(1);
  });

  it('a NEW block (the create branch): its row is saved first, so a lost id write is adopted next cycle — one event', async () => {
    const { blocks, client, deps, failNextIdWrite } = world([]);
    failNextIdWrite();
    await expect(reconcile(deps, 'u1', NOW)).rejects.toThrow('Connection reset');
    expect(client.liveEvents('cal-auto')).toHaveLength(1);

    await reconcile(deps, 'u1', NOW);

    const [row] = blocks.all();
    expect(blocks.all()).toHaveLength(1);
    expect(client.liveEvents('cal-auto').map((e) => e.id)).toEqual([eventIdFor('block', row!.id)]);
    expect(row!.googleEventId).toBe(eventIdFor('block', row!.id));
  });

  it('a NEW block while Google refuses inserts: the row is saved at once (app first), unmirrored; the next cycle sends it', async () => {
    const { blocks, client, deps } = world([]);
    client.insertFailure = () => new GoogleApiError(503, 'backend error');

    expect(await reconcile(deps, 'u1', NOW)).toMatchObject({ created: 1, attachFailed: 1 });
    expect(blocks.all().map((b) => [b.engineKey, b.googleEventId])).toEqual([['task:t1:0', null]]);

    client.insertFailure = null;
    expect(await reconcile(deps, 'u1', NOW)).toMatchObject({ created: 0, attached: 1 });
    expect(client.liveEvents('cal-auto').map((e) => e.id)).toEqual([eventIdFor('block', blocks.all()[0]!.id)]);
  });

  describe('the user deleted the event in Google before the next cycle (Google behaviours the docs leave open)', () => {
    it.each([
      ['deleted ids are not reserved', { reserveDeletedIds: false }],
      ['reserved, a write un-cancels', { reserveDeletedIds: true, writeToDeleted: 'revives' as const }],
      ['reserved, a write answers 404', { reserveDeletedIds: true, writeToDeleted: 'notFound' as const }],
      ['reserved, a write answers 410', { reserveDeletedIds: true, writeToDeleted: 'gone' as const }],
    ])('%s: the next cycle ends with exactly one live event, whose id is stored', async (_name, behaviour) => {
      const row = makeScheduledBlock({ id: 'b1', engineKey: 'task:t1:0', startsAt: at('09:00'), endsAt: at('09:30') });
      const { blocks, client, deps, failNextIdWrite } = world([row], behaviour);
      failNextIdWrite();
      await expect(reconcile(deps, 'u1', NOW)).rejects.toThrow('Connection reset');
      await client.deleteEvent('at', 'cal-auto', eventIdFor('block', 'b1'));

      await reconcile(deps, 'u1', NOW);

      const live = client.liveEvents('cal-auto');
      expect(live).toHaveLength(1);
      expect(blocks.all().map((b) => b.googleEventId)).toEqual([live[0]!.id]);
    });

    it('reserved, and a write answers 200 but leaves it cancelled: the row stores the dead id; the next cycle\'s drift removes that row and the engine places the task again', async () => {
      const row = makeScheduledBlock({ id: 'b1', engineKey: 'task:t1:0', startsAt: at('09:00'), endsAt: at('09:30') });
      const { blocks, client, deps, failNextIdWrite } = world([row], { reserveDeletedIds: true, writeToDeleted: 'staysCancelled' });
      failNextIdWrite();
      await expect(reconcile(deps, 'u1', NOW)).rejects.toThrow('Connection reset');
      await client.deleteEvent('at', 'cal-auto', eventIdFor('block', 'b1'));

      await reconcile(deps, 'u1', NOW);
      expect(client.liveEvents('cal-auto')).toEqual([]); // "adopted" a cancelled event
      expect(blocks.all().map((b) => b.googleEventId)).toEqual([eventIdFor('block', 'b1')]);

      const healed = await reconcile(deps, 'u1', NOW);
      expect(healed.removed).toBe(1); // drift: the row's event is not listed
      const live = client.liveEvents('cal-auto');
      expect(live).toHaveLength(1);
      expect(blocks.all().map((b) => b.googleEventId)).toEqual([live[0]!.id]);
    });
  });
});

describe('reconcile: a row whose insert landed but was never adopted is removed WITH that event (Review A)', () => {
  it('the task is completed before the next cycle adopts the event: the sweep removes the derived event too — no orphan', async () => {
    const { blocks, client, deps, failNextIdWrite } = world([]);
    failNextIdWrite();
    await expect(reconcile(deps, 'u1', NOW)).rejects.toThrow('Connection reset');
    const [row] = blocks.all();
    expect(row!.googleEventId).toBeNull();
    expect(client.liveEvents('cal-auto').map((e) => e.id)).toEqual([eventIdFor('block', row!.id)]);

    // The task leaves the plan: its row is stale and swept.
    const res = await reconcile({ ...deps, schedulingRepos: fakeSchedulingRepos({ settings: makeSettings(), tasks: [], blockStore: blocks }) }, 'u1', NOW);

    expect(res).toMatchObject({ deleted: 1 });
    expect(blocks.all()).toEqual([]);
    expect(client.liveEvents('cal-auto')).toEqual([]);
  });

  it('a mirrored sibling keeps its own event: the derived id is the swept row\'s alone', async () => {
    const { blocks, client, deps, failNextIdWrite } = world([]);
    await reconcile(deps, 'u1', NOW); // t1 mirrored under its row's id
    const [kept] = blocks.all();
    const tasks2 = [makeTask({ id: 't1' }), makeTask({ id: 't2', dueBy: new Date('2026-01-05T17:00:00.000Z') })];
    failNextIdWrite();
    await expect(reconcile({ ...deps, schedulingRepos: fakeSchedulingRepos({ settings: makeSettings(), tasks: tasks2, blockStore: blocks }) }, 'u1', NOW)).rejects.toThrow('Connection reset');
    const lost = blocks.all().find((b) => b.id !== kept!.id)!;
    expect(lost.googleEventId).toBeNull();

    await reconcile(deps, 'u1', NOW); // t2 dropped again: its row swept

    expect(blocks.all().map((b) => b.id)).toEqual([kept!.id]);
    expect(client.liveEvents('cal-auto').map((e) => e.id)).toEqual([eventIdFor('block', kept!.id)]);
  });
});

describe('reconcile adopts a block\'s event with a PUT (G9)', () => {
  it('a field the user added in Google to the not-yet-adopted event is replaced by the app\'s copy', async () => {
    const row = makeScheduledBlock({ id: 'b1', engineKey: 'task:t1:0', startsAt: at('09:00'), endsAt: at('09:30') });
    const { client, deps, failNextIdWrite } = world([row]);
    failNextIdWrite();
    await expect(reconcile(deps, 'u1', NOW)).rejects.toThrow('Connection reset');
    client.editInGoogle('cal-auto', eventIdFor('block', 'b1'), { description: 'typed in Google' });

    await reconcile(deps, 'u1', NOW);

    expect(client.liveEvent('cal-auto', eventIdFor('block', 'b1'))!.extra).toEqual({});
  });
});

describe('reconcile: a legacy UN-pinned Started row running now gets its event in ONE insert (2026-12-05)', () => {
  // Left un-pinned by the old Unpin button and never sent: in automatic tracking it is both a
  // running frozen row (the attach pass) and a pinned row (isPinnedRow, the pinned pass). Each pass
  // used to send it: a second insert in the same apply, answered 409 and adopted with a PUT.
  it('one insert, no adopting PUT; the next cycle writes nothing', async () => {
    const legacy = makeScheduledBlock({
      id: 'legacy', taskId: 't1', pinned: false, startedAt: at('09:00'), startsAt: at('09:00'), endsAt: at('10:00'),
    });
    // Reads are copies, as off the wire: a row read before a write does not see it.
    const { blocks, client, deps } = world([legacy], {}, { snapshotReads: true });
    const calls = { insert: 0, update: 0 };
    const insert = client.insertEvent.bind(client);
    const update = client.updateEvent.bind(client);
    client.insertEvent = async (...args) => { calls.insert += 1; return insert(...args); };
    client.updateEvent = async (...args) => { calls.update += 1; return update(...args); };

    await reconcile(deps, 'u1', Date.parse('2026-01-05T09:20:00.000Z'));

    expect(calls).toEqual({ insert: 1, update: 0 });
    expect(blocks.all().find((b) => b.id === 'legacy')).toMatchObject({ googleEventId: eventIdFor('block', 'legacy'), googleCalendarId: 'cal-auto' });
    expect(client.liveEvents('cal-auto').map((e) => e.id)).toEqual([eventIdFor('block', 'legacy')]);
    await reconcile(deps, 'u1', Date.parse('2026-01-05T09:25:00.000Z'));
    expect(calls).toEqual({ insert: 1, update: 0 });
  });
});
