import { describe, it, expect } from 'vitest';
import { syncPrimaryCalendar } from '../src/sync.js';
import { GoogleTimeoutError } from '../src/errors.js';
import {
  FakeGoogleClient,
  fakeSyncStateRepo,
  fakeEventsRepo,
  fakeTokenProvider,
  makeSyncState,
  fakePendingDeleteRepo,
} from './fakes.js';

const timed = (id: string, start: string, end: string) => ({
  id, status: 'confirmed', summary: id, start: { dateTime: start }, end: { dateTime: end },
});
const allDay = (id: string, date: string) => ({
  id, status: 'confirmed', summary: id, start: { date }, end: { date },
});
const cancelled = (id: string) => ({ id, status: 'cancelled', summary: null, start: null, end: null });

function deps(
  client: FakeGoogleClient,
  state: ReturnType<typeof makeSyncState> | null = null,
  events = fakeEventsRepo(),
) {
  return {
    client,
    tokens: fakeTokenProvider(),
    syncState: fakeSyncStateRepo(state),
    events,
  };
}

describe('syncPrimaryCalendar', () => {
  it('full sync: upserts timed events, skips all-day, stores the sync token', async () => {
    const client = new FakeGoogleClient();
    client.listQueue = [{
      events: [timed('e1', '2026-01-05T09:00:00Z', '2026-01-05T10:00:00Z'), allDay('e2', '2026-01-06')],
      nextSyncToken: 'tok-next',
    }];
    const d = deps(client);
    const result = await syncPrimaryCalendar(d, 'u1', 1000);

    expect(result).toMatchObject({ upserted: 1, deleted: 0, fullResync: true });
    expect(d.events.upserted[0]).toEqual([{
      googleCalendarId: 'primary', googleEventId: 'e1', title: 'e1',
      startsAt: new Date('2026-01-05T09:00:00Z'), endsAt: new Date('2026-01-05T10:00:00Z'),
    }]);
    expect(d.syncState.upserts[0]).toMatchObject({ syncToken: 'tok-next', lastSyncedAt: new Date(1000) });
    expect(client.listCalls[0]!.syncToken).toBeUndefined();
    expect(client.listCalls[0]!.timeMin).toBeTruthy();
  });

  it('incremental sync: applies upserts and deletes cancelled events', async () => {
    const client = new FakeGoogleClient();
    client.listQueue = [{
      events: [timed('e1', '2026-01-05T09:00:00Z', '2026-01-05T10:00:00Z'), cancelled('e9')],
      nextSyncToken: 'tok-2',
    }];
    const d = deps(client, makeSyncState({ syncToken: 'tok-1' }));
    const result = await syncPrimaryCalendar(d, 'u1', 2000);

    expect(result).toMatchObject({ upserted: 1, deleted: 1, fullResync: false });
    expect(d.events.deleted[0]).toEqual(['e9']);
    expect(client.listCalls[0]!.syncToken).toBe('tok-1');
  });

  it('paginates across pages and keeps the final sync token', async () => {
    const client = new FakeGoogleClient();
    client.listQueue = [
      { events: [timed('e1', '2026-01-05T09:00:00Z', '2026-01-05T10:00:00Z')], nextPageToken: 'p2' },
      { events: [timed('e2', '2026-01-06T09:00:00Z', '2026-01-06T10:00:00Z')], nextSyncToken: 'tok-final' },
    ];
    const d = deps(client);
    const result = await syncPrimaryCalendar(d, 'u1', 3000);

    expect(result.upserted).toBe(2);
    expect(d.syncState.upserts[0]).toMatchObject({ syncToken: 'tok-final' });
    expect(client.listCalls).toHaveLength(2);
    expect(client.listCalls[1]!.pageToken).toBe('p2');
  });

  it('recovers from a 410 by doing a full resync', async () => {
    const client = new FakeGoogleClient();
    client.listQueue = [
      'GONE',
      { events: [timed('e1', '2026-01-05T09:00:00Z', '2026-01-05T10:00:00Z')], nextSyncToken: 'tok-fresh' },
    ];
    const d = deps(client, makeSyncState({ syncToken: 'stale' }));
    const result = await syncPrimaryCalendar(d, 'u1', 4000);

    expect(result).toMatchObject({ upserted: 1, fullResync: true });
    expect(client.listCalls[0]!.syncToken).toBe('stale');
    expect(client.listCalls[1]!.syncToken).toBeUndefined();
    expect(client.listCalls[1]!.timeMin).toBeTruthy();
    expect(d.syncState.upserts[0]).toMatchObject({ syncToken: 'tok-fresh' });
  });

  it('a timed-out listing fails the sync instead of being mistaken for a 410 (no full resync)', async () => {
    const client = new FakeGoogleClient();
    client.listEvents = async (args) => { client.listCalls.push(args); throw new GoogleTimeoutError(15_000); };
    const d = deps(client, makeSyncState({ syncToken: 'kept' }));
    await expect(syncPrimaryCalendar(d, 'u1', 4000)).rejects.toBeInstanceOf(GoogleTimeoutError);
    expect(client.listCalls).toHaveLength(1);
    expect(d.syncState.upserts).toEqual([]);
  });

  it('full resync purges the mirrored rows of the calendar before upserting', async () => {
    const client = new FakeGoogleClient();
    client.listQueue = [{ events: [timed('e1', '2026-01-05T09:00:00Z', '2026-01-05T10:00:00Z')], nextSyncToken: 'tok' }];
    const d = deps(client); // no prior syncToken -> full sync
    await syncPrimaryCalendar(d, 'u1', 1000);
    expect(d.events.clearedCalendars).toEqual(['primary']);
  });

  it('full resync keeps app-created events that were written back to Google', async () => {
    const client = new FakeGoogleClient();
    client.listQueue = [{
      events: [
        timed('g-app', '2026-01-05T09:00:00Z', '2026-01-05T09:30:00Z'), // our own event, mirrored back
        timed('g-other', '2026-01-05T11:00:00Z', '2026-01-05T12:00:00Z'),
      ],
      nextSyncToken: 'tok',
    }];
    const events = fakeEventsRepo([
      { googleCalendarId: 'primary', googleEventId: 'g-app', title: 'Standup', source: 'app',
        startsAt: new Date('2026-01-05T09:00:00Z'), endsAt: new Date('2026-01-05T09:30:00Z') },
      { googleCalendarId: 'primary', googleEventId: 'g-stale', title: 'Stale mirror', source: 'google',
        startsAt: new Date('2026-01-04T09:00:00Z'), endsAt: new Date('2026-01-04T10:00:00Z') },
    ]);
    const d = deps(client, null, events);
    await syncPrimaryCalendar(d, 'u1', 1000);

    const after = d.events.all();
    // The app-owned row survives the purge and keeps its identity (source 'app');
    // the stale mirror is gone and the remote-only event is mirrored in.
    expect(after.map((r) => `${r.googleEventId}:${r.source}`).sort())
      .toEqual(['g-app:app', 'g-other:google']);
  });

  it('incremental sync does NOT clear the calendar', async () => {
    const client = new FakeGoogleClient();
    client.listQueue = [{ events: [timed('e1', '2026-01-05T09:00:00Z', '2026-01-05T10:00:00Z')], nextSyncToken: 'tok2' }];
    const d = deps(client, makeSyncState({ syncToken: 'tok1' }));
    await syncPrimaryCalendar(d, 'u1', 2000);
    expect(d.events.clearedCalendars).toEqual([]);
  });
});

