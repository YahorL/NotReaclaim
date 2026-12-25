import { describe, it, expect } from 'vitest';
import { detectDrift } from '../src/detect-drift.js';
import { FakeGoogleClient, fakeScheduledBlockStore, makeScheduledBlock } from './fakes.js';

const NOW = Date.parse('2026-01-05T00:00:00.000Z');
const HORIZON_END = NOW + 24 * 60 * 60 * 1000;

const gEvent = (id: string, start: string, end: string, status = 'confirmed', updated?: string) => ({
  id, status, summary: id, start: { dateTime: start }, end: { dateTime: end }, updated,
});

describe('detectDrift', () => {
  it('pins a block when the user moved its Google event', async () => {
    const store = fakeScheduledBlockStore([
      makeScheduledBlock({ id: 'b1', googleEventId: 'g1', engineKey: 'task:t:0',
        startsAt: new Date('2026-01-05T09:00:00.000Z'), endsAt: new Date('2026-01-05T09:30:00.000Z') }),
    ]);
    const client = new FakeGoogleClient();
    client.listQueue = [{ events: [gEvent('g1', '2026-01-05T11:00:00.000Z', '2026-01-05T11:30:00.000Z')] }];

    const result = await detectDrift({ client, scheduledBlocks: store }, 'u1', 'cal-auto', 'access', NOW, HORIZON_END);

    expect(result).toMatchObject({ pinned: 1, removed: 0 });
    const b = store.all()[0]!;
    expect(b.pinned).toBe(true);
    expect(b.startsAt.toISOString()).toBe('2026-01-05T11:00:00.000Z');
    expect(b.engineKey).toBeNull();
  });

  it('removes a block when its Google event is gone', async () => {
    const store = fakeScheduledBlockStore([
      makeScheduledBlock({ id: 'b1', googleEventId: 'g1', engineKey: 'task:t:0' }),
    ]);
    const client = new FakeGoogleClient();
    client.listQueue = [{ events: [] }];

    const result = await detectDrift({ client, scheduledBlocks: store }, 'u1', 'cal-auto', 'access', NOW, HORIZON_END);

    expect(result).toMatchObject({ pinned: 0, removed: 1 });
    expect(store.all()).toHaveLength(0);
  });

  it('leaves an unchanged block alone', async () => {
    const store = fakeScheduledBlockStore([
      makeScheduledBlock({ id: 'b1', googleEventId: 'g1', engineKey: 'task:t:0',
        startsAt: new Date('2026-01-05T09:00:00.000Z'), endsAt: new Date('2026-01-05T09:30:00.000Z') }),
    ]);
    const client = new FakeGoogleClient();
    client.listQueue = [{ events: [gEvent('g1', '2026-01-05T09:00:00.000Z', '2026-01-05T09:30:00.000Z')] }];

    const result = await detectDrift({ client, scheduledBlocks: store }, 'u1', 'cal-auto', 'access', NOW, HORIZON_END);

    expect(result).toMatchObject({ pinned: 0, removed: 0 });
    expect(store.all()[0]!.pinned).toBe(false);
  });

  // Google keeps whole seconds, so a row with a fraction of one is up to 999 ms from its own event.
  // From a whole second on it is an edit (sameEventTimes).
  it.each([
    ['the start only, by 1 s', '09:00:00.000', '09:30:00.000', '09:00:01', '09:30:00', 1],
    ['the start only, 1 s earlier', '09:00:00.000', '09:30:00.000', '08:59:59', '09:30:00', 1],
    ['the end only, by 1 s', '09:00:00.000', '09:30:00.000', '09:00:00', '09:30:01', 1],
    ['the end only, 1 s earlier', '09:00:00.000', '09:30:00.000', '09:00:00', '09:29:59', 1],
    ['the start, by 999 ms', '09:00:00.999', '09:30:00.000', '09:00:00', '09:30:00', 0],
    ['the end, by 999 ms', '09:00:00.000', '09:30:00.999', '09:00:00', '09:30:00', 0],
  ])('an event that differs at %s: pulled in from a whole second on', async (_label, rowStart, rowEnd, start, end, pinned) => {
    const day = (t: string) => `2026-01-05T${t}`;
    const store = fakeScheduledBlockStore([
      makeScheduledBlock({ id: 'b1', googleEventId: 'g1', engineKey: 'task:t:0', startsAt: new Date(day(`${rowStart}Z`)), endsAt: new Date(day(`${rowEnd}Z`)) }),
    ]);
    const client = new FakeGoogleClient();
    client.listQueue = [{ events: [gEvent('g1', day(`${start}Z`), day(`${end}Z`))] }];

    const result = await detectDrift({ client, scheduledBlocks: store }, 'u1', 'cal-auto', 'access', NOW, HORIZON_END);

    expect(result).toMatchObject({ pinned, removed: 0 });
    expect(store.all()[0]).toMatchObject(pinned
      ? { pinned: true, startsAt: new Date(day(`${start}Z`)), endsAt: new Date(day(`${end}Z`)) }
      : { pinned: false, startsAt: new Date(day(`${rowStart}Z`)), endsAt: new Date(day(`${rowEnd}Z`)) });
  });

  it('removes a block when its Google event is cancelled', async () => {
    const store = fakeScheduledBlockStore([
      makeScheduledBlock({ id: 'b1', googleEventId: 'g1', engineKey: 'task:t:0' }),
    ]);
    const client = new FakeGoogleClient();
    client.listQueue = [{ events: [gEvent('g1', '2026-01-05T09:00:00.000Z', '2026-01-05T09:30:00.000Z', 'cancelled')] }];

    const result = await detectDrift({ client, scheduledBlocks: store }, 'u1', 'cal-auto', 'access', NOW, HORIZON_END);

    expect(result).toMatchObject({ pinned: 0, removed: 1 });
    expect(store.all()).toHaveLength(0);
  });

  it('skips all-day events (no dateTime) without pinning', async () => {
    const store = fakeScheduledBlockStore([
      makeScheduledBlock({ id: 'b1', googleEventId: 'g1', engineKey: 'task:t:0',
        startsAt: new Date('2026-01-05T09:00:00.000Z'), endsAt: new Date('2026-01-05T09:30:00.000Z') }),
    ]);
    const client = new FakeGoogleClient();
    client.listQueue = [{ events: [{ id: 'g1', status: 'confirmed', summary: 'all day', start: { date: '2026-01-05' }, end: { date: '2026-01-06' } }] }];

    const result = await detectDrift({ client, scheduledBlocks: store }, 'u1', 'cal-auto', 'access', NOW, HORIZON_END);

    expect(result).toMatchObject({ pinned: 0, removed: 0 });
    expect(store.all()[0]!.pinned).toBe(false);
  });

  it('skips a repeated event id whose LAST copy is all-day, even if an earlier copy is timed', async () => {
    // The listing can carry the same id twice; the last copy wins (as for cancellation).
    // An all-day last copy has no timed span to compare, so the earlier timed copy must
    // not be used to move and pin the block.
    const store = fakeScheduledBlockStore([
      makeScheduledBlock({ id: 'b1', googleEventId: 'g1', engineKey: 'task:t:0',
        startsAt: new Date('2026-01-05T10:00:00.000Z'), endsAt: new Date('2026-01-05T11:00:00.000Z') }),
    ]);
    const client = new FakeGoogleClient();
    client.listQueue = [{ events: [
      gEvent('g1', '2026-01-05T12:00:00.000Z', '2026-01-05T13:00:00.000Z'),
      { id: 'g1', status: 'confirmed', summary: 'all day', start: { date: '2026-01-05' }, end: { date: '2026-01-06' } },
    ] }];

    const result = await detectDrift({ client, scheduledBlocks: store }, 'u1', 'cal-auto', 'access', NOW, HORIZON_END);

    expect(result).toMatchObject({ pinned: 0, removed: 0 });
    const b = store.all()[0]!;
    expect(b.pinned).toBe(false);
    expect(b.startsAt.toISOString()).toBe('2026-01-05T10:00:00.000Z');
    expect(b.engineKey).toBe('task:t:0');
  });

  it('pins from a repeated event id whose LAST copy is timed, even if an earlier copy is all-day', async () => {
    const store = fakeScheduledBlockStore([
      makeScheduledBlock({ id: 'b1', googleEventId: 'g1', engineKey: 'task:t:0',
        startsAt: new Date('2026-01-05T10:00:00.000Z'), endsAt: new Date('2026-01-05T11:00:00.000Z') }),
    ]);
    const client = new FakeGoogleClient();
    client.listQueue = [{ events: [
      { id: 'g1', status: 'confirmed', summary: 'all day', start: { date: '2026-01-05' }, end: { date: '2026-01-06' } },
      gEvent('g1', '2026-01-05T12:00:00.000Z', '2026-01-05T13:00:00.000Z'),
    ] }];

    const result = await detectDrift({ client, scheduledBlocks: store }, 'u1', 'cal-auto', 'access', NOW, HORIZON_END);

    expect(result).toMatchObject({ pinned: 1, removed: 0 });
    const b = store.all()[0]!;
    expect(b.pinned).toBe(true);
    expect(b.startsAt.toISOString()).toBe('2026-01-05T12:00:00.000Z');
    expect(b.endsAt.toISOString()).toBe('2026-01-05T13:00:00.000Z');
    expect(b.engineKey).toBeNull();
  });

  it('reports what Google currently holds so the caller can push app-side changes', async () => {
    const store = fakeScheduledBlockStore([]);
    const client = new FakeGoogleClient();
    client.listQueue = [{ events: [gEvent('g1', '2026-01-05T09:00:00.000Z', '2026-01-05T09:30:00.000Z')] }];

    const result = await detectDrift({ client, scheduledBlocks: store }, 'u1', 'cal-auto', 'access', NOW, HORIZON_END);

    expect(result.observed.get('g1')).toEqual({
      start: Date.parse('2026-01-05T09:00:00.000Z'),
      end: Date.parse('2026-01-05T09:30:00.000Z'),
      title: 'g1',
      updatedAt: undefined,
    });
  });

  it("carries Google's edit stamp into the snapshot so the pinned pass can arbitrate titles", async () => {
    const store = fakeScheduledBlockStore([]);
    const client = new FakeGoogleClient();
    client.listQueue = [{
      events: [gEvent('g1', '2026-01-05T09:00:00.000Z', '2026-01-05T09:30:00.000Z', 'confirmed', '2026-01-05T08:30:00.000Z')],
    }];

    const result = await detectDrift({ client, scheduledBlocks: store }, 'u1', 'cal-auto', 'access', NOW, HORIZON_END);

    expect(result.observed.get('g1')!.updatedAt).toBe(Date.parse('2026-01-05T08:30:00.000Z'));
  });

  it('does not revert a PINNED block whose app-side move is newer than the Google event', async () => {
    // App-wins for pinned rows: the user dragged the block in the planner at 12:00,
    // Google still holds the pre-drag 09:00 slot. Reverting here would undo the drag.
    const store = fakeScheduledBlockStore([
      makeScheduledBlock({ id: 'b1', googleEventId: 'g1', engineKey: null, pinned: true,
        startsAt: new Date('2026-01-05T11:00:00.000Z'), endsAt: new Date('2026-01-05T11:30:00.000Z'),
        updatedAt: new Date('2026-01-05T00:00:00.000Z') }),
    ]);
    const client = new FakeGoogleClient();
    client.listQueue = [{ events: [gEvent('g1', '2026-01-05T09:00:00.000Z', '2026-01-05T09:30:00.000Z', 'confirmed', '2026-01-04T00:00:00.000Z')] }];

    const result = await detectDrift({ client, scheduledBlocks: store }, 'u1', 'cal-auto', 'access', NOW, HORIZON_END);

    expect(result).toMatchObject({ pinned: 0, removed: 0 });
    expect(store.all()[0]!.startsAt.toISOString()).toBe('2026-01-05T11:00:00.000Z');
  });

  it('an UN-pinned Started block is arbitrated like a pinned one (decision 2026-11-30): a newer app-side copy is not reverted, a newer Google edit still wins', async () => {
    const row = (updatedAt: string) => makeScheduledBlock({ id: 'b1', googleEventId: 'g1', engineKey: 'task:t:0', pinned: false,
      startedAt: new Date('2026-01-04T23:00:00.000Z'),
      startsAt: new Date('2026-01-05T11:00:00.000Z'), endsAt: new Date('2026-01-05T11:30:00.000Z'), updatedAt: new Date(updatedAt) });
    const google = [gEvent('g1', '2026-01-05T09:00:00.000Z', '2026-01-05T09:30:00.000Z', 'confirmed', '2026-01-04T12:00:00.000Z')];

    const appNewer = fakeScheduledBlockStore([row('2026-01-05T00:00:00.000Z')]);
    const c1 = new FakeGoogleClient();
    c1.listQueue = [{ events: google }];
    expect(await detectDrift({ client: c1, scheduledBlocks: appNewer }, 'u1', 'cal-auto', 'access', NOW, HORIZON_END)).toMatchObject({ pinned: 0, removed: 0 });
    expect(appNewer.all()[0]!.startsAt.toISOString()).toBe('2026-01-05T11:00:00.000Z');

    const googleNewer = fakeScheduledBlockStore([row('2026-01-04T00:00:00.000Z')]);
    const c2 = new FakeGoogleClient();
    c2.listQueue = [{ events: google }];
    expect(await detectDrift({ client: c2, scheduledBlocks: googleNewer }, 'u1', 'cal-auto', 'access', NOW, HORIZON_END)).toMatchObject({ pinned: 1 });
    expect(googleNewer.all()[0]!.startsAt.toISOString()).toBe('2026-01-05T09:00:00.000Z');
  });

  it('a Google edit that gives a stopped block a later end puts it back to work; one that does not leaves it stopped', async () => {
    const stoppedAt = new Date('2026-01-05T09:05:00.000Z');
    const run = async (end: string) => {
      const store = fakeScheduledBlockStore([makeScheduledBlock({ id: 'b1', googleEventId: 'g1', engineKey: null, pinned: true,
        startedAt: new Date('2026-01-05T09:00:00.000Z'), stoppedAt,
        startsAt: new Date('2026-01-05T09:00:00.000Z'), endsAt: new Date('2026-01-05T09:15:00.000Z'), updatedAt: new Date('2026-01-05T09:05:00.000Z') })]);
      const client = new FakeGoogleClient();
      client.listQueue = [{ events: [gEvent('g1', '2026-01-05T09:00:00.000Z', end, 'confirmed', '2026-01-05T09:06:00.000Z')] }];
      expect(await detectDrift({ client, scheduledBlocks: store }, 'u1', 'cal-auto', 'access', NOW, HORIZON_END)).toMatchObject({ pinned: 1 });
      return store.all()[0]!;
    };
    expect(await run('2026-01-05T09:45:00.000Z')).toMatchObject({ endsAt: new Date('2026-01-05T09:45:00.000Z'), stoppedAt: null });
    expect(await run('2026-01-05T09:10:00.000Z')).toMatchObject({ endsAt: new Date('2026-01-05T09:10:00.000Z'), stoppedAt });
  });

  it('still pulls a PINNED block when the Google event was edited more recently', async () => {
    const store = fakeScheduledBlockStore([
      makeScheduledBlock({ id: 'b1', googleEventId: 'g1', engineKey: null, pinned: true,
        startsAt: new Date('2026-01-05T11:00:00.000Z'), endsAt: new Date('2026-01-05T11:30:00.000Z'),
        updatedAt: new Date('2026-01-04T00:00:00.000Z') }),
    ]);
    const client = new FakeGoogleClient();
    client.listQueue = [{ events: [gEvent('g1', '2026-01-05T09:00:00.000Z', '2026-01-05T09:30:00.000Z', 'confirmed', '2026-01-04T12:00:00.000Z')] }];

    const result = await detectDrift({ client, scheduledBlocks: store }, 'u1', 'cal-auto', 'access', NOW, HORIZON_END);

    expect(result).toMatchObject({ pinned: 1, removed: 0 });
    expect(store.all()[0]!.startsAt.toISOString()).toBe('2026-01-05T09:00:00.000Z');
  });

  it('keeps the app copy of a pinned block when both edit stamps are equal (Google must be strictly newer); an engine-owned one still follows Google', async () => {
    const STAMP = '2026-01-04T12:00:00.000Z';
    const run = async (pinned: boolean) => {
      const store = fakeScheduledBlockStore([
        makeScheduledBlock({ id: 'b1', googleEventId: 'g1', engineKey: pinned ? null : 'task:t:0', pinned,
          startsAt: new Date('2026-01-05T11:00:00.000Z'), endsAt: new Date('2026-01-05T11:30:00.000Z'), updatedAt: new Date(STAMP) }),
      ]);
      const client = new FakeGoogleClient();
      client.listQueue = [{ events: [gEvent('g1', '2026-01-05T09:00:00.000Z', '2026-01-05T09:30:00.000Z', 'confirmed', STAMP)] }];
      const result = await detectDrift({ client, scheduledBlocks: store }, 'u1', 'cal-auto', 'access', NOW, HORIZON_END);
      return { moved: result.pinned, startsAt: store.all()[0]!.startsAt.toISOString() };
    };

    expect(await run(true)).toEqual({ moved: 0, startsAt: '2026-01-05T11:00:00.000Z' });
    expect(await run(false)).toEqual({ moved: 1, startsAt: '2026-01-05T09:00:00.000Z' });
  });

  it('keeps the app copy of a pinned block when Google reports no edit timestamp', async () => {
    const store = fakeScheduledBlockStore([
      makeScheduledBlock({ id: 'b1', googleEventId: 'g1', engineKey: null, pinned: true,
        startsAt: new Date('2026-01-05T11:00:00.000Z'), endsAt: new Date('2026-01-05T11:30:00.000Z') }),
    ]);
    const client = new FakeGoogleClient();
    client.listQueue = [{ events: [gEvent('g1', '2026-01-05T09:00:00.000Z', '2026-01-05T09:30:00.000Z')] }];

    const result = await detectDrift({ client, scheduledBlocks: store }, 'u1', 'cal-auto', 'access', NOW, HORIZON_END);

    expect(result).toMatchObject({ pinned: 0, removed: 0 });
    expect(store.all()[0]!.startsAt.toISOString()).toBe('2026-01-05T11:00:00.000Z');
  });

  it('follows nextPageToken so blocks on later pages are neither deleted nor missed', async () => {
    // Google caps a listing page at 250 events. Reading only page 1 made every block
    // beyond it look deleted — and pinned rows now carry googleEventIds, so that is
    // user data loss, not just a churned auto-placement.
    const store = fakeScheduledBlockStore([
      makeScheduledBlock({ id: 'b1', googleEventId: 'g1', engineKey: 'task:t:0',
        startsAt: new Date('2026-01-05T09:00:00.000Z'), endsAt: new Date('2026-01-05T09:30:00.000Z') }),
      makeScheduledBlock({ id: 'b2', googleEventId: 'g2', engineKey: 'task:t:1',
        startsAt: new Date('2026-01-05T13:00:00.000Z'), endsAt: new Date('2026-01-05T13:30:00.000Z') }),
    ]);
    const client = new FakeGoogleClient();
    client.listQueue = [
      { events: [gEvent('g1', '2026-01-05T09:00:00.000Z', '2026-01-05T09:30:00.000Z')], nextPageToken: 'p2' },
      { events: [gEvent('g2', '2026-01-05T13:00:00.000Z', '2026-01-05T13:30:00.000Z')] },
    ];

    const result = await detectDrift({ client, scheduledBlocks: store }, 'u1', 'cal-auto', 'access', NOW, HORIZON_END);

    expect(result).toMatchObject({ pinned: 0, removed: 0 });
    expect(store.all().map((b) => b.id)).toEqual(['b1', 'b2']);
    expect(client.listCalls).toHaveLength(2);
    expect(client.listCalls[1]!.pageToken).toBe('p2');
    expect(result.observed.has('g2')).toBe(true);
  });

  it('skips blocks without a googleEventId', async () => {
    const store = fakeScheduledBlockStore([
      makeScheduledBlock({ id: 'b1', googleEventId: null, engineKey: 'task:t:0' }),
    ]);
    const client = new FakeGoogleClient();
    client.listQueue = [{ events: [] }];

    const result = await detectDrift({ client, scheduledBlocks: store }, 'u1', 'cal-auto', 'access', NOW, HORIZON_END);

    expect(result).toMatchObject({ pinned: 0, removed: 0 });
    expect(store.all()).toHaveLength(1);
  });
});
