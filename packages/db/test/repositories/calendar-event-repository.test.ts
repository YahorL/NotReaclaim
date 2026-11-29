import { describe, it, expect } from 'vitest';
import { prisma } from '../../src/client.js';
import { createUserRepository } from '../../src/repositories/user-repository.js';
import { createCalendarEventRepository } from '../../src/repositories/calendar-event-repository.js';

const users = createUserRepository(prisma);
const repo = createCalendarEventRepository(prisma);

const event = (over: Record<string, unknown> = {}) => ({
  googleCalendarId: 'primary',
  googleEventId: 'g1',
  title: 'Meeting',
  startsAt: new Date('2026-01-01T09:00:00.000Z'),
  endsAt: new Date('2026-01-01T10:00:00.000Z'),
  ...over,
});

describe('CalendarEventRepository', () => {
  it('upserts events and lists those overlapping a range', async () => {
    const user = await users.create({ email: 'c@example.com' });
    await repo.upsertMany(user.id, [
      event(),
      event({ googleEventId: 'g2', startsAt: new Date('2026-02-01T09:00:00.000Z'), endsAt: new Date('2026-02-01T10:00:00.000Z') }),
    ]);
    const inJan = await repo.listByUserInRange(
      user.id,
      new Date('2026-01-01T00:00:00.000Z'),
      new Date('2026-01-31T23:59:59.000Z'),
    );
    expect(inJan).toHaveLength(1);
    expect(inJan[0]?.googleEventId).toBe('g1');
  });

  it('upsert is idempotent on the unique triple (updates title)', async () => {
    const user = await users.create({ email: 'c2@example.com' });
    await repo.upsertMany(user.id, [event()]);
    await repo.upsertMany(user.id, [event({ title: 'Renamed' })]);
    const all = await repo.listByUserInRange(user.id, new Date('2026-01-01T00:00:00.000Z'), new Date('2026-01-02T00:00:00.000Z'));
    expect(all).toHaveLength(1);
    expect(all[0]?.title).toBe('Renamed');
  });

  it('deletes events by googleEventId scoped to user and calendar', async () => {
    const user = await users.create({ email: 'c3@example.com' });
    await repo.upsertMany(user.id, [
      event({ googleCalendarId: 'primary', googleEventId: 'g1' }),
      event({ googleCalendarId: 'primary', googleEventId: 'g2' }),
      event({ googleCalendarId: 'other', googleEventId: 'g1' }),
    ]);
    await repo.deleteByGoogleEventIds(user.id, 'primary', ['g1']);
    const all = await repo.listByUserInRange(
      user.id, new Date('2026-01-01T00:00:00.000Z'), new Date('2026-01-02T00:00:00.000Z'),
    );
    expect(all.map((e) => `${e.googleCalendarId}:${e.googleEventId}`).sort())
      .toEqual(['other:g1', 'primary:g2']);
  });

  it('deleteMirroredByCalendar removes mirrored events for one calendar, scoped by calendar id', async () => {
    const user = await users.create({ email: 'cbycal@example.com' });
    await repo.upsertMany(user.id, [
      event({ googleCalendarId: 'primary', googleEventId: 'p1' }),
      event({ googleCalendarId: 'other', googleEventId: 'o1' }),
    ]);
    await repo.deleteMirroredByCalendar(user.id, 'primary');
    const remaining = await repo.listByUserInRange(
      user.id,
      new Date('2026-01-01T00:00:00.000Z'),
      new Date('2026-01-02T00:00:00.000Z'),
    );
    expect(remaining.map((e) => e.googleCalendarId)).toEqual(['other']);
  });

  it('deleteMirroredByCalendar spares app-created events that were written back to Google', async () => {
    const user = await users.create({ email: 'cbycal2@example.com' });
    const ours = await repo.create(user.id, {
      title: 'Standup',
      startsAt: new Date('2026-01-01T09:00:00.000Z'),
      endsAt: new Date('2026-01-01T09:30:00.000Z'),
    });
    await repo.setGoogleIds(user.id, ours.id, 'primary', 'g-app');
    await repo.upsertMany(user.id, [event({ googleCalendarId: 'primary', googleEventId: 'g-mirror' })]);

    await repo.deleteMirroredByCalendar(user.id, 'primary');

    const remaining = await repo.listByUserInRange(
      user.id,
      new Date('2026-01-01T00:00:00.000Z'),
      new Date('2026-01-02T00:00:00.000Z'),
    );
    expect(remaining.map((e) => e.googleEventId)).toEqual(['g-app']);
    expect(remaining[0]?.source).toBe('app');
  });

  it('creates a local event with null google ids', async () => {
    const user = await users.create({ email: 'c5@example.com' });
    const created = await repo.create(user.id, {
      title: 'Standup', startsAt: new Date('2026-01-03T09:00:00.000Z'), endsAt: new Date('2026-01-03T09:30:00.000Z'),
    });
    expect(created.googleCalendarId).toBeNull();
    expect(created.googleEventId).toBeNull();
    const listed = await repo.listByUserInRange(user.id, new Date('2026-01-03T00:00:00.000Z'), new Date('2026-01-04T00:00:00.000Z'));
    expect(listed.map((e) => e.id)).toContain(created.id);
  });

  it('setGoogleIds attaches write-back ids scoped to the user', async () => {
    const user = await users.create({ email: 'c6@example.com' });
    const other = await users.create({ email: 'c7@example.com' });
    const created = await repo.create(user.id, {
      title: 'Standup', startsAt: new Date('2026-01-03T09:00:00.000Z'), endsAt: new Date('2026-01-03T09:30:00.000Z'),
    });
    await expect(repo.setGoogleIds(other.id, created.id, 'primary', 'g-x')).rejects.toThrow();
    const updated = await repo.setGoogleIds(user.id, created.id, 'primary', 'g-x');
    expect(updated.googleCalendarId).toBe('primary');
    expect(updated.googleEventId).toBe('g-x');
  });

  it("create marks the event as app-created (source 'app')", async () => {
    const user = await users.create({ email: 'csrc1@example.com' });
    const created = await repo.create(user.id, {
      title: 'Standup', startsAt: new Date('2026-01-03T09:00:00.000Z'), endsAt: new Date('2026-01-03T09:30:00.000Z'),
    });
    expect(created.source).toBe('app');
  });

  it("create defaults kind to 'event'", async () => {
    const user = await users.create({ email: 'ckind1@example.com' });
    const created = await repo.create(user.id, {
      title: 'Standup', startsAt: new Date('2026-01-03T09:00:00.000Z'), endsAt: new Date('2026-01-03T09:30:00.000Z'),
    });
    expect(created.kind).toBe('event');
  });

  it("create persists kind 'blocked' for locally blocked time", async () => {
    const user = await users.create({ email: 'ckind2@example.com' });
    const created = await repo.create(user.id, {
      title: 'Gym', startsAt: new Date('2026-01-03T18:00:00.000Z'), endsAt: new Date('2026-01-03T19:00:00.000Z'),
      kind: 'blocked',
    });
    expect(created.kind).toBe('blocked');
    expect(created.source).toBe('app');
    const [listed] = await repo.listByUserInRange(
      user.id, new Date('2026-01-03T00:00:00.000Z'), new Date('2026-01-04T00:00:00.000Z'),
    );
    expect(listed?.kind).toBe('blocked');
  });

  it("upsertMany marks mirrored events as google-sourced (source 'google')", async () => {
    const user = await users.create({ email: 'csrc2@example.com' });
    await repo.upsertMany(user.id, [event()]);
    const [mirrored] = await repo.listByUserInRange(
      user.id, new Date('2026-01-01T00:00:00.000Z'), new Date('2026-01-02T00:00:00.000Z'),
    );
    expect(mirrored?.source).toBe('google');
  });

  it('upsertMany never downgrades an app-created event that was written back', async () => {
    const user = await users.create({ email: 'csrc3@example.com' });
    const created = await repo.create(user.id, {
      title: 'Standup', startsAt: new Date('2026-01-01T09:00:00.000Z'), endsAt: new Date('2026-01-01T09:30:00.000Z'),
    });
    await repo.setGoogleIds(user.id, created.id, 'primary', 'g1');
    await repo.upsertMany(user.id, [event({ title: 'Standup (mirrored)' })]);
    const after = await repo.findById(user.id, created.id);
    expect(after?.title).toBe('Standup (mirrored)');
    expect(after?.source).toBe('app');
  });

  // Hazard 6.4: a sync that lists a just-written-back app event before its ids reach the row.
  it('the event id stored BEFORE the insert: a sync listing the new event updates the app row — one row, still app (C9)', async () => {
    const user = await users.create({ email: 'prestore@example.com' });
    const created = await repo.create(user.id, { title: 'Standup', startsAt: new Date('2026-01-01T09:00:00.000Z'), endsAt: new Date('2026-01-01T09:30:00.000Z') });
    await repo.setGoogleIds(user.id, created.id, 'primary', 'nreabc12'); // stored first, then inserted
    await repo.upsertMany(user.id, [event({ googleEventId: 'nreabc12', title: 'Standup', startsAt: created.startsAt, endsAt: created.endsAt })]);
    const all = await repo.listByUserInRange(user.id, new Date('2026-01-01T00:00:00.000Z'), new Date('2026-01-02T00:00:00.000Z'));
    expect(all.map((e) => [e.id, e.source, e.googleEventId])).toEqual([[created.id, 'app', 'nreabc12']]);
  });

  it('the old order (insert, then a sync, then the id write) is what duplicated: the id write then conflicts with the mirror row', async () => {
    const user = await users.create({ email: 'oldorder@example.com' });
    const created = await repo.create(user.id, { title: 'Standup', startsAt: new Date('2026-01-01T09:00:00.000Z'), endsAt: new Date('2026-01-01T09:30:00.000Z') });
    await repo.upsertMany(user.id, [event({ googleEventId: 'g-new', title: 'Standup' })]); // the sync got there first
    await expect(repo.setGoogleIds(user.id, created.id, 'primary', 'g-new')).rejects.toThrow();
    const all = await repo.listByUserInRange(user.id, new Date('2026-01-01T00:00:00.000Z'), new Date('2026-01-02T00:00:00.000Z'));
    expect(all.map((e) => e.source).sort()).toEqual(['app', 'google']); // the duplicate
  });

  it('clearGoogleIds unlinks an owned event (scoped to the user) and throws NotFound otherwise', async () => {
    const user = await users.create({ email: 'clear@example.com' });
    const other = await users.create({ email: 'clear-other@example.com' });
    const created = await repo.create(user.id, { title: 'Standup', startsAt: new Date('2026-01-01T09:00:00.000Z'), endsAt: new Date('2026-01-01T09:30:00.000Z') });
    await repo.setGoogleIds(user.id, created.id, 'primary', 'nreabc12');
    await expect(repo.clearGoogleIds(other.id, created.id)).rejects.toMatchObject({ name: 'NotFoundError' });
    const cleared = await repo.clearGoogleIds(user.id, created.id);
    expect(cleared).toMatchObject({ id: created.id, googleCalendarId: null, googleEventId: null, source: 'app' });
  });

  it('update changes fields, scoped to the user, leaving source and google ids alone', async () => {
    const user = await users.create({ email: 'cupd1@example.com' });
    const other = await users.create({ email: 'cupd2@example.com' });
    const created = await repo.create(user.id, {
      title: 'Standup', startsAt: new Date('2026-01-03T09:00:00.000Z'), endsAt: new Date('2026-01-03T09:30:00.000Z'),
    });
    await repo.setGoogleIds(user.id, created.id, 'primary', 'g-upd');

    await expect(repo.update(other.id, created.id, { title: 'Hijacked' })).rejects.toThrow();

    const updated = await repo.update(user.id, created.id, {
      title: 'Standup (moved)',
      startsAt: new Date('2026-01-03T10:00:00.000Z'),
      endsAt: new Date('2026-01-03T10:45:00.000Z'),
    });
    expect(updated.title).toBe('Standup (moved)');
    expect(updated.startsAt.toISOString()).toBe('2026-01-03T10:00:00.000Z');
    expect(updated.endsAt.toISOString()).toBe('2026-01-03T10:45:00.000Z');
    expect(updated.source).toBe('app');
    expect(updated.googleCalendarId).toBe('primary');
    expect(updated.googleEventId).toBe('g-upd');

    const partial = await repo.update(user.id, created.id, { title: 'Renamed only' });
    expect(partial.title).toBe('Renamed only');
    expect(partial.startsAt.toISOString()).toBe('2026-01-03T10:00:00.000Z');
  });

  it('findById returns an owned event and null for another user', async () => {
    const user = await users.create({ email: 'c8@example.com' });
    const other = await users.create({ email: 'c9@example.com' });
    const created = await repo.create(user.id, {
      title: 'Standup', startsAt: new Date('2026-01-03T09:00:00.000Z'), endsAt: new Date('2026-01-03T09:30:00.000Z'),
    });
    expect((await repo.findById(user.id, created.id))?.id).toBe(created.id);
    expect(await repo.findById(other.id, created.id)).toBeNull();
  });

  it('delete removes an owned event and throws NotFound otherwise', async () => {
    const user = await users.create({ email: 'c10@example.com' });
    const other = await users.create({ email: 'c11@example.com' });
    const created = await repo.create(user.id, {
      title: 'Standup', startsAt: new Date('2026-01-03T09:00:00.000Z'), endsAt: new Date('2026-01-03T09:30:00.000Z'),
    });
    await expect(repo.delete(other.id, created.id)).rejects.toThrow();
    await repo.delete(user.id, created.id);
    expect(await repo.findById(user.id, created.id)).toBeNull();
  });
});