describe('syncPrimaryCalendar: the app\'s edit wins over a listing taken before it', () => {
  it('passes its own clock as listedAt, so an app row edited after it is left as it is', async () => {
    const NOW = Date.parse('2026-01-05T12:00:00.000Z');
    const events = fakeEventsRepo([
      // Edited in the app 1 s after this sync took its listing; the listing still has the old time.
      { googleCalendarId: 'primary', googleEventId: 'nre1', title: 'Edited', startsAt: new Date('2026-01-05T15:00:00Z'), endsAt: new Date('2026-01-05T15:30:00Z'), source: 'app', updatedAt: new Date(NOW + 1000) },
      // A mirrored row is always updated.
      { googleCalendarId: 'primary', googleEventId: 'g2', title: 'Old', startsAt: new Date('2026-01-05T08:00:00Z'), endsAt: new Date('2026-01-05T08:30:00Z'), source: 'google', updatedAt: new Date(NOW + 1000) },
    ]);
    const client = new FakeGoogleClient();
    client.listQueue = [{ events: [timed('nre1', '2026-01-05T09:00:00Z', '2026-01-05T09:30:00Z'), timed('g2', '2026-01-05T10:00:00Z', '2026-01-05T10:30:00Z')], nextSyncToken: 't' }];

    await syncPrimaryCalendar(deps(client, makeSyncState({ syncToken: 'tok' }), events), 'u1', NOW);

    expect(events.listedAt).toEqual([new Date(NOW)]);
    expect(events.all().map((r) => [r.googleEventId, r.title, r.startsAt.toISOString()])).toEqual([
      ['nre1', 'Edited', '2026-01-05T15:00:00.000Z'],
      ['g2', 'g2', '2026-01-05T10:00:00.000Z'],
    ]);
  });
});

