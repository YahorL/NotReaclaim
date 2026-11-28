import { describe, it, expect } from 'vitest';
import { insertOrAdopt } from '../src/insert-or-adopt.js';
import { GoogleApiError, GoogleTimeoutError } from '../src/errors.js';
import { FakeGoogleClient } from './fakes.js';

const write = { summary: 'Focus', startDateTime: '2026-01-05T09:00:00.000Z', endDateTime: '2026-01-05T09:30:00.000Z' };
const moved = { ...write, startDateTime: '2026-01-05T10:00:00.000Z', endDateTime: '2026-01-05T10:30:00.000Z' };

function storeClient(opts: Partial<NonNullable<FakeGoogleClient['eventStore']>> = {}) {
  const client = new FakeGoogleClient();
  client.eventStore = { reserveDeletedIds: false, writeToDeleted: 'notFound', ...opts };
  return client;
}

describe('insertOrAdopt', () => {
  it('inserts with the chosen id and returns it', async () => {
    const client = storeClient();
    expect(await insertOrAdopt(client, 'at', 'cal', 'nrbabc12', write, 'put')).toBe('nrbabc12');
    expect(client.liveEvent('cal', 'nrbabc12')).toMatchObject({ summary: 'Focus' });
    expect(client.insertedEvents).toEqual([{ calendarId: 'cal', event: write, id: 'nrbabc12' }]);
  });

  it('409 (our own earlier insert whose id write was lost): PUTs the desired body with status confirmed to that id and returns it — one event', async () => {
    const client = storeClient();
    await insertOrAdopt(client, 'at', 'cal', 'nrbabc12', write, 'put');
    expect(await insertOrAdopt(client, 'at', 'cal', 'nrbabc12', moved, 'put')).toBe('nrbabc12');
    expect(client.updatedEvents).toEqual([{ calendarId: 'cal', googleEventId: 'nrbabc12', event: { ...moved, status: 'confirmed' } }]);
    expect(client.liveEvents('cal')).toHaveLength(1);
    expect(client.liveEvent('cal', 'nrbabc12')).toMatchObject({ startDateTime: moved.startDateTime });
  });

  it('PATCH mode (app events, which the user may also edit in Google) adopts with a PATCH', async () => {
    const client = storeClient();
    await insertOrAdopt(client, 'at', 'primary', 'nreabc12', write, 'patch');
    expect(await insertOrAdopt(client, 'at', 'primary', 'nreabc12', moved, 'patch')).toBe('nreabc12');
    expect(client.patchedEvents).toEqual([{ calendarId: 'primary', googleEventId: 'nreabc12', event: { ...moved, status: 'confirmed' } }]);
    expect(client.updatedEvents).toEqual([]);
  });

  // The docs leave open whether a DELETED event's id stays reserved and what a write to it does.
  describe('the id of an event the user deleted in Google', () => {
    async function deletedFirst(store: Partial<NonNullable<FakeGoogleClient['eventStore']>>) {
      const client = storeClient(store);
      await insertOrAdopt(client, 'at', 'cal', 'nrbabc12', write, 'put');
      await client.deleteEvent('at', 'cal', 'nrbabc12');
      return client;
    }

    it('not reserved: the insert simply succeeds with the same id', async () => {
      const client = await deletedFirst({ reserveDeletedIds: false });
      expect(await insertOrAdopt(client, 'at', 'cal', 'nrbabc12', moved, 'put')).toBe('nrbabc12');
      expect(client.liveEvents('cal')).toHaveLength(1);
    });

    it('reserved, and a write to it un-cancels it: adopted with status confirmed — one live event, same id', async () => {
      const client = await deletedFirst({ reserveDeletedIds: true, writeToDeleted: 'revives' });
      expect(await insertOrAdopt(client, 'at', 'cal', 'nrbabc12', moved, 'put')).toBe('nrbabc12');
      expect(client.liveEvents('cal').map((e) => e.id)).toEqual(['nrbabc12']);
    });

    it.each(['notFound', 'gone'] as const)('reserved, and a write to it answers %s: inserted WITHOUT an id (Google picks one) — one live event', async (writeToDeleted) => {
      const client = await deletedFirst({ reserveDeletedIds: true, writeToDeleted });
      const id = await insertOrAdopt(client, 'at', 'cal', 'nrbabc12', moved, 'put');
      expect(id).not.toBe('nrbabc12');
      expect(client.liveEvents('cal').map((e) => e.id)).toEqual([id]);
    });

    it('reserved, and a write to it answers 200 but leaves it cancelled: the id is returned (drift heals it next cycle, see reconcile)', async () => {
      const client = await deletedFirst({ reserveDeletedIds: true, writeToDeleted: 'staysCancelled' });
      expect(await insertOrAdopt(client, 'at', 'cal', 'nrbabc12', moved, 'put')).toBe('nrbabc12');
      expect(client.liveEvents('cal')).toEqual([]);
    });
  });

  it.each([
    ['a 403 on the insert', 'insert', new GoogleApiError(403, 'forbidden')],
    ['a timeout on the insert', 'insert', new GoogleTimeoutError(15_000)],
    ['a 500 on the adopting PUT', 'update', new GoogleApiError(500, 'backend error')],
  ] as const)('%s is rethrown unchanged', async (_name, where, err) => {
    const client = storeClient();
    if (where === 'update') await insertOrAdopt(client, 'at', 'cal', 'nrbabc12', write, 'put');
    if (where === 'insert') client.insertFailure = () => err;
    else client.onUpdateEvent = () => { throw err; };
    await expect(insertOrAdopt(client, 'at', 'cal', 'nrbabc12', moved, 'put')).rejects.toBe(err);
  });
});

// G9 (Review A): the fake's PUT replaces the whole event (fields absent from the body are
// dropped), its PATCH merges — so swapping the two adopt writes fails here.
describe('insertOrAdopt: PUT for blocks replaces, PATCH for app events keeps what the user added in Google', () => {
  it('put mode: a description the user added in Google is gone after the adopt (blocks are wholly app-owned)', async () => {
    const client = storeClient();
    await insertOrAdopt(client, 'at', 'cal', 'nrbabc12', write, 'put');
    client.editInGoogle('cal', 'nrbabc12', { description: 'my notes' });
    await insertOrAdopt(client, 'at', 'cal', 'nrbabc12', moved, 'put');
    expect(client.liveEvent('cal', 'nrbabc12')).toMatchObject({ startDateTime: moved.startDateTime });
    expect(client.liveEvent('cal', 'nrbabc12')!.extra).toEqual({});
  });

  it('patch mode: the description survives the adopt (an app event the user may enrich in Google)', async () => {
    const client = storeClient();
    await insertOrAdopt(client, 'at', 'primary', 'nreabc12', write, 'patch');
    client.editInGoogle('primary', 'nreabc12', { description: 'my notes' });
    await insertOrAdopt(client, 'at', 'primary', 'nreabc12', moved, 'patch');
    expect(client.liveEvent('primary', 'nreabc12')).toMatchObject({ startDateTime: moved.startDateTime, extra: { description: 'my notes' } });
  });
});