/**
 * Hazard 6.2, owner decision 2026-11-27 "The app's edit wins": a sync whose Google listing was
 * taken BEFORE an app edit reached Google must not write the listing's stale copy over the app
 * row. upsertMany(…, { listedAt }) overwrites an APP row only when it was last written before
 * the listing (updatedAt < listedAt); mirrored (google) rows are always updated; unknown ids are
 * created. Stamps are relative to each row's own updatedAt (±1 s), never sleeps.
 */
describe('CalendarEventRepository.upsertMany with listedAt (the app\'s edit wins)', () => {
  const day = { from: new Date('2026-01-01T00:00:00.000Z'), to: new Date('2026-01-02T00:00:00.000Z') };
  async function appRowWrittenBack(email: string) {
    const user = await users.create({ email });
    const row = await repo.create(user.id, { title: 'Edited in the app', startsAt: new Date('2026-01-01T11:00:00.000Z'), endsAt: new Date('2026-01-01T11:30:00.000Z') });
    const linked = await repo.setGoogleIds(user.id, row.id, 'primary', 'nre1');
    return { user, row: linked };
  }
  const stale = event({ googleEventId: 'nre1', title: 'Stale listing', startsAt: new Date('2026-01-01T09:00:00.000Z'), endsAt: new Date('2026-01-01T09:30:00.000Z') });
  const list = async (userId: string) => repo.listByUserInRange(userId, day.from, day.to);

  it('an app row written AFTER the listing was taken is left as it is', async () => {
    const { user, row } = await appRowWrittenBack('guard-after@example.com');
    await repo.upsertMany(user.id, [stale], { listedAt: new Date(row.updatedAt.getTime() - 1000) });
    expect((await list(user.id)).map((e) => [e.title, e.startsAt.toISOString(), e.source])).toEqual([['Edited in the app', '2026-01-01T11:00:00.000Z', 'app']]);
  });

  it('an app row written BEFORE the listing takes Google\'s copy (a later Google-side edit still syncs in)', async () => {
    const { user, row } = await appRowWrittenBack('guard-before@example.com');
    await repo.upsertMany(user.id, [stale], { listedAt: new Date(row.updatedAt.getTime() + 1000) });
    expect((await list(user.id)).map((e) => [e.title, e.startsAt.toISOString(), e.source])).toEqual([['Stale listing', '2026-01-01T09:00:00.000Z', 'app']]);
  });

  it('a mirrored (google) row is always updated, however recent', async () => {
    const user = await users.create({ email: 'guard-google@example.com' });
    await repo.upsertMany(user.id, [event({ title: 'Old' })]);
    await repo.upsertMany(user.id, [event({ title: 'New' })], { listedAt: new Date(0) });
    expect((await list(user.id)).map((e) => [e.title, e.source])).toEqual([['New', 'google']]);
  });

  it('unknown ids are created as google rows, in the same call as the guarded updates', async () => {
    const { user, row } = await appRowWrittenBack('guard-create@example.com');
    await repo.upsertMany(user.id, [stale, event({ googleEventId: 'g-fresh', title: 'Fresh' })], { listedAt: new Date(row.updatedAt.getTime() - 1000) });
    expect((await list(user.id)).map((e) => [e.googleEventId, e.title, e.source]).sort()).toEqual([
      ['g-fresh', 'Fresh', 'google'], ['nre1', 'Edited in the app', 'app'],
    ]);
  });

  it('an id listed twice in one batch keeps its LAST copy (as the per-row upsert did)', async () => {
    const user = await users.create({ email: 'guard-dupe@example.com' });
    await repo.upsertMany(user.id, [event({ title: 'First' }), event({ title: 'Last' })], { listedAt: new Date() });
    expect((await list(user.id)).map((e) => e.title)).toEqual(['Last']);
    await repo.upsertMany(user.id, [event({ title: 'Again first' }), event({ title: 'Again last' })], { listedAt: new Date() });
    expect((await list(user.id)).map((e) => e.title)).toEqual(['Again last']);
  });

  it('an update that writes the SAME values still moves updatedAt forward (the PATCH route\'s re-write relies on it)', async () => {
    const { user, row } = await appRowWrittenBack('guard-touch@example.com');
    await prisma.calendarEvent.update({ where: { id: row.id }, data: { updatedAt: new Date(0) } }); // a known old stamp
    const again = await repo.update(user.id, row.id, { title: row.title, startsAt: row.startsAt, endsAt: row.endsAt });
    expect(again.updatedAt.getTime()).toBeGreaterThan(0);
  });
});