describe('syncPrimaryCalendar: an event with a pending delete is not imported back (pending Google deletes, 2026-11-30)', () => {
  const pendingFor = async (ids: string[], calendarId = 'primary') => {
    const pending = fakePendingDeleteRepo();
    await pending.enqueue('u1', ids.map((eventId) => ({ calendarId, eventId })));
    return pending;
  };

  it('incremental: the app-deleted event (moved in Google meanwhile) is skipped; the others are imported; no read-only copy appears', async () => {
    const client = new FakeGoogleClient();
    client.listQueue = [{
      events: [timed('g-deleted', '2026-01-05T14:00:00Z', '2026-01-05T15:00:00Z'), timed('g-other', '2026-01-05T11:00:00Z', '2026-01-05T12:00:00Z')],
      nextSyncToken: 'tok-2',
    }];
    const d = { ...deps(client, makeSyncState({ syncToken: 'tok-1' })), pendingDeletes: await pendingFor(['g-deleted']) };
    const result = await syncPrimaryCalendar(d, 'u1', 2000);
    expect(d.events.all().map((r) => r.googleEventId)).toEqual(['g-other']);
    expect(result).toMatchObject({ upserted: 1 });
  });

  it('full resync (410): the same guard — the purge-and-reimport does not bring it back', async () => {
    const client = new FakeGoogleClient();
    client.listQueue = ['GONE', {
      events: [timed('g-deleted', '2026-01-05T14:00:00Z', '2026-01-05T15:00:00Z'), timed('g-other', '2026-01-05T11:00:00Z', '2026-01-05T12:00:00Z')],
      nextSyncToken: 'tok-fresh',
    }];
    const d = { ...deps(client, makeSyncState({ syncToken: 'stale' })), pendingDeletes: await pendingFor(['g-deleted']) };
    const result = await syncPrimaryCalendar(d, 'u1', 4000);
    expect(result).toMatchObject({ fullResync: true, upserted: 1 });
    expect(d.events.all().map((r) => r.googleEventId)).toEqual(['g-other']);
  });

  it('only the primary calendar\'s pending ids count (an Auto-scheduled calendar entry with the same id does not hide an event)', async () => {
    const client = new FakeGoogleClient();
    client.listQueue = [{ events: [timed('g-x', '2026-01-05T14:00:00Z', '2026-01-05T15:00:00Z')], nextSyncToken: 't' }];
    const d = { ...deps(client), pendingDeletes: await pendingFor(['g-x'], 'cal-auto') };
    await syncPrimaryCalendar(d, 'u1', 1000);
    expect(d.events.all().map((r) => r.googleEventId)).toEqual(['g-x']);
  });

  it('once the delete is confirmed (entry gone), the id is no longer filtered', async () => {
    const client = new FakeGoogleClient();
    client.listQueue = [{ events: [timed('g-deleted', '2026-01-05T14:00:00Z', '2026-01-05T15:00:00Z')], nextSyncToken: 't' }];
    const pending = await pendingFor(['g-deleted']);
    await pending.removeEvents('u1', 'primary', ['g-deleted']);
    const d = { ...deps(client), pendingDeletes: pending };
    await syncPrimaryCalendar(d, 'u1', 1000);
    expect(d.events.all().map((r) => r.googleEventId)).toEqual(['g-deleted']);
  });
});