describe('CalendarEventRepository.rewriteOwnEdit (the PATCH route re-writes its edit once Google took it)', () => {
  const t = (iso: string) => new Date(`2026-01-01T${iso}:00.000Z`);
  const orig = { title: 'Orig', startsAt: t('09:00'), endsAt: t('09:30') };
  const edit = { title: 'A', startsAt: t('10:00'), endsAt: t('10:30') };
  async function rowWith(email: string, values: typeof orig, stamp: number) {
    const user = await users.create({ email });
    const row = await repo.create(user.id, values);
    await prisma.calendarEvent.update({ where: { id: row.id }, data: { updatedAt: new Date(stamp) } });
    return { user, row };
  }
  const read = async (userId: string, id: string) => {
    const r = await repo.findById(userId, id);
    return r && { title: r.title, startsAt: r.startsAt, endsAt: r.endsAt };
  };

  it('own write: the row still carries this request\'s stamp AND values → written again (updatedAt moves forward)', async () => {
    const { user, row } = await rowWith('own@example.com', edit, 1000);
    const out = await repo.rewriteOwnEdit(user.id, row.id, { updatedAt: new Date(1000), values: edit, previous: orig });
    expect(out).toMatchObject(edit);
    expect(out!.updatedAt.getTime()).toBeGreaterThan(1000);
  });

  it('the same-millisecond tie: the stamp matches but a newer write changed the values → not written', async () => {
    const { user, row } = await rowWith('tie@example.com', { ...edit, title: 'B' }, 1000);
    expect(await repo.rewriteOwnEdit(user.id, row.id, { updatedAt: new Date(1000), values: edit, previous: orig })).toBeNull();
    expect(await read(user.id, row.id)).toMatchObject({ title: 'B' });
  });

  it('reverted: a stale listing put the PRE-EDIT values back (newer stamp) → this edit is written again', async () => {
    const { user, row } = await rowWith('reverted@example.com', orig, 5000);
    expect(await repo.rewriteOwnEdit(user.id, row.id, { updatedAt: new Date(1000), values: edit, previous: orig })).toMatchObject(edit);
    expect(await read(user.id, row.id)).toEqual(edit);
  });

  it('a newer edit (other values, newer stamp) → not written', async () => {
    const { user, row } = await rowWith('newer@example.com', { ...edit, title: 'B' }, 5000);
    expect(await repo.rewriteOwnEdit(user.id, row.id, { updatedAt: new Date(1000), values: edit, previous: orig })).toBeNull();
    expect(await read(user.id, row.id)).toMatchObject({ title: 'B' });
  });

  it("another user's row, or a deleted one → null", async () => {
    const { user, row } = await rowWith('cas-owner@example.com', edit, 1000);
    const other = await users.create({ email: 'cas-intruder@example.com' });
    expect(await repo.rewriteOwnEdit(other.id, row.id, { updatedAt: new Date(1000), values: edit, previous: orig })).toBeNull();
    await repo.delete(user.id, row.id);
    expect(await repo.rewriteOwnEdit(user.id, row.id, { updatedAt: new Date(1000), values: edit, previous: orig })).toBeNull();
  });
});
