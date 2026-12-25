import { describe, it, expect, vi } from 'vitest';
import type { ScheduledBlock as DbScheduledBlock, CreateScheduledBlockInput, UpdateScheduledBlockInput } from '@notreclaim/db';
import type { ScheduleResult } from '@notreclaim/scheduler';
import { applyDesiredSchedule, planLocally, MirrorEventGone, type ScheduleMirror } from '../src/apply.js';
import { SettingsRequiredError } from '../src/errors.js';
import { fakeRepos, makeSettings, makeHabit, makeEvent, makeTask } from './fakes.js';

const NOW = Date.parse('2026-01-05T00:00:00.000Z');
const HORIZON = NOW + 24 * 60 * 60 * 1000;

function dbBlock(over: Partial<DbScheduledBlock> = {}): DbScheduledBlock {
  return {
    id: 'b1', userId: 'u1', taskId: 't1', habitId: null, title: 'A',
    startsAt: new Date('2026-01-05T09:00:00.000Z'), endsAt: new Date('2026-01-05T10:00:00.000Z'),
    pinned: false, googleEventId: null, googleCalendarId: null, engineKey: 'task:t1:0', startedAt: null, stoppedAt: null,
    createdAt: new Date(0), updatedAt: new Date(0), ...over,
  };
}
const desired = (blocks: ScheduleResult['blocks']): ScheduleResult => ({ blocks, unscheduled: [] });
const eBlock = (over: Partial<ScheduleResult['blocks'][number]> = {}) => ({
  id: 'task:t1:0', sourceType: 'task' as const, sourceId: 't1', title: 'A',
  start: Date.parse('2026-01-05T09:00:00.000Z'), end: Date.parse('2026-01-05T10:00:00.000Z'), ...over,
});

function fakeRepo(seed: DbScheduledBlock[] = []) {
  let rows = [...seed];
  let n = seed.length;
  return {
    rows: () => rows,
    listByUserInRange: vi.fn(async (_u: string, s: Date, e: Date) => rows.filter((b) => b.startsAt < e && b.endsAt > s)),
    create: vi.fn(async (userId: string, data: CreateScheduledBlockInput) => {
      const row = dbBlock({ id: `new-${++n}`, userId, ...data });
      rows.push(row); return row;
    }),
    update: vi.fn(async (_u: string, id: string, data: UpdateScheduledBlockInput) => {
      const row = rows.find((r) => r.id === id)!; Object.assign(row, data); return row;
    }),
    delete: vi.fn(async (_u: string, id: string) => { rows = rows.filter((r) => r.id !== id); }),
  };
}

describe('applyDesiredSchedule (local, no mirror)', () => {
  it('creates a new block with null google fields and engineKey set', async () => {
    const repo = fakeRepo([]);
    const res = await applyDesiredSchedule(repo, 'u1', desired([eBlock()]), { now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null });
    expect(res).toEqual({ created: 1, updated: 0, deleted: 0, pinnedSynced: 0, pinnedFailed: 0, attached: 0, attachFailed: 0 });
    expect(repo.create).toHaveBeenCalledWith('u1', expect.objectContaining({
      engineKey: 'task:t1:0', googleEventId: null, googleCalendarId: null, title: 'A',
    }));
  });

  it('updates a keyed block whose times changed', async () => {
    const repo = fakeRepo([dbBlock()]);
    const moved = eBlock({ start: Date.parse('2026-01-05T11:00:00.000Z'), end: Date.parse('2026-01-05T12:00:00.000Z') });
    const res = await applyDesiredSchedule(repo, 'u1', desired([moved]), { now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null });
    expect(res).toEqual({ created: 0, updated: 1, deleted: 0, pinnedSynced: 0, pinnedFailed: 0, attached: 0, attachFailed: 0 });
  });

  it('updates a keyed block whose title changed even when its times are identical', async () => {
    // e.g. renaming a habit: Review 17 made kept slots byte-identical, so times never differ
    const repo = fakeRepo([dbBlock({ title: 'Old name' })]);
    const renamed = eBlock({ title: 'New name' });
    const res = await applyDesiredSchedule(repo, 'u1', desired([renamed]), { now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null });
    expect(res).toEqual({ created: 0, updated: 1, deleted: 0, pinnedSynced: 0, pinnedFailed: 0, attached: 0, attachFailed: 0 });
    expect(repo.update).toHaveBeenCalledWith('u1', 'b1', expect.objectContaining({ title: 'New name' }));
    expect(repo.rows()[0]!.title).toBe('New name');
  });

  it('writes title and times in a single update when both changed', async () => {
    const repo = fakeRepo([dbBlock({ title: 'Old name' })]);
    const moved = eBlock({
      title: 'New name',
      start: Date.parse('2026-01-05T11:00:00.000Z'), end: Date.parse('2026-01-05T12:00:00.000Z'),
    });
    const res = await applyDesiredSchedule(repo, 'u1', desired([moved]), { now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null });
    expect(res).toEqual({ created: 0, updated: 1, deleted: 0, pinnedSynced: 0, pinnedFailed: 0, attached: 0, attachFailed: 0 });
    expect(repo.update).toHaveBeenCalledTimes(1);
    expect(repo.update).toHaveBeenCalledWith('u1', 'b1', {
      startsAt: new Date('2026-01-05T11:00:00.000Z'),
      endsAt: new Date('2026-01-05T12:00:00.000Z'),
      title: 'New name',
    });
  });

  it('is a complete no-op when title and times are unchanged', async () => {
    const repo = fakeRepo([dbBlock()]);
    const res = await applyDesiredSchedule(repo, 'u1', desired([eBlock()]), { now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null });
    expect(res).toEqual({ created: 0, updated: 0, deleted: 0, pinnedSynced: 0, pinnedFailed: 0, attached: 0, attachFailed: 0 });
    expect(repo.update).not.toHaveBeenCalled();
    expect(repo.create).not.toHaveBeenCalled();
    expect(repo.delete).not.toHaveBeenCalled();
  });

  it('deletes a keyed block no longer desired, and leaves pinned blocks untouched', async () => {
    const repo = fakeRepo([dbBlock(), dbBlock({ id: 'b2', engineKey: 'task:t9:0' }), dbBlock({ id: 'p1', pinned: true, engineKey: null })]);
    const res = await applyDesiredSchedule(repo, 'u1', desired([eBlock()]), { now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null });
    expect(res).toEqual({ created: 0, updated: 0, deleted: 1, pinnedSynced: 0, pinnedFailed: 0, attached: 0, attachFailed: 0 });
    expect(repo.delete).toHaveBeenCalledWith('u1', 'b2');
    expect(repo.delete).not.toHaveBeenCalledWith('u1', 'p1');
  });
});

describe('applyDesiredSchedule (with mirror)', () => {
  it('saves a new block first, then calls the mirror and stores the returned google ids on that row', async () => {
    const repo = fakeRepo([]);
    const mirror: ScheduleMirror = {
      create: vi.fn(async () => ({ googleEventId: 'g1', googleCalendarId: 'cal1' })),
      update: vi.fn(async () => undefined),
      delete: vi.fn(async () => undefined),
    };
    await applyDesiredSchedule(repo, 'u1', desired([eBlock()]), { now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null, mirror });
    expect(mirror.create).toHaveBeenCalledTimes(1);
    expect(repo.create).toHaveBeenCalledWith('u1', expect.objectContaining({ googleEventId: null, googleCalendarId: null }));
    expect(repo.rows()).toEqual([expect.objectContaining({ engineKey: 'task:t1:0', googleEventId: 'g1', googleCalendarId: 'cal1' })]);
  });

  it('calls mirror.update when times changed and mirror.delete for removed blocks', async () => {
    const repo = fakeRepo([dbBlock(), dbBlock({ id: 'b2', engineKey: 'task:t9:0' })]);
    const mirror: ScheduleMirror = {
      create: vi.fn(async () => ({ googleEventId: 'g1', googleCalendarId: 'cal1' })),
      update: vi.fn(async () => undefined),
      delete: vi.fn(async () => undefined),
    };
    const moved = eBlock({ start: Date.parse('2026-01-05T11:00:00.000Z'), end: Date.parse('2026-01-05T12:00:00.000Z') });
    await applyDesiredSchedule(repo, 'u1', desired([moved]), { now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null, mirror });
    expect(mirror.update).toHaveBeenCalledTimes(1);
    expect(mirror.delete).toHaveBeenCalledTimes(1);
    expect(mirror.create).not.toHaveBeenCalled();
  });

  it('calls mirror.update once with the renamed block when only the title changed', async () => {
    const repo = fakeRepo([dbBlock({ title: 'Old name' })]);
    const mirror: ScheduleMirror = {
      create: vi.fn(async () => ({ googleEventId: 'g1', googleCalendarId: 'cal1' })),
      update: vi.fn(async () => undefined),
      delete: vi.fn(async () => undefined),
    };
    const renamed = eBlock({ title: 'New name' });
    const res = await applyDesiredSchedule(repo, 'u1', desired([renamed]), { now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null, mirror });
    expect(res).toEqual({ created: 0, updated: 1, deleted: 0, pinnedSynced: 0, pinnedFailed: 0, attached: 0, attachFailed: 0 });
    expect(mirror.update).toHaveBeenCalledTimes(1);
    expect(mirror.update).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'New name' }),
      expect.objectContaining({ id: 'b1' }),
    );
    expect(mirror.create).not.toHaveBeenCalled();
    expect(mirror.delete).not.toHaveBeenCalled();
  });
});

describe('applyDesiredSchedule (pinned blocks are mirrored too)', () => {
  const pinned = (over: Partial<DbScheduledBlock> = {}) =>
    dbBlock({ id: 'p1', pinned: true, engineKey: null, ...over });
  const stubMirror = (): ScheduleMirror => ({
    create: vi.fn(async () => ({ googleEventId: 'g1', googleCalendarId: 'cal1' })),
    update: vi.fn(async () => undefined),
    delete: vi.fn(async () => undefined),
  });
  const snapshot = (over: { start?: number; end?: number; title?: string | null; updatedAt?: number } = {}) =>
    new Map([['g1', {
      start: Date.parse('2026-01-05T09:00:00.000Z'),
      end: Date.parse('2026-01-05T10:00:00.000Z'),
      title: 'A' as string | null,
      ...over,
    }]]);

  it('creates the missing external event for a pinned block and stores the ids on the same row', async () => {
    // The POST /schedule state: pinned, googleEventId null — invisible to the engine diff.
    const repo = fakeRepo([pinned()]);
    const mirror = stubMirror();
    const res = await applyDesiredSchedule(repo, 'u1', desired([]), { now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null, mirror });
    expect(mirror.create).toHaveBeenCalledTimes(1);
    expect(mirror.create).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'p1', sourceType: 'task', sourceId: 't1', title: 'A' }),
      expect.objectContaining({ id: 'p1' }), // the row: its event id is derived from it
    );
    expect(repo.create).not.toHaveBeenCalled(); // the row exists: update it, never re-create it
    expect(repo.update).toHaveBeenCalledWith('u1', 'p1', { googleEventId: 'g1', googleCalendarId: 'cal1' });
    expect(res).toEqual({ created: 0, updated: 0, deleted: 0, pinnedSynced: 1, pinnedFailed: 0, attached: 0, attachFailed: 0 });
  });

  it('an UN-pinned Started block counts as pinned here too (decision 2026-11-30): its missing event is created once, and a steady state then writes nothing', async () => {
    const repo = fakeRepo([pinned({ pinned: false, startedAt: new Date('2026-01-05T08:55:00.000Z') })]);
    const mirror = stubMirror();
    const opts = { now: NOW, horizonEnd: HORIZON, requireStartToTrack: true, requireStartSince: null, mirror };
    expect(await applyDesiredSchedule(repo, 'u1', desired([]), opts)).toMatchObject({ pinnedSynced: 1, deleted: 0 });
    expect(mirror.create).toHaveBeenCalledTimes(1);
    expect(await applyDesiredSchedule(repo, 'u1', desired([]), { ...opts, mirrorSnapshot: snapshot() })).toMatchObject({ pinnedSynced: 0, deleted: 0 });
    expect(mirror.create).toHaveBeenCalledTimes(1);
    expect(mirror.update).not.toHaveBeenCalled();
  });

  it('does not mirror a pinned block without a mirror (local planning)', async () => {
    const repo = fakeRepo([pinned()]);
    const res = await applyDesiredSchedule(repo, 'u1', desired([]), { now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null });
    expect(res).toEqual({ created: 0, updated: 0, deleted: 0, pinnedSynced: 0, pinnedFailed: 0, attached: 0, attachFailed: 0 });
    expect(repo.update).not.toHaveBeenCalled();
  });

  it('does not mirror a pinned block that has already ended', async () => {
    const repo = fakeRepo([pinned()]);
    const mirror = stubMirror();
    const later = Date.parse('2026-01-06T00:00:00.000Z');
    const res = await applyDesiredSchedule(repo, 'u1', desired([]), { now: later, horizonEnd: later + 1, requireStartToTrack: false, requireStartSince: null, mirror });
    expect(mirror.create).not.toHaveBeenCalled();
    expect(res.pinnedSynced).toBe(0);
  });

  describe('a pinned block whose end was moved down to or before now (Stop, completing its task)', () => {
    // Stopped at 09:37: round15 gives 09:30, so the row has already ended while its Google
    // event (as drift listed it this cycle) still runs to 10:00.
    const STOPPED_AT = Date.parse('2026-01-05T09:37:00.000Z');
    const stopped = (over: Partial<DbScheduledBlock> = {}) => pinned({
      googleEventId: 'g1', googleCalendarId: 'cal1', engineKey: 'task:t1:0',
      endsAt: new Date('2026-01-05T09:30:00.000Z'), updatedAt: new Date(STOPPED_AT), ...over,
    });
    const run = (repo: ReturnType<typeof fakeRepo>, mirror: ScheduleMirror, mirrorSnapshot?: ReturnType<typeof snapshot>) =>
      applyDesiredSchedule(repo, 'u1', desired([]), { now: STOPPED_AT, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null, mirror, mirrorSnapshot });

    it('pushes the shortened end while the event still runs past now', async () => {
      const repo = fakeRepo([stopped()]);
      const mirror = stubMirror();
      const res = await run(repo, mirror, snapshot({ updatedAt: Date.parse('2026-01-05T08:00:00.000Z') }));
      expect(mirror.update).toHaveBeenCalledTimes(1);
      expect(mirror.update).toHaveBeenCalledWith(
        expect.objectContaining({ start: Date.parse('2026-01-05T09:00:00.000Z'), end: Date.parse('2026-01-05T09:30:00.000Z') }),
        expect.objectContaining({ id: 'p1' }),
      );
      expect(res.pinnedSynced).toBe(1);
    });

    it('pushes once: an event that already ends at or before now is history', async () => {
      const mirror = stubMirror();
      await run(fakeRepo([stopped()]), mirror, snapshot({ end: Date.parse('2026-01-05T09:30:00.000Z') }));
      await run(fakeRepo([stopped()]), mirror, snapshot({ end: STOPPED_AT })); // ends exactly at now
      await run(fakeRepo([stopped()]), mirror, new Map()); // not listed at all (ends before now)
      expect(mirror.update).not.toHaveBeenCalled();
    });

    it('keeps a newer Google-side edit, and never inserts an event for an ended unmirrored row', async () => {
      const mirror = stubMirror();
      await run(fakeRepo([stopped()]), mirror, snapshot({ updatedAt: STOPPED_AT + 1 }));
      await run(fakeRepo([stopped({ googleEventId: null, googleCalendarId: null })]), mirror, snapshot());
      expect(mirror.update).not.toHaveBeenCalled();
      expect(mirror.create).not.toHaveBeenCalled();
    });
  });

  it('pushes a pinned block whose stored times diverge from the mirror snapshot', async () => {
    const repo = fakeRepo([pinned({
      googleEventId: 'g1', googleCalendarId: 'cal1',
      startsAt: new Date('2026-01-05T13:00:00.000Z'), endsAt: new Date('2026-01-05T14:00:00.000Z'),
    })]);
    const mirror = stubMirror();
    const res = await applyDesiredSchedule(repo, 'u1', desired([]), {
      now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null, mirror, mirrorSnapshot: snapshot(),
    });
    expect(mirror.update).toHaveBeenCalledTimes(1);
    expect(mirror.update).toHaveBeenCalledWith(
      expect.objectContaining({ start: Date.parse('2026-01-05T13:00:00.000Z') }),
      expect.objectContaining({ id: 'p1' }),
    );
    expect(mirror.create).not.toHaveBeenCalled();
    expect(res).toEqual({ created: 0, updated: 0, deleted: 0, pinnedSynced: 1, pinnedFailed: 0, attached: 0, attachFailed: 0 });
  });

  // A row's fraction of a second (its event keeps whole ones) is no app-side move; a whole second is
  // (sameEventTimes). Each edge on its own, both ways.
  it.each([
    [1000, 0, 1], [-1000, 0, 1], [0, 1000, 1], [0, -1000, 1],
    [999, 0, 0], [-999, 0, 0], [0, 999, 0], [0, -999, 0],
  ])('a pinned block off its event by %i ms at the start and %i ms at the end: pushed %i time(s)', async (start, end, pushes) => {
    const base = pinned({ googleEventId: 'g1', googleCalendarId: 'cal1' });
    const repo = fakeRepo([{ ...base, startsAt: new Date(base.startsAt.getTime() + start), endsAt: new Date(base.endsAt.getTime() + end) }]);
    const mirror = stubMirror();
    const res = await applyDesiredSchedule(repo, 'u1', desired([]), {
      now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null, mirror, mirrorSnapshot: snapshot(),
    });
    expect(mirror.update).toHaveBeenCalledTimes(pushes);
    expect(res.pinnedSynced).toBe(pushes);
  });

  it('pushes a pinned block whose title diverges from the mirror snapshot', async () => {
    const repo = fakeRepo([pinned({ googleEventId: 'g1', googleCalendarId: 'cal1', title: 'Renamed' })]);
    const mirror = stubMirror();
    const res = await applyDesiredSchedule(repo, 'u1', desired([]), {
      now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null, mirror, mirrorSnapshot: snapshot(),
    });
    expect(mirror.update).toHaveBeenCalledTimes(1);
    expect(res.pinnedSynced).toBe(1);
  });

  it('makes no mirror call when the snapshot already matches the pinned row (no per-cycle churn)', async () => {
    const repo = fakeRepo([pinned({ googleEventId: 'g1', googleCalendarId: 'cal1' })]);
    const mirror = stubMirror();
    const res = await applyDesiredSchedule(repo, 'u1', desired([]), {
      now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null, mirror, mirrorSnapshot: snapshot(),
    });
    expect(mirror.create).not.toHaveBeenCalled();
    expect(mirror.update).not.toHaveBeenCalled();
    expect(res).toEqual({ created: 0, updated: 0, deleted: 0, pinnedSynced: 0, pinnedFailed: 0, attached: 0, attachFailed: 0 });
  });

  it('does not guess when the cycle observed nothing for the pinned row', async () => {
    const repo = fakeRepo([pinned({ googleEventId: 'g1', googleCalendarId: 'cal1', title: 'Renamed' })]);
    const mirror = stubMirror();
    const res = await applyDesiredSchedule(repo, 'u1', desired([]), {
      now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null, mirror, mirrorSnapshot: new Map(),
    });
    expect(mirror.update).not.toHaveBeenCalled();
    expect(res.pinnedSynced).toBe(0);
  });

  it('does not push a stale title over a Google rename that is newer than the row', async () => {
    // detectDrift compares TIMES only, so a Google-side rename never reaches the row —
    // pushing it back here would silently discard the user's calendar edit.
    const repo = fakeRepo([pinned({
      googleEventId: 'g1', googleCalendarId: 'cal1', title: 'App title',
      updatedAt: new Date('2026-01-05T08:00:00.000Z'),
    })]);
    const mirror = stubMirror();
    const res = await applyDesiredSchedule(repo, 'u1', desired([]), {
      now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null, mirror,
      mirrorSnapshot: snapshot({ title: 'Renamed on Google', updatedAt: Date.parse('2026-01-05T08:30:00.000Z') }),
    });
    expect(mirror.update).not.toHaveBeenCalled();
    expect(res.pinnedSynced).toBe(0);
  });

  it('pushes the title when the row was edited more recently than the Google event', async () => {
    const repo = fakeRepo([pinned({
      googleEventId: 'g1', googleCalendarId: 'cal1', title: 'Renamed in app',
      updatedAt: new Date('2026-01-05T08:30:00.000Z'),
    })]);
    const mirror = stubMirror();
    const res = await applyDesiredSchedule(repo, 'u1', desired([]), {
      now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null, mirror,
      mirrorSnapshot: snapshot({ title: 'App title', updatedAt: Date.parse('2026-01-05T08:00:00.000Z') }),
    });
    expect(mirror.update).toHaveBeenCalledTimes(1);
    expect(mirror.update).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'Renamed in app' }),
      expect.objectContaining({ id: 'p1' }),
    );
    expect(res.pinnedSynced).toBe(1);
  });

  it('isolates a failing pinned row: later rows still sync and the failure is counted', async () => {
    // A deterministically-failing row used to reject the whole pass -> the whole reconcile
    // -> no schedule.updated event, i.e. live updates dead for that user until it was fixed.
    const repo = fakeRepo([pinned({ id: 'p1' }), pinned({ id: 'p2' })]);
    const create = vi.fn(async (block: { id: string }) => {
      if (block.id === 'p1') throw new Error('google 500');
      return { googleEventId: 'g2', googleCalendarId: 'cal1' };
    });
    const mirror = { ...stubMirror(), create } as unknown as ScheduleMirror;

    const res = await applyDesiredSchedule(repo, 'u1', desired([]), { now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null, mirror });

    expect(create).toHaveBeenCalledTimes(2);
    expect(repo.update).toHaveBeenCalledWith('u1', 'p2', { googleEventId: 'g2', googleCalendarId: 'cal1' });
    expect(repo.update).not.toHaveBeenCalledWith('u1', 'p1', expect.anything());
    expect(res).toEqual({ created: 0, updated: 0, deleted: 0, pinnedSynced: 1, pinnedFailed: 1, attached: 0, attachFailed: 0 });
  });

  it('skips a pinned row that belongs to neither a task nor a habit', async () => {
    const repo = fakeRepo([pinned({ taskId: null, habitId: null })]);
    const mirror = stubMirror();
    const res = await applyDesiredSchedule(repo, 'u1', desired([]), { now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null, mirror });
    expect(mirror.create).not.toHaveBeenCalled();
    expect(res.pinnedSynced).toBe(0);
  });
});

/**
 * Engine rows with no external event yet (planned locally before the calendar was linked).
 * The first reconcile after linking can make dozens of sequential inserts, so one rejected
 * insert must not abort the apply, and an insert whose row vanished mid-apply (DELETE
 * /schedule/:id runs outside the replan queue) must not leave an orphan event behind.
 */
describe('applyDesiredSchedule (unmirrored engine rows)', () => {
  /** Mimics @notreclaim/db's NotFoundError (core recognises it by name, see apply.ts). */
  class NotFoundError extends Error {
    constructor(message: string) { super(message); this.name = 'NotFoundError'; }
  }

  const at = (hh: number) => ({
    startsAt: new Date(`2026-01-05T${String(hh).padStart(2, '0')}:00:00.000Z`),
    endsAt: new Date(`2026-01-05T${String(hh).padStart(2, '0')}:30:00.000Z`),
  });
  const ms = (hh: number) => ({ start: at(hh).startsAt.getTime(), end: at(hh).endsAt.getTime() });
  const row = (t: string, hh: number, over: Partial<DbScheduledBlock> = {}) =>
    dbBlock({ id: `b-${t}`, taskId: t, engineKey: `task:${t}:0`, title: t, ...at(hh), ...over });
  const want = (t: string, hh: number) => eBlock({ id: `task:${t}:0`, sourceId: t, title: t, ...ms(hh) });

  /**
   * A mirror that behaves like reconcile's: `update` of a never-mirrored row inserts. Inserts
   * for the block ids in `failing` throw (Google 403/429/5xx); every insert ever attempted is
   * recorded so a test can prove nothing was inserted twice.
   */
  function insertingMirror(opts: { failing?: Set<string>; deleteFails?: boolean } = {}) {
    let n = 0;
    const inserted: string[] = [];
    const create = vi.fn(async (block: { id: string }) => {
      if (opts.failing?.has(block.id)) throw Object.assign(new Error('google 429'), { rowScoped: true });
      inserted.push(block.id);
      return { googleEventId: `g-${++n}`, googleCalendarId: 'cal1' };
    });
    const mirror = {
      create,
      update: vi.fn(async (block: { id: string }, existing: DbScheduledBlock) =>
        existing.googleEventId == null ? create(block) : undefined),
      delete: vi.fn(async (_existing: DbScheduledBlock) => {
        if (opts.deleteFails) throw new Error('google 503');
      }),
    };
    return { mirror: mirror as unknown as ScheduleMirror & typeof mirror, inserted };
  }

  /** The caller's row-scoped predicate for the errors insertingMirror throws (Google answered about one event). */
  const googleAnswered = (err: unknown) => (err as { rowScoped?: boolean }).rowScoped === true;

  /** A repo whose `update` of `goneId` finds the row deleted by a concurrent writer. */
  function vanishingRepo(seed: DbScheduledBlock[], goneId: string) {
    const repo = fakeRepo(seed);
    const real = repo.update.getMockImplementation()!;
    repo.update.mockImplementation(async (u, id, data) => {
      if (id === goneId) {
        await repo.delete(u, id);
        throw new NotFoundError(`ScheduledBlock ${id} not found for user`);
      }
      return real(u, id, data);
    });
    return repo;
  }

  it('B1 unchanged: one failing insert is isolated; the rest of the apply still runs and the row is retried once', async () => {
    const repo = fakeRepo([
      row('t1', 9), row('t2', 10), row('t3', 11),
      row('t9', 15), // stale: no longer desired -> swept
      dbBlock({ id: 'p1', pinned: true, engineKey: null, ...at(16) }),
    ]);
    const plan = desired([want('t1', 9), want('t2', 10), want('t3', 11), want('t4', 12)]);
    const first = insertingMirror({ failing: new Set(['task:t2:0']) });

    const res = await applyDesiredSchedule(repo, 'u1', plan, { now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null, mirror: first.mirror, isRowScoped: googleAnswered });

    expect(res).toEqual({
      created: 1, updated: 0, deleted: 1, pinnedSynced: 1, pinnedFailed: 0, attached: 2, attachFailed: 1,
    });
    const byKey = (k: string) => repo.rows().find((r) => r.engineKey === k)!;
    expect(byKey('task:t1:0').googleEventId).not.toBeNull();
    expect(byKey('task:t2:0').googleEventId).toBeNull(); // left unmirrored, to retry
    expect(byKey('task:t3:0').googleEventId).not.toBeNull(); // later rows still mirrored
    expect(byKey('task:t4:0').googleEventId).not.toBeNull(); // later desired blocks still created
    expect(repo.rows().some((r) => r.id === 'b-t9')).toBe(false); // sweep ran
    expect(repo.rows().find((r) => r.id === 'p1')!.googleEventId).not.toBeNull(); // pinned pass ran

    const second = insertingMirror();
    const again = await applyDesiredSchedule(repo, 'u1', plan, { now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null, mirror: second.mirror });

    expect(again).toEqual({
      created: 0, updated: 0, deleted: 0, pinnedSynced: 0, pinnedFailed: 0, attached: 1, attachFailed: 0,
    });
    expect(second.inserted).toEqual(['task:t2:0']);
    const everInserted = [...first.inserted, ...second.inserted];
    expect(new Set(everInserted).size).toBe(everInserted.length); // nothing inserted twice
    expect(repo.rows().every((r) => r.googleEventId != null)).toBe(true);
  });

  it('B1 changed: a failing insert still moves the row in the DB; it is mirrored next cycle as an unchanged row', async () => {
    const repo = fakeRepo([
      row('t1', 9), row('t2', 14), row('t3', 11), // t2 sits off its desired 10:00 slot
      row('t9', 15),
      dbBlock({ id: 'p1', pinned: true, engineKey: null, ...at(16) }),
    ]);
    const plan = desired([want('t1', 9), want('t2', 10), want('t3', 11), want('t4', 12)]);
    const first = insertingMirror({ failing: new Set(['task:t2:0']) });

    const res = await applyDesiredSchedule(repo, 'u1', plan, { now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null, mirror: first.mirror, isRowScoped: googleAnswered });

    expect(res).toEqual({
      created: 1, updated: 1, deleted: 1, pinnedSynced: 1, pinnedFailed: 0, attached: 2, attachFailed: 1,
    });
    const t2 = repo.rows().find((r) => r.engineKey === 'task:t2:0')!;
    expect(t2.startsAt).toEqual(at(10).startsAt); // the plan itself still applied
    expect(t2.googleEventId).toBeNull();
    expect(repo.rows().find((r) => r.engineKey === 'task:t3:0')!.googleEventId).not.toBeNull();
    expect(repo.rows().find((r) => r.engineKey === 'task:t4:0')!.googleEventId).not.toBeNull();
    expect(repo.rows().some((r) => r.id === 'b-t9')).toBe(false);
    expect(repo.rows().find((r) => r.id === 'p1')!.googleEventId).not.toBeNull();

    const second = insertingMirror();
    const again = await applyDesiredSchedule(repo, 'u1', plan, { now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null, mirror: second.mirror });

    expect(again).toEqual({
      created: 0, updated: 0, deleted: 0, pinnedSynced: 0, pinnedFailed: 0, attached: 1, attachFailed: 0,
    });
    expect(second.inserted).toEqual(['task:t2:0']);
    expect(repo.rows().every((r) => r.googleEventId != null)).toBe(true);
  });

  it('B1 changed: a successful insert stores the ids with the move and counts as updated AND attached', async () => {
    const repo = fakeRepo([row('t1', 14)]);
    const { mirror } = insertingMirror();
    const res = await applyDesiredSchedule(repo, 'u1', desired([want('t1', 9)]), { now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null, mirror });
    expect(res).toEqual({ created: 0, updated: 1, deleted: 0, pinnedSynced: 0, pinnedFailed: 0, attached: 1, attachFailed: 0 });
    expect(repo.update).toHaveBeenCalledTimes(1);
    expect(repo.rows()[0]).toMatchObject({ googleEventId: 'g-1', googleCalendarId: 'cal1', startsAt: at(9).startsAt });
  });

  it('B2 unchanged: a row deleted after its event was inserted gets the event deleted; the apply carries on', async () => {
    const repo = vanishingRepo([row('t1', 9), row('t2', 10), row('t3', 11)], 'b-t2');
    const plan = desired([want('t1', 9), want('t2', 10), want('t3', 11), want('t4', 12)]);
    const { mirror, inserted } = insertingMirror();

    const res = await applyDesiredSchedule(repo, 'u1', plan, { now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null, mirror });

    expect(inserted).toContain('task:t2:0');
    expect(mirror.delete).toHaveBeenCalledTimes(1);
    expect(mirror.delete).toHaveBeenCalledWith(expect.objectContaining({ id: 'b-t2', googleEventId: 'g-2', googleCalendarId: 'cal1' }));
    // Gone is neither an attach nor a failure of the user's plan.
    expect(res).toEqual({ created: 1, updated: 0, deleted: 0, pinnedSynced: 0, pinnedFailed: 0, attached: 2, attachFailed: 0 });
    expect(repo.rows().map((r) => r.engineKey).sort()).toEqual(['task:t1:0', 'task:t3:0', 'task:t4:0']);
    expect(repo.rows().every((r) => r.googleEventId != null)).toBe(true);
  });

  it('B2 unchanged: a failing compensating delete is counted, never thrown', async () => {
    const repo = vanishingRepo([row('t1', 9), row('t2', 10), row('t3', 11)], 'b-t2');
    const plan = desired([want('t1', 9), want('t2', 10), want('t3', 11)]);
    const { mirror } = insertingMirror({ deleteFails: true });

    const res = await applyDesiredSchedule(repo, 'u1', plan, { now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null, mirror });

    expect(mirror.delete).toHaveBeenCalledWith(expect.objectContaining({ id: 'b-t2', googleEventId: 'g-2' }));
    expect(res).toEqual({ created: 0, updated: 0, deleted: 0, pinnedSynced: 0, pinnedFailed: 0, attached: 2, attachFailed: 1 });
    expect(repo.rows().find((r) => r.engineKey === 'task:t3:0')!.googleEventId).not.toBeNull();
  });

  it('B2 changed: a row deleted after its event was inserted gets the event deleted and is not counted as updated', async () => {
    const repo = vanishingRepo([row('t1', 9), row('t2', 14), row('t3', 11)], 'b-t2');
    const plan = desired([want('t1', 9), want('t2', 10), want('t3', 11)]);
    const { mirror } = insertingMirror();

    const res = await applyDesiredSchedule(repo, 'u1', plan, { now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null, mirror });

    expect(mirror.delete).toHaveBeenCalledWith(expect.objectContaining({ id: 'b-t2', googleEventId: 'g-2' }));
    expect(res).toEqual({ created: 0, updated: 0, deleted: 0, pinnedSynced: 0, pinnedFailed: 0, attached: 2, attachFailed: 0 });
  });

  it('B2 changed: a failing compensating delete is counted, never thrown', async () => {
    const repo = vanishingRepo([row('t1', 9), row('t2', 14), row('t3', 11)], 'b-t2');
    const plan = desired([want('t1', 9), want('t2', 10), want('t3', 11)]);
    const { mirror } = insertingMirror({ deleteFails: true });

    const res = await applyDesiredSchedule(repo, 'u1', plan, { now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null, mirror });

    expect(res).toEqual({ created: 0, updated: 0, deleted: 0, pinnedSynced: 0, pinnedFailed: 0, attached: 2, attachFailed: 1 });
  });

  it('B2 pinned: a pinned row deleted after its event was inserted gets the event deleted (neither synced nor failed)', async () => {
    const repo = vanishingRepo([
      dbBlock({ id: 'p1', pinned: true, engineKey: null, ...at(9) }),
      dbBlock({ id: 'p2', pinned: true, engineKey: null, ...at(10) }),
    ], 'p1');
    const { mirror } = insertingMirror();

    const res = await applyDesiredSchedule(repo, 'u1', desired([]), { now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null, mirror });

    expect(mirror.delete).toHaveBeenCalledWith(expect.objectContaining({ id: 'p1', googleEventId: 'g-1' }));
    expect(res).toEqual({ created: 0, updated: 0, deleted: 0, pinnedSynced: 1, pinnedFailed: 0, attached: 0, attachFailed: 0 });
    expect(repo.rows()).toHaveLength(1);
    expect(repo.rows()[0]).toMatchObject({ id: 'p2', googleEventId: 'g-2' });
  });

  it('B2 pinned: a failing compensating delete counts as a pinned failure', async () => {
    const repo = vanishingRepo([dbBlock({ id: 'p1', pinned: true, engineKey: null, ...at(9) })], 'p1');
    const { mirror } = insertingMirror({ deleteFails: true });

    const res = await applyDesiredSchedule(repo, 'u1', desired([]), { now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null, mirror });

    expect(mirror.delete).toHaveBeenCalledTimes(1);
    expect(res).toEqual({ created: 0, updated: 0, deleted: 0, pinnedSynced: 0, pinnedFailed: 1, attached: 0, attachFailed: 0 });
  });

  it('a non-NotFound DB failure after an insert is not mistaken for a vanished row', async () => {
    // Only the external insert is isolated: a DB failure propagates like every other DB
    // write in apply, and the row may still exist, so its event must never be deleted blind.
    const repo = fakeRepo([row('t1', 9), row('t2', 10)]);
    const real = repo.update.getMockImplementation()!;
    repo.update.mockImplementation(async (u, id, data) => {
      if (id === 'b-t1') throw new Error('connection reset');
      return real(u, id, data);
    });
    const { mirror } = insertingMirror();

    await expect(applyDesiredSchedule(repo, 'u1', desired([want('t1', 9), want('t2', 10)]), {
      now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null, mirror,
    })).rejects.toThrow('connection reset');
    expect(mirror.delete).not.toHaveBeenCalled();
  });
});

describe('planLocally', () => {
  const settings = {
    id: 's1', userId: 'u1', timezone: 'utc',
    workingHours: [{ weekday: 1, startMinute: 540, endMinute: 1020 }],
    horizonDays: 1, defaultMinChunkMs: 1_800_000, defaultMaxChunkMs: 1_800_000,
    meetingBufferMs: 0, taskBufferMs: 0,
    createdAt: new Date(0), updatedAt: new Date(0),
  };
  const task = {
    id: 't1', userId: 'u1', title: 'T', priority: 1, durationMs: 1_800_000,
    dueBy: new Date('2026-01-05T17:00:00.000Z'), minChunkMs: 1_800_000, maxChunkMs: 1_800_000,
    categoryId: null, status: 'pending', createdAt: new Date(0), updatedAt: new Date(0),
  };
  function repos(over: Record<string, unknown> = {}) {
    return {
      settings: { getByUserId: async () => settings },
      calendarEvents: { listByUserInRange: async () => [] },
      tasks: { listByUser: async () => [task] },
      habits: { listByUser: async () => [] },
      scheduledBlocks: { listByUserInRange: async () => [] },
      categories: { listByUser: async () => [] },
      ...over,
    } as never;
  }

  it('persists the computed schedule with no mirror and returns the {…,pinned:0,removed:0} shape', async () => {
    const blocks = fakeRepo([]);
    const res = await planLocally(repos(), blocks, 'u1', NOW);
    expect(res.pinned).toBe(0);
    expect(res.removed).toBe(0);
    expect(res.created).toBeGreaterThan(0);
    expect(blocks.rows().every((b) => b.googleEventId === null)).toBe(true);
  });

  it('throws SettingsRequiredError when settings are missing', async () => {
    const blocks = fakeRepo([]);
    await expect(planLocally(repos({ settings: { getByUserId: async () => null } }), blocks, 'u1', NOW))
      .rejects.toBeInstanceOf(SettingsRequiredError);
  });
});

describe('applyDesiredSchedule across time (stale past blocks)', () => {
  it('releases the engineKey from a pinned holder when the engine reissues its key', async () => {
    // e.g. a drag-pinned chunk keeps its key while the engine re-emits task:t1:0 for residual work
    const pinnedHolder = dbBlock({ id: 'p1', pinned: true });
    const repo = fakeRepo([pinnedHolder]);
    const reissued = eBlock({ start: Date.parse('2026-01-05T11:00:00.000Z'), end: Date.parse('2026-01-05T12:00:00.000Z') });
    const res = await applyDesiredSchedule(repo, 'u1', desired([reissued]), { now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null });
    expect(res).toEqual({ created: 1, updated: 0, deleted: 0, pinnedSynced: 0, pinnedFailed: 0, attached: 0, attachFailed: 0 });
    expect(repo.update).toHaveBeenCalledWith('u1', 'p1', { engineKey: null });
    expect(repo.create).toHaveBeenCalledWith('u1', expect.objectContaining({ engineKey: 'task:t1:0' }));
    expect(repo.delete).not.toHaveBeenCalled(); // the pinned row itself is untouched apart from the key release
  });

  const LATER = Date.parse('2026-01-12T00:00:00.000Z'); // a week after the seeded block
  const LATER_HORIZON = LATER + 24 * 60 * 60 * 1000;

  // Manual tracking: an un-started past row never counts as spent, so recycling it costs nothing.
  it('manual tracking: moves a stale past block forward when the engine reuses its key (no unique collision)', async () => {
    const repo = fakeRepo([dbBlock()]); // task:t1:0 placed 2026-01-05, entirely in the past
    const reissued = eBlock({ start: Date.parse('2026-01-12T09:00:00.000Z'), end: Date.parse('2026-01-12T10:00:00.000Z') });
    const res = await applyDesiredSchedule(repo, 'u1', desired([reissued]), { now: LATER, horizonEnd: LATER_HORIZON, requireStartToTrack: true, requireStartSince: null });
    expect(res).toEqual({ created: 0, updated: 1, deleted: 0, pinnedSynced: 0, pinnedFailed: 0, attached: 0, attachFailed: 0 });
    expect(repo.create).not.toHaveBeenCalled();
    expect(repo.update).toHaveBeenCalledWith('u1', 'b1', {
      startsAt: new Date('2026-01-12T09:00:00.000Z'), endsAt: new Date('2026-01-12T10:00:00.000Z'), title: 'A',
    });
  });

  // Stopped in automatic tracking without a Start, unpinned, then manual tracking switched on: the row
  // is an ordinary un-started piece again, and the engine may reuse it.
  it.each([
    ['in the database alone', undefined, {}],
    ['mirrored', 'moved', { googleEventId: 'g-1', googleCalendarId: 'cal1' }],
    ['with its first Google insert in the same write', 'inserted', {}],
  ] as const)('manual tracking: a stopped row moved to a new time loses its mark (%s)', async (_label, how, over) => {
    const repo = fakeRepo([dbBlock({ stoppedAt: new Date('2026-01-05T09:05:00.000Z'), ...over })]);
    const mirror: ScheduleMirror | undefined = how && {
      create: vi.fn(async () => ({ googleEventId: 'g-new', googleCalendarId: 'cal1' })),
      update: vi.fn(async () => (how === 'inserted' ? { googleEventId: 'g-new', googleCalendarId: 'cal1' } : undefined)),
      delete: vi.fn(async () => undefined),
    };
    const reissued = eBlock({ start: Date.parse('2026-01-12T09:00:00.000Z'), end: Date.parse('2026-01-12T10:00:00.000Z') });
    await applyDesiredSchedule(repo, 'u1', desired([reissued]), { now: LATER, horizonEnd: LATER_HORIZON, requireStartToTrack: true, requireStartSince: null, mirror });
    expect(repo.rows()[0]).toMatchObject({ id: 'b1', startsAt: new Date('2026-01-12T09:00:00.000Z'), stoppedAt: null });
  });

  it('a stopped row whose title alone changes keeps its mark', async () => {
    const stoppedAt = new Date('2026-01-05T09:05:00.000Z');
    const repo = fakeRepo([dbBlock({ title: 'Old name', stoppedAt })]);
    await applyDesiredSchedule(repo, 'u1', desired([eBlock({ title: 'New name' })]), { now: NOW, horizonEnd: HORIZON, requireStartToTrack: true, requireStartSince: null });
    expect(repo.rows()[0]).toMatchObject({ title: 'New name', stoppedAt });
  });

  // Automatic tracking: that past row IS tracked time, so it keeps its time and gives its key up.
  it('automatic tracking: a past task row keeps its time and gives its key up; the reissued key is a new row', async () => {
    const repo = fakeRepo([dbBlock()]);
    const reissued = eBlock({ start: Date.parse('2026-01-12T09:00:00.000Z'), end: Date.parse('2026-01-12T10:00:00.000Z') });
    const res = await applyDesiredSchedule(repo, 'u1', desired([reissued]), { now: LATER, horizonEnd: LATER_HORIZON, requireStartToTrack: false, requireStartSince: null });
    expect(res).toEqual({ created: 1, updated: 0, deleted: 0, pinnedSynced: 0, pinnedFailed: 0, attached: 0, attachFailed: 0 });
    expect(repo.update.mock.calls).toEqual([['u1', 'b1', { engineKey: null }]]); // released first, nothing else written to it
    expect(repo.create).toHaveBeenCalledWith('u1', expect.objectContaining({ engineKey: 'task:t1:0', startsAt: new Date('2026-01-12T09:00:00.000Z') }));
    expect(repo.rows().find((r) => r.id === 'b1')).toMatchObject({
      startsAt: new Date('2026-01-05T09:00:00.000Z'), endsAt: new Date('2026-01-05T10:00:00.000Z'), engineKey: null, pinned: false,
    });
  });

  it('manual tracking with kept history: a past row that ended by the switch keeps its time and gives its key up, even with no stable-key offset', async () => {
    const repo = fakeRepo([dbBlock()]); // 2026-01-05 09:00–10:00, task:t1:0
    const reissued = eBlock({ start: Date.parse('2026-01-12T09:00:00.000Z'), end: Date.parse('2026-01-12T10:00:00.000Z') });
    const res = await applyDesiredSchedule(repo, 'u1', desired([reissued]), {
      now: LATER, horizonEnd: LATER_HORIZON, requireStartToTrack: true, requireStartSince: new Date('2026-01-05T12:00:00.000Z'),
    });
    expect(res).toEqual({ created: 1, updated: 0, deleted: 0, pinnedSynced: 0, pinnedFailed: 0, attached: 0, attachFailed: 0 });
    expect(repo.update.mock.calls).toEqual([['u1', 'b1', { engineKey: null }]]);
    expect(repo.rows().find((r) => r.id === 'b1')).toMatchObject({ startsAt: new Date('2026-01-05T09:00:00.000Z') });
  });

  it('automatic tracking: a frozen row whose key release fails is skipped together with the create', async () => {
    const repo = fakeRepo([dbBlock()]);
    repo.update.mockImplementationOnce(async () => { throw Object.assign(new Error('gone'), { name: 'NotFoundError' }); });
    const reissued = eBlock({ start: Date.parse('2026-01-12T09:00:00.000Z'), end: Date.parse('2026-01-12T10:00:00.000Z') });
    const res = await applyDesiredSchedule(repo, 'u1', desired([reissued]), { now: LATER, horizonEnd: LATER_HORIZON, requireStartToTrack: false, requireStartSince: null });
    expect(res).toMatchObject({ created: 0, createFailed: 1 });
    expect(repo.create).not.toHaveBeenCalled(); // the unique key would still be held
  });

  it('automatic tracking: the key release and the new row need no external call, so they land even with the circuit open; the event follows next cycle', async () => {
    const mirrored = (id: string, hh: number) => dbBlock({
      id, taskId: id, engineKey: `task:${id}:0`, googleEventId: `g-${id}`, googleCalendarId: 'cal1',
      startsAt: new Date(`2026-01-12T${hh}:00:00.000Z`), endsAt: new Date(`2026-01-12T${hh}:30:00.000Z`),
    });
    const move = (id: string, hh: number) => eBlock({
      id: `task:${id}:0`, sourceId: id, start: Date.parse(`2026-01-12T${hh}:00:00.000Z`), end: Date.parse(`2026-01-12T${hh}:30:00.000Z`),
    });
    const repo = fakeRepo([mirrored('x1', 13), mirrored('x2', 14), mirrored('x3', 15), dbBlock()]);
    const plan = desired([move('x1', 16), move('x2', 17), move('x3', 18), eBlock({ start: Date.parse('2026-01-12T09:00:00.000Z'), end: Date.parse('2026-01-12T10:00:00.000Z') })]);
    class Answer extends Error { status = 503; }
    let failing = true;
    const mirror: ScheduleMirror = {
      create: vi.fn(async () => ({ googleEventId: 'g-new', googleCalendarId: 'cal1' })),
      update: vi.fn(async () => { if (failing) throw new Answer('503'); return undefined; }),
      delete: vi.fn(async () => undefined),
    };
    const opts = { now: LATER, horizonEnd: LATER_HORIZON, requireStartToTrack: false, requireStartSince: null, mirror, isRowScoped: (e: unknown) => e instanceof Answer, isTransient: (e: unknown) => e instanceof Answer };
    expect(await applyDesiredSchedule(repo, 'u1', plan, opts)).toMatchObject({ created: 1, attachFailed: 1, updateFailed: 3 });
    expect(mirror.create).not.toHaveBeenCalled();
    expect(repo.rows().find((r) => r.id === 'b1')).toMatchObject({ engineKey: null, startsAt: new Date('2026-01-05T09:00:00.000Z') });
    expect(repo.rows().find((r) => r.engineKey === 'task:t1:0')).toMatchObject({ googleEventId: null, startsAt: new Date('2026-01-12T09:00:00.000Z') });
    failing = false;
    expect(await applyDesiredSchedule(repo, 'u1', plan, opts)).toMatchObject({ created: 0, updated: 3, attached: 1 });
    expect(repo.rows().find((r) => r.id === 'b1')).toMatchObject({ startsAt: new Date('2026-01-05T09:00:00.000Z') });
  });

  it('automatic tracking: the engine echo of a running frozen row (passed to it as pinned) is skipped by row id', async () => {
    const repo = fakeRepo([dbBlock()]); // 09:00–10:00, running at 09:30
    const echo = eBlock({ id: 'b1' }); // pinned blocks come back with the row id
    const res = await applyDesiredSchedule(repo, 'u1', desired([echo]), { now: Date.parse('2026-01-05T09:30:00.000Z'), horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null });
    expect(res).toMatchObject({ created: 0, updated: 0, deleted: 0 });
    expect(repo.create).not.toHaveBeenCalled();
  });

  describe('rows beyond the horizon (left there by a reduced horizonDays)', () => {
    // NOW + 1 day horizon; these rows were planned 3 days out under the old, longer horizon.
    const beyond = { startsAt: new Date('2026-01-08T09:00:00.000Z'), endsAt: new Date('2026-01-08T10:00:00.000Z') };
    const opts = (mirror?: ScheduleMirror) => ({ now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null, mirror });

    it('a reissued key moves its row from beyond the horizon instead of colliding on create', async () => {
      const repo = fakeRepo([dbBlock({ ...beyond })]);
      const res = await applyDesiredSchedule(repo, 'u1', desired([eBlock()]), opts());
      expect(res).toMatchObject({ created: 0, updated: 1, deleted: 0 });
      expect(repo.create).not.toHaveBeenCalled();
      expect(repo.rows()).toHaveLength(1);
    });

    it('a key no longer issued is swept like any stale future row, with its event', async () => {
      const repo = fakeRepo([dbBlock({ ...beyond, googleEventId: 'g1', googleCalendarId: 'cal1' })]);
      const mirror: ScheduleMirror = { create: vi.fn(), update: vi.fn(), delete: vi.fn(async () => undefined) };
      const res = await applyDesiredSchedule(repo, 'u1', desired([]), opts(mirror));
      expect(res).toMatchObject({ deleted: 1 });
      expect(mirror.delete).toHaveBeenCalledTimes(1);
    });

    it('a pinned holder beyond the horizon gives a reissued key up; the pinned pass still leaves it alone', async () => {
      const repo = fakeRepo([dbBlock({ ...beyond, pinned: true })]);
      const mirror: ScheduleMirror = {
        create: vi.fn(async () => ({ googleEventId: 'g-new', googleCalendarId: 'cal1' })), update: vi.fn(), delete: vi.fn(),
      };
      const res = await applyDesiredSchedule(repo, 'u1', desired([eBlock()]), opts(mirror));
      expect(res).toMatchObject({ created: 1, pinnedSynced: 0 });
      expect(repo.update).toHaveBeenCalledWith('u1', 'b1', { engineKey: null });
      expect(mirror.create).toHaveBeenCalledTimes(1); // the new block's event only: none for the pinned row beyond the horizon
    });
  });

  const MID_BLOCK = Date.parse('2026-01-05T09:30:00.000Z'); // inside the seeded 09:00–10:00 block

  it('keeps a habit row that has already begun when its key is no longer desired', async () => {
    const repo = fakeRepo([dbBlock({ taskId: null, habitId: 'h1', engineKey: 'habit:h1:day' })]);
    const res = await applyDesiredSchedule(repo, 'u1', desired([]), { now: MID_BLOCK, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null });
    expect(res).toEqual({ created: 0, updated: 0, deleted: 0, pinnedSynced: 0, pinnedFailed: 0, attached: 0, attachFailed: 0 });
    expect(repo.delete).not.toHaveBeenCalled();
  });

  it('manual tracking: still sweeps a TASK row that has begun but is no longer desired', async () => {
    const repo = fakeRepo([dbBlock()]); // task:t1:0, 09:00–10:00, in progress at 09:30
    const res = await applyDesiredSchedule(repo, 'u1', desired([]), { now: MID_BLOCK, horizonEnd: HORIZON, requireStartToTrack: true, requireStartSince: null });
    expect(res).toEqual({ created: 0, updated: 0, deleted: 1, pinnedSynced: 0, pinnedFailed: 0, attached: 0, attachFailed: 0 });
    expect(repo.delete).toHaveBeenCalledWith('u1', 'b1');
  });

  it('automatic tracking: keeps a TASK row that has begun even when it is no longer desired', async () => {
    const repo = fakeRepo([dbBlock()]);
    const res = await applyDesiredSchedule(repo, 'u1', desired([]), { now: MID_BLOCK, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null });
    expect(res).toEqual({ created: 0, updated: 0, deleted: 0, pinnedSynced: 0, pinnedFailed: 0, attached: 0, attachFailed: 0 });
    expect(repo.delete).not.toHaveBeenCalled();
  });

  it('still sweeps a habit row that has NOT begun yet', async () => {
    const repo = fakeRepo([dbBlock({ taskId: null, habitId: 'h1', engineKey: 'habit:h1:day' })]);
    const res = await applyDesiredSchedule(repo, 'u1', desired([]), { now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null });
    expect(res).toEqual({ created: 0, updated: 0, deleted: 1, pinnedSynced: 0, pinnedFailed: 0, attached: 0, attachFailed: 0 });
    expect(repo.delete).toHaveBeenCalledWith('u1', 'b1');
  });

  it('preserves past blocks whose keys are no longer desired (history kept)', async () => {
    const repo = fakeRepo([dbBlock()]); // key task:t1:0 not desired anymore
    const res = await applyDesiredSchedule(repo, 'u1', desired([]), { now: LATER, horizonEnd: LATER_HORIZON, requireStartToTrack: false, requireStartSince: null });
    expect(res).toEqual({ created: 0, updated: 0, deleted: 0, pinnedSynced: 0, pinnedFailed: 0, attached: 0, attachFailed: 0 });
    expect(repo.delete).not.toHaveBeenCalled();
  });
});

describe('replan idempotence across a moving `now`', () => {
  // Regression: today's habit allowed-window used to start at `now`, and the engine keys
  // a capped occurrence by that start — so every replan (including the 5-minute poll)
  // reissued a fresh key and churned the row plus its mirrored Google event.
  it('re-planning unchanged data a few minutes later is a complete no-op', async () => {
    const T0 = Date.parse('2026-01-05T08:00:00.000Z'); // Monday, an hour before working hours
    const T1 = Date.parse('2026-01-05T08:30:00.000Z'); // same day, placement still in the future

    const blocks = fakeRepo([]);
    const repos = {
      ...fakeRepos({
        settings: makeSettings({ horizonDays: 1 }),
        habits: [makeHabit({ eligibleDays: [1], perPeriod: 1 })], // Mondays, once a week
      }),
      // The block store is the live one, so the second plan sees what the first wrote.
      scheduledBlocks: { listByUserInRange: async () => blocks.rows() },
    };

    const first = await planLocally(repos, blocks, 'u1', T0);
    expect(first).toMatchObject({ created: 1, updated: 0, deleted: 0 });

    const second = await planLocally(repos, blocks, 'u1', T1);
    expect(second).toMatchObject({ created: 0, updated: 0, deleted: 0 });
    expect(blocks.rows()).toHaveLength(1);
    // Review 18: the free timeline now spans the whole day, but the habit is still
    // placed at the working-hours start (09:00) rather than at `now` — the engine's
    // middle fallback tier. That is what keeps this replan idempotent: a placement
    // at `now` would be in the past 30 minutes later and get dragged along.
    expect(blocks.rows()[0]!.startsAt).toEqual(new Date('2026-01-05T09:00:00.000Z'));
  });

  // Review 21 replaces the Review 18 trade-off (the same occurrence chasing `now` all
  // day): once a habit block's start has passed it is history — missed or done, the app
  // has no habit-completion concept — so its day is consumed, the engine emits nothing
  // for it, and the row stays exactly where the user last saw it.
  it('freezes a preference-less habit block once its start has passed', async () => {
    // 2026-12-06 (after work): with the working day booked the habit goes after work, so the
    // fixture plans at 18:00 — already inside that band — to get an occurrence starting at `now`
    // (before, 08:00: the whole day's earliest free minute).
    const T0 = Date.parse('2026-01-05T18:00:00.000Z');
    const T1 = Date.parse('2026-01-05T18:30:00.000Z');

    const blocks = fakeRepo([]);
    const repos = {
      ...fakeRepos({
        settings: makeSettings({ horizonDays: 1 }),
        habits: [makeHabit({ eligibleDays: [1], perPeriod: 1 })], // no preferred window
        // A meeting swallowing the entire 09:00–17:00 working day.
        events: [makeEvent({
          startsAt: new Date('2026-01-05T09:00:00.000Z'), endsAt: new Date('2026-01-05T17:00:00.000Z'),
        })],
      }),
      scheduledBlocks: { listByUserInRange: async () => blocks.rows() },
    };

    await planLocally(repos, blocks, 'u1', T0);
    expect(blocks.rows()[0]!.startsAt).toEqual(new Date('2026-01-05T18:00:00.000Z'));

    // Mid-block: begun but not ended, so only the habit rule keeps the row alive.
    const during = await planLocally(repos, blocks, 'u1', Date.parse('2026-01-05T18:15:00.000Z'));
    expect(during).toMatchObject({ created: 0, updated: 0, deleted: 0 });
    expect(blocks.rows()[0]!.startsAt).toEqual(new Date('2026-01-05T18:00:00.000Z'));

    const second = await planLocally(repos, blocks, 'u1', T1);
    expect(second).toMatchObject({ created: 0, updated: 0, deleted: 0 });
    expect(blocks.rows()).toHaveLength(1);
    expect(blocks.rows()[0]!.startsAt).toEqual(new Date('2026-01-05T18:00:00.000Z'));
  });
});

/**
 * One row that fails to save must not abort the user's whole replan — but only errors that
 * belong to ONE row are isolated: the db layer's NotFoundError / ConflictError (matched by
 * name), a foreign-key violation (Prisma P2003: the row's task/habit was deleted meanwhile),
 * and whatever the caller declares row-scoped (`isRowScoped`; Google's reconcile: an API answer
 * about one event). Anything else — the database or the network going away, an unknown error —
 * aborts the apply at that row, as before isolation existed. Write order is unchanged.
 */
describe('applyDesiredSchedule (per-row failure isolation in the diff loop)', () => {
  const at = (hh: number) => ({
    startsAt: new Date(`2026-01-05T${String(hh).padStart(2, '0')}:00:00.000Z`),
    endsAt: new Date(`2026-01-05T${String(hh).padStart(2, '0')}:30:00.000Z`),
  });
  const row = (t: string, hh: number, over: Partial<DbScheduledBlock> = {}) =>
    dbBlock({ id: `b-${t}`, taskId: t, engineKey: `task:${t}:0`, title: t, ...at(hh), ...over });
  const want = (t: string, hh: number) => eBlock({
    id: `task:${t}:0`, sourceId: t, title: t, start: at(hh).startsAt.getTime(), end: at(hh).endsAt.getTime(),
  });
  const mirrored = (t: string, hh: number) => row(t, hh, { googleEventId: `g-${t}`, googleCalendarId: 'cal1' });

  /** The db layer's domain errors, as core sees them (by name, like apply.ts does). */
  const named = (name: string) => Object.assign(new Error(name), { name });
  /** Prisma's error shape, as thrown untranslated by the repository (only P2002/P2025 are translated). */
  const prisma = (code: string, message = `Prisma ${code}`) => Object.assign(new Error(message), { code });
  /** A mirror error the test declares row-scoped through `isRowScoped` (Google: an answer about one event). */
  class RowScoped extends Error {}
  const isRowScoped = (err: unknown) => err instanceof RowScoped;

  /** A recording mirror: every call is logged; the listed block/row ids throw `err`. */
  function failingMirror(fails: { create?: string; update?: string; delete?: string }, err: unknown = new RowScoped('google 404')) {
    const calls: string[] = [];
    let n = 0;
    const mirror = {
      create: vi.fn(async (block: { id: string }, _row?: DbScheduledBlock) => {
        calls.push(`create ${block.id}`);
        if (block.id === fails.create) throw err;
        return { googleEventId: `g-new-${++n}`, googleCalendarId: 'cal1' };
      }),
      update: vi.fn(async (_block: { id: string }, existing: DbScheduledBlock) => {
        calls.push(`update ${existing.id}`);
        if (existing.id === fails.update) throw err;
        return undefined;
      }),
      delete: vi.fn(async (existing: DbScheduledBlock) => {
        calls.push(`delete ${existing.id}`);
        if (existing.id === fails.delete) throw err;
      }),
    };
    return { mirror: mirror as unknown as ScheduleMirror & typeof mirror, calls };
  }

  /** fakeRepo whose `method` throws `err` for one id (create: for one engineKey), recording every write. */
  function failingRepo(seed: DbScheduledBlock[], method: 'create' | 'update' | 'delete', failId: string, err: unknown) {
    const repo = fakeRepo(seed);
    const writes: string[] = [];
    const realCreate = repo.create.getMockImplementation()!;
    const realUpdate = repo.update.getMockImplementation()!;
    const realDelete = repo.delete.getMockImplementation()!;
    repo.create.mockImplementation(async (u, data) => {
      writes.push(`create ${data.engineKey}`);
      if (method === 'create' && (failId === '*' || data.engineKey === failId)) throw err;
      return realCreate(u, data);
    });
    repo.update.mockImplementation(async (u, id, data) => {
      writes.push(`update ${id}`);
      if (method === 'update' && (failId === '*' || id === failId)) throw err;
      return realUpdate(u, id, data);
    });
    repo.delete.mockImplementation(async (u, id) => {
      writes.push(`delete ${id}`);
      if (method === 'delete' && (failId === '*' || id === failId)) throw err;
      return realDelete(u, id);
    });
    return { repo, writes };
  }

  it('a create that hits a foreign key (its task was just deleted) is skipped and counted; everything else applies', async () => {
    const { repo, writes } = failingRepo([row('t1', 14), row('t9', 15)], 'create', 'task:t3:0', prisma('P2003'));
    const plan = desired([want('t1', 9), want('t2', 10), want('t3', 11), want('t4', 12)]);

    const res = await applyDesiredSchedule(repo, 'u1', plan, { now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null });

    expect(res).toMatchObject({
      created: 2, updated: 1, deleted: 1, pinnedSynced: 0, pinnedFailed: 0, attached: 0, attachFailed: 0, createFailed: 1,
    });
    // The sweep, then the moves, then the new blocks. Changed on purpose 2026-11-29 (Review A): the sweep now runs FIRST (a stale row only vacates a range; moves go in dependency order). Was: ['update b-t1', 'delete b-t9', …].
    expect(writes).toEqual(['delete b-t9', 'update b-t1', 'create task:t2:0', 'create task:t3:0', 'create task:t4:0']);
    expect(repo.rows().map((r) => r.engineKey).sort()).toEqual(['task:t1:0', 'task:t2:0', 'task:t4:0']);
  });

  it.each([
    ['NotFoundError (the row went with its deleted task)', named('NotFoundError')],
    ['ConflictError', named('ConflictError')],
    ['a foreign-key violation (P2003)', prisma('P2003')],
  ])('a DB update failing with %s is isolated', async (_name, err) => {
    const { repo, writes } = failingRepo([row('t1', 14), row('t2', 15), row('t3', 16)], 'update', 'b-t2', err);

    const res = await applyDesiredSchedule(repo, 'u1', desired([want('t1', 9), want('t2', 10), want('t3', 11)]), { now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null });

    expect(res).toMatchObject({ updated: 2, updateFailed: 1 });
    expect(writes).toEqual(['update b-t1', 'update b-t2', 'update b-t3']);
  });

  it.each([
    ['the database is unreachable (P1001)', prisma('P1001', "Can't reach database server")],
    ['a connection reset', new Error('connection reset')],
    ['an unknown error', new Error('boom')],
  ])('a DB update failing because %s aborts the apply at the first row', async (_name, err) => {
    const { repo, writes } = failingRepo([row('t1', 14), row('t2', 15), row('t3', 16)], 'update', '*', err);

    await expect(applyDesiredSchedule(repo, 'u1', desired([want('t1', 9), want('t2', 10), want('t3', 11)]), {
      now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null, isRowScoped: () => false,
    })).rejects.toBe(err);
    expect(writes).toEqual(['update b-t1']);
  });

  it('a DB failure aborts even when the mirror declares its own errors row-scoped (no Google call for later rows)', async () => {
    const down = prisma('P1001');
    const { repo } = failingRepo([mirrored('t1', 14), mirrored('t2', 15), mirrored('t3', 16)], 'update', '*', down);
    const { mirror, calls } = failingMirror({});

    await expect(applyDesiredSchedule(repo, 'u1', desired([want('t1', 9), want('t2', 10), want('t3', 11)]), {
      now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null, mirror, isRowScoped,
    })).rejects.toBe(down);
    expect(calls).toEqual(['update b-t1']); // exactly one Google push, then stop
  });

  it('a row-scoped Google insert failure for a new block still saves its row (app first), unmirrored and counted attachFailed; the next cycle sends it', async () => {
    const repo = fakeRepo([]);
    const { mirror, calls } = failingMirror({ create: 'task:t2:0' });
    const opts = { now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null, mirror, isRowScoped };

    const res = await applyDesiredSchedule(repo, 'u1', desired([want('t1', 9), want('t2', 10), want('t3', 11)]), opts);

    expect(res).toEqual({ created: 3, updated: 0, deleted: 0, pinnedSynced: 0, pinnedFailed: 0, attached: 0, attachFailed: 1 });
    expect(calls).toEqual(['create task:t1:0', 'create task:t2:0', 'create task:t3:0']);
    expect(repo.rows().map((r) => [r.engineKey, r.googleEventId])).toEqual([
      ['task:t1:0', 'g-new-1'], ['task:t2:0', null], ['task:t3:0', 'g-new-2'],
    ]);
    // Each insert names the row it belongs to (its event id is derived from it).
    expect(mirror.create.mock.calls.map(([, row]) => (row as DbScheduledBlock | undefined)?.engineKey)).toEqual(['task:t1:0', 'task:t2:0', 'task:t3:0']);

    const next = await applyDesiredSchedule(repo, 'u1', desired([want('t1', 9), want('t2', 10), want('t3', 11)]), { ...opts, mirror: failingMirror({}).mirror });
    expect(next).toMatchObject({ created: 0, attached: 1, attachFailed: 0 });
    expect(repo.rows().every((r) => r.googleEventId != null)).toBe(true);
  });

  it('a never-mirrored changed row whose insert AND move both fail is counted once, as updateFailed', async () => {
    // The insert failing alone counts as attachFailed (the move still lands); when the move
    // fails too, the row's plan did not apply at all — that is the one failure reported.
    const { repo } = failingRepo([row('t1', 14), row('t2', 15)], 'update', 'b-t1', named('NotFoundError'));
    const { mirror } = failingMirror({ update: 'b-t1' });

    const res = await applyDesiredSchedule(repo, 'u1', desired([want('t1', 9), want('t2', 10)]), { now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null, mirror, isRowScoped });

    expect(res).toEqual({
      created: 0, updated: 1, deleted: 0, pinnedSynced: 0, pinnedFailed: 0, attached: 0, attachFailed: 0, updateFailed: 1,
    });
  });

  // App first: a new block's row is saved BEFORE its Google insert, so a create the database
  // refuses never reaches Google — there is no just-inserted event to take back any more.
  it.each([
    ['a foreign-key violation (its task was just deleted)', prisma('P2003')],
    ['a unique-key conflict', named('ConflictError')],
  ])('a create rejected by %s makes no Google call for that block; the others are saved and sent', async (_name, err) => {
    const { repo } = failingRepo([], 'create', 'task:t2:0', err);
    const { mirror, calls } = failingMirror({});

    const res = await applyDesiredSchedule(repo, 'u1', desired([want('t1', 9), want('t2', 10), want('t3', 11)]), { now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null, mirror, isRowScoped });

    expect(res).toMatchObject({ created: 2, createFailed: 1, attachFailed: 0 });
    expect(calls).toEqual(['create task:t1:0', 'create task:t3:0']);
    expect(mirror.delete).not.toHaveBeenCalled();
  });

  it('a create that fails for any other reason aborts the apply before any Google insert for it', async () => {
    const lost = new Error('connection reset');
    const { repo } = failingRepo([], 'create', 'task:t1:0', lost);
    const { mirror, calls } = failingMirror({});
    await expect(applyDesiredSchedule(repo, 'u1', desired([want('t1', 9)]), { now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null, mirror, isRowScoped }))
      .rejects.toBe(lost);
    expect(calls).toEqual([]);
  });

  it('a mirrored row whose Google move succeeded but whose row is gone (NotFound) gets its event deleted', async () => {
    const { repo } = failingRepo([mirrored('t1', 14), mirrored('t2', 15)], 'update', 'b-t1', named('NotFoundError'));
    const { mirror, calls } = failingMirror({});

    const res = await applyDesiredSchedule(repo, 'u1', desired([want('t1', 9), want('t2', 10)]), { now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null, mirror, isRowScoped });

    expect(res).toMatchObject({ updated: 1, updateFailed: 1 });
    expect(calls).toEqual(['update b-t1', 'delete b-t1', 'update b-t2']);
    expect(mirror.delete).toHaveBeenCalledWith(expect.objectContaining({ id: 'b-t1', googleEventId: 'g-t1' }));
  });

  it('a mirrored row whose move failed for another row-scoped reason keeps its event', async () => {
    const { repo } = failingRepo([mirrored('t1', 14)], 'update', 'b-t1', named('ConflictError'));
    const { mirror } = failingMirror({});
    const res = await applyDesiredSchedule(repo, 'u1', desired([want('t1', 9)]), { now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null, mirror, isRowScoped });
    expect(res).toMatchObject({ updateFailed: 1 });
    expect(mirror.delete).not.toHaveBeenCalled();
  });

  it('a row-scoped Google update failure leaves that row untouched in the DB and is counted; later rows still move', async () => {
    const repo = fakeRepo([mirrored('t1', 14), mirrored('t2', 15), mirrored('t3', 16)]);
    const { mirror, calls } = failingMirror({ update: 'b-t2' });

    const res = await applyDesiredSchedule(repo, 'u1', desired([want('t1', 9), want('t2', 10), want('t3', 11)]), { now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null, mirror, isRowScoped });

    expect(res).toEqual({
      created: 0, updated: 2, deleted: 0, pinnedSynced: 0, pinnedFailed: 0, attached: 0, attachFailed: 0, updateFailed: 1,
    });
    expect(calls).toEqual(['update b-t1', 'update b-t2', 'update b-t3']);
    expect(repo.update.mock.calls.map((c) => c[1])).toEqual(['b-t1', 'b-t3']);
    expect(repo.rows().find((r) => r.id === 'b-t2')!.startsAt).toEqual(at(15).startsAt);
  });

  it('a row-scoped Google delete failure in the sweep keeps that row (and its event) and is counted', async () => {
    const repo = fakeRepo([mirrored('t7', 13), mirrored('t8', 14), mirrored('t9', 15)]);
    const { mirror, calls } = failingMirror({ delete: 'b-t8' });

    const res = await applyDesiredSchedule(repo, 'u1', desired([]), { now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null, mirror, isRowScoped });

    expect(res).toEqual({
      created: 0, updated: 0, deleted: 2, pinnedSynced: 0, pinnedFailed: 0, attached: 0, attachFailed: 0, deleteFailed: 1,
    });
    expect(calls).toEqual(['delete b-t7', 'delete b-t8', 'delete b-t9']);
    expect(repo.rows().map((r) => r.id)).toEqual(['b-t8']);
  });

  it('a DB delete in the sweep that finds the row gone (NotFound) is counted; the other stale rows go', async () => {
    const { repo } = failingRepo([row('t7', 13), row('t8', 14), row('t9', 15)], 'delete', 'b-t8', named('NotFoundError'));

    const res = await applyDesiredSchedule(repo, 'u1', desired([]), { now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null });

    expect(res).toMatchObject({ deleted: 2, deleteFailed: 1 });
  });

  it('a mirror error that is not declared row-scoped aborts: update, create, sweep delete', async () => {
    const offline = new TypeError('fetch failed');
    const upd = failingMirror({ update: 'b-t1' }, offline);
    await expect(applyDesiredSchedule(fakeRepo([mirrored('t1', 14), mirrored('t2', 15)]), 'u1', desired([want('t1', 9), want('t2', 10)]), {
      now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null, mirror: upd.mirror, isRowScoped,
    })).rejects.toBe(offline);
    expect(upd.calls).toEqual(['update b-t1']);
    const create = failingMirror({ create: 'task:t1:0' }, offline);
    await expect(applyDesiredSchedule(fakeRepo([]), 'u1', desired([want('t1', 9), want('t2', 10)]), {
      now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null, mirror: create.mirror, isRowScoped,
    })).rejects.toBe(offline);
    expect(create.calls).toEqual(['create task:t1:0']);
    const sweep = failingMirror({ delete: 'b-t8' }, offline);
    await expect(applyDesiredSchedule(fakeRepo([mirrored('t8', 14), mirrored('t9', 15)]), 'u1', desired([]), {
      now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null, mirror: sweep.mirror, isRowScoped,
    })).rejects.toBe(offline);
    expect(sweep.calls).toEqual(['delete b-t8']);
  });

  it('a non-row-scoped error on a first insert aborts too (unchanged and changed never-mirrored rows, and storing the ids)', async () => {
    const offline = new TypeError('fetch failed');
    // Unchanged row with no event yet: the attach insert (mirror.create) throws.
    const unchanged = failingMirror({ create: 'task:t1:0' }, offline);
    await expect(applyDesiredSchedule(fakeRepo([row('t1', 9), row('t2', 10)]), 'u1', desired([want('t1', 9), want('t2', 10)]), {
      now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null, mirror: unchanged.mirror, isRowScoped,
    })).rejects.toBe(offline);
    expect(unchanged.calls).toEqual(['create task:t1:0']);
    // Changed row with no event yet: the inserting mirror.update throws.
    const changed = failingMirror({ update: 'b-t1' }, offline);
    const repoB = fakeRepo([row('t1', 14), row('t2', 15)]);
    await expect(applyDesiredSchedule(repoB, 'u1', desired([want('t1', 9), want('t2', 10)]), {
      now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null, mirror: changed.mirror, isRowScoped,
    })).rejects.toBe(offline);
    expect(repoB.update).not.toHaveBeenCalled(); // not even the plan's own move went through
    // Storing the inserted ids hits the database going away.
    const down = prisma('P1001');
    const repoC = fakeRepo([row('t1', 9), row('t2', 10)]);
    repoC.update.mockImplementation(async () => { throw down; });
    await expect(applyDesiredSchedule(repoC, 'u1', desired([want('t1', 9), want('t2', 10)]), {
      now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null, mirror: failingMirror({}).mirror, isRowScoped,
    })).rejects.toBe(down);
  });
});

/**
 * Every failure apply isolates (counted, not thrown) is also REPORTED through `onRowFailure`,
 * with the row and the error, so the caller can log it: a row that fails every cycle must not
 * be invisible. The counts themselves never carry error objects.
 */
describe('applyDesiredSchedule reports isolated row failures', () => {
  const at = (hh: number) => ({
    startsAt: new Date(`2026-01-05T${String(hh).padStart(2, '0')}:00:00.000Z`),
    endsAt: new Date(`2026-01-05T${String(hh).padStart(2, '0')}:30:00.000Z`),
  });
  const row = (t: string, hh: number, over: Partial<DbScheduledBlock> = {}) =>
    dbBlock({ id: `b-${t}`, taskId: t, engineKey: `task:${t}:0`, title: t, ...at(hh), ...over });
  const want = (t: string, hh: number) => eBlock({
    id: `task:${t}:0`, sourceId: t, title: t, start: at(hh).startsAt.getTime(), end: at(hh).endsAt.getTime(),
  });
  class RowScoped extends Error {}
  const isRowScoped = (err: unknown) => err instanceof RowScoped;

  it('one report per isolated failure, with its kind, row and error; none on a clean run', async () => {
    const repo = fakeRepo([
      row('t1', 14, { googleEventId: 'g-t1', googleCalendarId: 'cal1' }), // move fails on Google
      row('t2', 10), // unchanged, never mirrored: its first insert fails
      row('t9', 15, { googleEventId: 'g-t9', googleCalendarId: 'cal1' }), // stale: its event delete fails
      dbBlock({ id: 'p1', pinned: true, engineKey: null, ...at(16) }), // pinned, never mirrored: insert fails
    ]);
    const errors = {
      update: new RowScoped('google 403'), attach: new RowScoped('google 429'), create: new RowScoped('google 400'),
      delete: new RowScoped('google 410'), pinned: new Error('google 500'),
    };
    const mirror = {
      create: vi.fn(async (block: { id: string }) => {
        if (block.id === 'task:t2:0') throw errors.attach;
        if (block.id === 'task:t3:0') throw errors.create;
        if (block.id === 'p1') throw errors.pinned;
        return { googleEventId: 'g-x', googleCalendarId: 'cal1' };
      }),
      update: vi.fn(async () => { throw errors.update; }),
      delete: vi.fn(async () => { throw errors.delete; }),
    } as unknown as ScheduleMirror;
    const reports: unknown[] = [];

    const res = await applyDesiredSchedule(repo, 'u1', desired([want('t1', 9), want('t2', 10), want('t3', 11)]), {
      now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null, mirror, isRowScoped, onRowFailure: (f) => reports.push(f),
    });

    // t3's row is saved first (app first): its failed insert is an 'attach' failure of that row.
    expect(res).toMatchObject({ updateFailed: 1, attachFailed: 2, created: 1, deleteFailed: 1, pinnedFailed: 1 });
    expect(res).not.toHaveProperty('createFailed');
    expect(reports).toEqual([
      // The sweep, then the moves, then the new blocks. Changed on purpose 2026-11-29 (Review A): the sweep now runs FIRST (a stale row only vacates a range; moves go in dependency order). Was: update, attach, delete, ….
      { kind: 'delete', blockId: 'b-t9', engineKey: 'task:t9:0', error: errors.delete },
      { kind: 'update', blockId: 'b-t1', engineKey: 'task:t1:0', error: errors.update },
      { kind: 'attach', blockId: 'b-t2', engineKey: 'task:t2:0', error: errors.attach },
      { kind: 'attach', blockId: 'new-5', engineKey: 'task:t3:0', error: errors.create },
      { kind: 'pinned', blockId: 'p1', engineKey: null, error: errors.pinned },
    ]);
    expect(JSON.stringify(res)).not.toContain('google'); // the counts carry no error objects

    const clean: unknown[] = [];
    await applyDesiredSchedule(fakeRepo([]), 'u1', desired([want('t1', 9)]), { now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null, onRowFailure: (f) => clean.push(f) });
    expect(clean).toEqual([]);
  });

  it('planLocally forwards its onRowFailure to apply', async () => {
    const repo = fakeRepo([]);
    repo.create.mockImplementation(async () => { throw Object.assign(new Error('fk'), { code: 'P2003' }); });
    const reports: unknown[] = [];
    const repos = fakeRepos({ settings: makeSettings({ horizonDays: 1 }), tasks: [makeTask({ id: 't1' })] });

    const res = await planLocally(repos, repo, 'u1', NOW, undefined, (f) => reports.push(f));

    expect(res).toMatchObject({ createFailed: 1 });
    expect(reports).toEqual([expect.objectContaining({ kind: 'create', engineKey: 'task:t1:0' })]);
  });
});

/**
 * A row-scoped error the caller marks transient (Google: a 5xx or 429 answer) is isolated —
 * but a run of them means Google itself is struggling, and each further call holds the user's
 * lock (and may even have been applied on Google's side). On the THIRD consecutive transient
 * failure the "circuit opens": the apply makes no further external call, skips (and counts as
 * failed) every remaining step that needs one, still does the steps that need none, and
 * RETURNS — so the caller still announces the result, and the next cycle retries.
 * The streak: only transient failures count; a successful external call resets it; other
 * isolated failures leave it unchanged. One streak per apply (diff loop, first inserts, sweep);
 * the pinned pass honours the open circuit.
 */
describe('applyDesiredSchedule: a streak of transient external failures opens the circuit', () => {
  const at = (hh: number) => ({
    startsAt: new Date(`2026-01-05T${String(hh).padStart(2, '0')}:00:00.000Z`),
    endsAt: new Date(`2026-01-05T${String(hh).padStart(2, '0')}:30:00.000Z`),
  });
  const row = (t: string, hh: number, over: Partial<DbScheduledBlock> = {}) =>
    dbBlock({ id: `b-${t}`, taskId: t, engineKey: `task:${t}:0`, title: t, ...at(hh), ...over });
  const mirrored = (t: string, hh: number) => row(t, hh, { googleEventId: `g-${t}`, googleCalendarId: 'cal1' });
  const want = (t: string, hh: number) => eBlock({
    id: `task:${t}:0`, sourceId: t, title: t, start: at(hh).startsAt.getTime(), end: at(hh).endsAt.getTime(),
  });
  /** Stand-ins for Google answers: `status` decides row-scoped (any) and transient (5xx/429). */
  class Answer extends Error { constructor(readonly status: number) { super(`google ${status}`); } }
  const isRowScoped = (err: unknown) => err instanceof Answer;
  const isTransient = (err: unknown) => err instanceof Answer && (err.status === 429 || err.status >= 500);

  /**
   * A mirror whose n-th external call answers outcomes[n] (a status to throw, or 'ok'); once the
   * script runs out every call succeeds — or throws `after` when given (proves no call is made).
   * Like reconcile's, deleting a row with no event makes no external call (not recorded).
   */
  function scripted(outcomes: Array<number | 'ok'>, after?: Error) {
    let n = 0;
    const calls: string[] = [];
    const next = (label: string) => {
      calls.push(label);
      const o = n < outcomes.length ? outcomes[n] : 'ok';
      n += 1;
      if (n > outcomes.length && after) throw after;
      if (o !== 'ok') throw new Answer(o!);
    };
    const mirror = {
      create: vi.fn(async (block: { id: string }) => { next(`create ${block.id}`); return { googleEventId: `g-${block.id}`, googleCalendarId: 'cal1' }; }),
      update: vi.fn(async (block: { id: string }, existing: DbScheduledBlock) => {
        next(`update ${existing.id}`);
        return existing.googleEventId == null ? { googleEventId: `g-${block.id}`, googleCalendarId: 'cal1' } : undefined;
      }),
      delete: vi.fn(async (existing: DbScheduledBlock) => { if (existing.googleEventId) next(`delete ${existing.id}`); }),
    } as unknown as ScheduleMirror;
    return { mirror, calls };
  }
  const five = () => [mirrored('t1', 13), mirrored('t2', 14), mirrored('t3', 15), mirrored('t4', 16), mirrored('t5', 17)];
  const moved = () => desired(['t1', 't2', 't3', 't4', 't5'].map((t, i) => want(t, 8 + i)));
  const opts = (mirror: ScheduleMirror, extra: Partial<Parameters<typeof applyDesiredSchedule>[3]> = {}) =>
    ({ now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null, mirror, isRowScoped, isTransient, ...extra });

  it('two transient failures, then a success, then two more: all attempted and isolated (the success resets the streak)', async () => {
    const { mirror, calls } = scripted([500, 503, 'ok', 429, 500]);
    const res = await applyDesiredSchedule(fakeRepo(five()), 'u1', moved(), opts(mirror));
    expect(res).toMatchObject({ updated: 1, updateFailed: 4 });
    expect(calls).toHaveLength(5);
  });

  it('three consecutive transient failures open the circuit: no further call, the rest skipped and counted, the apply returns', async () => {
    const { mirror, calls } = scripted([500, 502, 503]);
    const reports: Array<{ kind: string }> = [];
    const res = await applyDesiredSchedule(fakeRepo(five()), 'u1', moved(), opts(mirror, { onRowFailure: (f) => reports.push(f) }));
    expect(res).toMatchObject({ updated: 0, updateFailed: 5 });
    expect(calls).toEqual(['update b-t1', 'update b-t2', 'update b-t3']);
    expect(reports.map((r) => r.kind)).toEqual(['update', 'update', 'circuit-open', 'update']);
    expect(reports[2]).toMatchObject({ kind: 'circuit-open', blockId: null, engineKey: null, error: { status: 503 } });
  });

  it('once the circuit is open no external call is made at all, so nothing later can fail fatally', async () => {
    const { mirror, calls } = scripted([500, 500, 500], new TypeError('fetch failed'));
    const res = await applyDesiredSchedule(fakeRepo(five()), 'u1', moved(), opts(mirror));
    expect(res).toMatchObject({ updateFailed: 5 });
    expect(calls).toHaveLength(3);
  });

  it('429, 429, 403, 429: the 403 neither counts nor resets, so the fourth call opens the circuit', async () => {
    const { mirror, calls } = scripted([429, 429, 403, 429]);
    const res = await applyDesiredSchedule(fakeRepo(five()), 'u1', moved(), opts(mirror));
    expect(res).toMatchObject({ updated: 0, updateFailed: 5 });
    expect(calls).toHaveLength(4);
  });

  it('one streak per apply: a move 429, a first-insert 500 and a new block\'s insert 500 in a row open the circuit there', async () => {
    const repo = fakeRepo([row('t1', 8) /* unchanged, never mirrored */, mirrored('t2', 14)]);
    const { mirror, calls } = scripted([429, 500, 500]);
    const res = await applyDesiredSchedule(repo, 'u1', desired([want('t1', 8), want('t2', 9), want('t3', 10), want('t4', 11)]), opts(mirror));
    // t3 and t4 are saved (app first; they overlap no refused row); t3's insert failed, t4's was
    // skipped by the open circuit. Mirrored rows' moves run first, then never-mirrored rows, then creates.
    expect(res).toMatchObject({ created: 2, attachFailed: 3, updateFailed: 1 });
    expect(res).not.toHaveProperty('createFailed');
    expect(calls).toEqual(['update b-t2', 'create task:t1:0', 'create task:t3:0']);
  });

  it('a successful create resets the streak', async () => {
    // Two moves fail, the first new block's insert succeeds (reset), the next two fail: all five attempted.
    // (Creates now run after every move, so the create sits between the moves and two later creates.)
    const repo = fakeRepo([mirrored('t1', 13), mirrored('t2', 14)]);
    const { mirror, calls } = scripted([503, 503, 'ok', 503, 503]);
    const res = await applyDesiredSchedule(repo, 'u1', desired([want('t1', 8), want('t2', 9), want('t3', 10), want('t4', 11), want('t5', 12)]), opts(mirror));
    expect(res).toMatchObject({ created: 3, updateFailed: 2, attachFailed: 2 });
    expect(calls).toHaveLength(5);
  });

  it('sweep deletes count toward the streak, and a successful one resets it', async () => {
    const stale = () => [mirrored('s1', 18), mirrored('s2', 19), mirrored('s3', 20)];
    // 503, 503 in the loop; the sweep's first delete succeeds (reset), then two more 503s: all attempted.
    const reset = scripted([503, 503, 'ok', 503, 503]);
    const r1 = await applyDesiredSchedule(fakeRepo([mirrored('t1', 13), mirrored('t2', 14), ...stale()]), 'u1', desired([want('t1', 8), want('t2', 9)]), opts(reset.mirror));
    expect(r1).toMatchObject({ updateFailed: 2, deleted: 1, deleteFailed: 2 });
    expect(reset.calls).toHaveLength(5);
    // Three sweep deletes failing in a row open the circuit: the pinned pass makes no call.
    const open = scripted([503, 503, 503]);
    const pinned = dbBlock({ id: 'p1', pinned: true, engineKey: null, ...at(21) });
    const r2 = await applyDesiredSchedule(fakeRepo([...stale(), mirrored('s4', 22), pinned]), 'u1', desired([]), opts(open.mirror));
    expect(r2).toMatchObject({ deleted: 0, deleteFailed: 4, pinnedSynced: 0, pinnedFailed: 1 });
    expect(open.calls).toEqual(['delete b-s1', 'delete b-s2', 'delete b-s3']);
  });

  it('the probe: three rows always 503 with unchanged rows between them — the apply finishes without Google, then the next cycle applies everything', async () => {
    const repo = fakeRepo([
      mirrored('f1', 13), mirrored('u1', 9), mirrored('f2', 14), mirrored('u2', 11), mirrored('f3', 15),
      row('c1', 20), // changed, never mirrored: its DB move needs no Google call
      row('a1', 22), // unchanged, never mirrored: only its first insert, which needs Google
      row('s1', 17), // stale, no event: swept without Google
      mirrored('m1', 18), // stale, mirrored: its Google delete would be needed
      dbBlock({ id: 'p1', pinned: true, engineKey: null, ...at(19) }), // pinned, never mirrored
    ]);
    const plan = desired([want('f1', 8), want('u1', 9), want('f2', 10), want('u2', 11), want('f3', 12), want('c1', 21), want('a1', 22), want('n1', 16)]);
    const sick = scripted([503, 503, 503], new TypeError('a call after the circuit opened'));

    const res = await applyDesiredSchedule(repo, 'u1', plan, opts(sick.mirror));

    // Changed on purpose 2026-11-29 (Review A): the sweep now runs FIRST (a stale row only vacates a range; moves go in dependency order). Was: ['update b-f1', 'update b-f2', 'update b-f3'].
    expect(sick.calls).toEqual(['delete b-m1', 'update b-f1', 'update b-f2']);
    expect(res).toEqual({
      created: 1, updated: 1, deleted: 1, pinnedSynced: 0, pinnedFailed: 1, attached: 0, attachFailed: 3, // c1's, a1's and the new n1's inserts
      updateFailed: 3, deleteFailed: 1,
    });
    expect(repo.rows().find((r) => r.id === 'b-a1')!.googleEventId).toBeNull();
    expect(repo.rows().find((r) => r.id === 'b-c1')!.startsAt).toEqual(at(21).startsAt); // DB-only move done
    expect(repo.rows().some((r) => r.id === 'b-s1')).toBe(false); // swept
    expect(repo.rows().some((r) => r.id === 'b-m1')).toBe(true); // its Google delete was needed: kept
    expect(repo.rows().find((r) => r.id === 'b-f1')!.startsAt).toEqual(at(13).startsAt); // no DB write without Google

    const healthy = scripted([]);
    const next = await applyDesiredSchedule(repo, 'u1', plan, opts(healthy.mirror));
    expect(next).toEqual({
      created: 0, updated: 3, deleted: 1, pinnedSynced: 1, pinnedFailed: 0, attached: 3, attachFailed: 0, // c1, a1 and n1
    });
    expect(repo.rows().find((r) => r.id === 'b-a1')!.googleEventId).toBe('g-task:a1:0');
  });

  it('with the circuit open, a stale row without an event (null or empty id) is still swept: deleting it is no external call', async () => {
    const { mirror, calls } = scripted([503, 503, 503], new TypeError('a call after the circuit opened'));
    const stale = [row('s1', 20), row('s2', 21, { googleEventId: '' })];
    const repo = fakeRepo([...five(), ...stale]);
    const res = await applyDesiredSchedule(repo, 'u1', moved(), opts(mirror));
    expect(calls).toHaveLength(3);
    expect(res).toMatchObject({ deleted: 2, updateFailed: 5 });
    expect(res).not.toHaveProperty('deleteFailed');
  });

  it('a single transient failure on a first insert is still isolated', async () => {
    const { mirror } = scripted([429]);
    const res = await applyDesiredSchedule(fakeRepo([row('t1', 8), row('t2', 9)]), 'u1', desired([want('t1', 8), want('t2', 9)]), opts(mirror));
    expect(res).toMatchObject({ attached: 1, attachFailed: 1 });
  });

  it('DB row-scoped failures never count: a local plan with four foreign-key failures in a row carries on', async () => {
    const repo = fakeRepo([]);
    repo.create.mockImplementation(async () => { throw Object.assign(new Error('fk'), { code: 'P2003' }); });
    const res = await applyDesiredSchedule(repo, 'u1', desired([want('t1', 8), want('t2', 9), want('t3', 10), want('t4', 11)]), {
      now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null, isTransient: () => true,
    });
    expect(res).toMatchObject({ created: 0, createFailed: 4 });
  });

  it("the pinned pass reports an event it could not remove again as an 'orphan'", async () => {
    const repo = fakeRepo([dbBlock({ id: 'p1', pinned: true, engineKey: null, ...at(9) })]);
    repo.update.mockImplementation(async () => { throw Object.assign(new Error('gone'), { name: 'NotFoundError' }); });
    const gone = new Error('google 503');
    const mirror = {
      create: vi.fn(async () => ({ googleEventId: 'g-1', googleCalendarId: 'cal1' })),
      update: vi.fn(), delete: vi.fn(async () => { throw gone; }),
    } as unknown as ScheduleMirror;
    const reports: unknown[] = [];
    const res = await applyDesiredSchedule(repo, 'u1', desired([]), { now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null, mirror, onRowFailure: (f) => reports.push(f) });
    expect(res).toMatchObject({ pinnedFailed: 1 });
    expect(reports).toEqual([{ kind: 'orphan', blockId: 'p1', engineKey: null, error: gone }]);
  });
});

describe('applyDesiredSchedule failure reporting is robust', () => {
  const at = (hh: number) => ({
    startsAt: new Date(`2026-01-05T${String(hh).padStart(2, '0')}:00:00.000Z`),
    endsAt: new Date(`2026-01-05T${String(hh).padStart(2, '0')}:30:00.000Z`),
  });
  const row = (t: string, hh: number, over: Partial<DbScheduledBlock> = {}) =>
    dbBlock({ id: `b-${t}`, taskId: t, engineKey: `task:${t}:0`, title: t, ...at(hh), ...over });
  const want = (t: string, hh: number) => eBlock({
    id: `task:${t}:0`, sourceId: t, title: t, start: at(hh).startsAt.getTime(), end: at(hh).endsAt.getTime(),
  });
  const fk = () => Object.assign(new Error('fk'), { code: 'P2003' });

  it('a throwing onRowFailure never aborts the apply', async () => {
    const repo = fakeRepo([]);
    const real = repo.create.getMockImplementation()!;
    repo.create.mockImplementation(async (u, data) => { if (data.engineKey === 'task:t1:0') throw fk(); return real(u, data); });

    const res = await applyDesiredSchedule(repo, 'u1', desired([want('t1', 9), want('t2', 10)]), {
      now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null, onRowFailure: () => { throw new Error('logger down'); },
    });

    expect(res).toMatchObject({ created: 1, createFailed: 1 });
  });

  it("a new block's row that vanished right after its insert: the event is removed again, and a failing removal is reported as an 'orphan'", async () => {
    // The task was deleted between the create and the ids write: storeInsertedIds' 'orphaned'.
    const repo = fakeRepo([]);
    repo.update.mockImplementation(async () => { throw Object.assign(new Error('gone'), { name: 'NotFoundError' }); });
    const gone = new Error('google 503');
    const mirror = {
      create: vi.fn(async () => ({ googleEventId: 'g-1', googleCalendarId: 'cal1' })),
      update: vi.fn(), delete: vi.fn(async () => { throw gone; }),
    } as unknown as ScheduleMirror;
    const reports: Array<{ kind: string }> = [];

    const res = await applyDesiredSchedule(repo, 'u1', desired([want('t1', 9)]), {
      now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null, mirror, onRowFailure: (f) => reports.push(f),
    });

    expect(res).toEqual({ created: 1, updated: 0, deleted: 0, pinnedSynced: 0, pinnedFailed: 0, attached: 0, attachFailed: 1 });
    expect(reports).toEqual([{ kind: 'orphan', blockId: 'new-1', engineKey: 'task:t1:0', error: gone }]);
  });

  it("…and after a first insert (attach) whose row vanished (storeInsertedIds' 'orphaned')", async () => {
    const repo = fakeRepo([row('t1', 9)]);
    repo.update.mockImplementation(async () => { throw Object.assign(new Error('gone'), { name: 'NotFoundError' }); });
    const gone = new Error('google 503');
    const mirror = {
      create: vi.fn(async () => ({ googleEventId: 'g-1', googleCalendarId: 'cal1' })),
      update: vi.fn(), delete: vi.fn(async () => { throw gone; }),
    } as unknown as ScheduleMirror;
    const reports: unknown[] = [];

    const res = await applyDesiredSchedule(repo, 'u1', desired([want('t1', 9)]), {
      now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null, mirror, onRowFailure: (f) => reports.push(f),
    });

    expect(res).toMatchObject({ attached: 0, attachFailed: 1 });
    expect(reports).toEqual([{ kind: 'orphan', blockId: 'b-t1', engineKey: 'task:t1:0', error: gone }]);
  });
});

/**
 * The "unpin zombie": PATCH /schedule/:id {pinned:false} on a key-less row (hand-placed via
 * POST /schedule, or pinned by drift) left a row no apply set claimed — never moved, swept or
 * mirrored, and ignored as busy time, so its task was planned a second time next to it and its
 * Google event stayed. An unpinned, key-less, never-Started task/habit row that has NOT begun
 * now joins the stale sweep (same rules: Google first, then the row; isolated per row). Owner
 * decision 2026-11-27: a block that has already begun, or was Started, stays where it is.
 */
describe('applyDesiredSchedule: unpinned key-less rows (the unpin zombie)', () => {
  const zombie = (over: Partial<DbScheduledBlock> = {}) => dbBlock({
    id: 'z', engineKey: null, pinned: false,
    startsAt: new Date('2026-01-05T13:00:00.000Z'), endsAt: new Date('2026-01-05T14:00:00.000Z'), ...over,
  });
  const auto = { now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null };

  it('a future, unpinned, key-less, mirrored task row is swept with its event (Google first), and the engine places the task', async () => {
    const trace: string[] = [];
    const repo = fakeRepo([zombie({ googleEventId: 'g-z', googleCalendarId: 'cal1' })]);
    const deleteRow = repo.delete.getMockImplementation()!;
    repo.delete.mockImplementation(async (u: string, id: string) => { trace.push(`row.delete ${id}`); return deleteRow(u, id); });
    const mirror: ScheduleMirror = {
      create: vi.fn(async () => ({ googleEventId: 'g-new', googleCalendarId: 'cal1' })),
      update: vi.fn(async () => undefined),
      delete: vi.fn(async (row) => { trace.push(`google.delete ${row.googleEventId}`); }),
    };

    const res = await applyDesiredSchedule(repo, 'u1', desired([eBlock()]), { ...auto, mirror });

    expect(res).toMatchObject({ created: 1, deleted: 1 });
    expect(trace).toEqual(['google.delete g-z', 'row.delete z']);
    expect(repo.rows().map((r) => [r.engineKey, r.startsAt.toISOString(), r.googleEventId])).toEqual([
      ['task:t1:0', '2026-01-05T09:00:00.000Z', 'g-new'],
    ]);
  });

  it('the same in local mode (no mirror): the row is swept', async () => {
    const repo = fakeRepo([zombie()]);
    const res = await applyDesiredSchedule(repo, 'u1', desired([eBlock()]), auto);
    expect(res).toMatchObject({ created: 1, deleted: 1 });
    expect(repo.rows().map((r) => r.id)).toEqual(['new-2']);
  });

  it('a future, unpinned, key-less habit row is swept too', async () => {
    const repo = fakeRepo([zombie({ taskId: null, habitId: 'h1' })]);
    const res = await applyDesiredSchedule(repo, 'u1', desired([]), auto);
    expect(res).toMatchObject({ deleted: 1 });
    expect(repo.rows()).toEqual([]);
  });

  // Every key-less row that is legitimately there: none is touched, no external call is made.
  const LATER = Date.parse('2026-01-12T00:00:00.000Z');
  const inProgressAtNow = { startsAt: new Date('2026-01-04T23:30:00.000Z'), endsAt: new Date('2026-01-05T00:30:00.000Z') };
  it.each([
    ['a Started row unpinned later (future start, startedAt set)', zombie({ startedAt: new Date('2026-01-04T23:00:00.000Z') }), auto],
    ['an ended row (manual tracking: not frozen)', zombie(), { ...auto, now: LATER, horizonEnd: LATER + 86_400_000, requireStartToTrack: true }],
    ['a begun habit row', zombie({ taskId: null, habitId: 'h1', ...inProgressAtNow }), auto],
    ['an automatic-tracking frozen task row (start passed)', zombie(inProgressAtNow), auto],
    ['a manual-tracking row kept as history by requireStartSince', zombie(), { ...auto, now: LATER, horizonEnd: LATER + 86_400_000, requireStartToTrack: true, requireStartSince: new Date('2026-01-06T00:00:00.000Z') }],
    ['a manual-tracking task row that has begun but was never Started (owner decision: it stays)', zombie(inProgressAtNow), { ...auto, requireStartToTrack: true }],
    ['a row with neither a task nor a habit', zombie({ taskId: null, habitId: null }), auto],
    ['a pinned key-less row', zombie({ pinned: true }), auto],
  ] as const)('left alone: %s', async (_name, row, opts) => {
    const repo = fakeRepo([{ ...row, googleEventId: 'g-z', googleCalendarId: 'cal1' }]);
    const mirror: ScheduleMirror = {
      create: vi.fn(async () => ({ googleEventId: 'g-new', googleCalendarId: 'cal1' })),
      update: vi.fn(async () => undefined),
      delete: vi.fn(async () => undefined),
    };

    const res = await applyDesiredSchedule(repo, 'u1', desired([]), { ...opts, mirror });

    expect(res).toMatchObject({ deleted: 0 });
    expect(repo.delete).not.toHaveBeenCalled();
    expect(mirror.delete).not.toHaveBeenCalled();
    expect(repo.rows()).toHaveLength(1);
  });

  it('a row-scoped delete failure is isolated (deleteFailed) and the next zombie is still swept', async () => {
    class Answer extends Error { status = 403; }
    const repo = fakeRepo([
      zombie({ id: 'z1', googleEventId: 'g-1', googleCalendarId: 'cal1' }),
      zombie({ id: 'z2', taskId: 't2', googleEventId: 'g-2', googleCalendarId: 'cal1', startsAt: new Date('2026-01-05T15:00:00.000Z'), endsAt: new Date('2026-01-05T16:00:00.000Z') }),
    ]);
    const failure = new Answer('forbidden');
    const mirror: ScheduleMirror = {
      create: vi.fn(async () => ({ googleEventId: 'g-new', googleCalendarId: 'cal1' })),
      update: vi.fn(async () => undefined),
      delete: vi.fn(async (row) => { if (row.googleEventId === 'g-1') throw failure; }),
    };
    const reports: unknown[] = [];

    const res = await applyDesiredSchedule(repo, 'u1', desired([]), {
      ...auto, mirror, isRowScoped: (e) => e instanceof Answer, onRowFailure: (f) => reports.push(f),
    });

    expect(res).toMatchObject({ deleted: 1, deleteFailed: 1 });
    expect(repo.rows().map((r) => r.id)).toEqual(['z1']); // Google first: its failure keeps the row
    expect(reports).toEqual([{ kind: 'delete', blockId: 'z1', engineKey: null, error: failure }]);
  });
});

/**
 * An update answered "this event no longer exists" (MirrorEventGone) — reachable for rows outside
 * drift's window (beyond a shortened horizon, or a past row moved forward by a reissued key in
 * manual tracking), whose event the user deleted in Google: the row is REPLACED in the same pass
 * (deleted, then a fresh row created and sent under a new id) instead of failing every cycle.
 * These rows are unpinned engine rows, so they hold no user state. The pinned pass keeps such an
 * answer as a failed row: the next drift honours the user's Google-side delete.
 */
describe('applyDesiredSchedule: an update whose event is gone replaces the row', () => {
  const far = (over: Partial<DbScheduledBlock> = {}) => dbBlock({
    id: 'far', engineKey: 'task:t1:0', googleEventId: 'g-far', googleCalendarId: 'cal1',
    startsAt: new Date('2026-02-01T09:00:00.000Z'), endsAt: new Date('2026-02-01T10:00:00.000Z'), ...over,
  });
  const gone = () => new MirrorEventGone('g-far', new Error('google 404'));
  const opts = (mirror: ScheduleMirror, extra = {}) => ({ now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null, mirror, ...extra });

  it('deletes the row and creates a new one for the same key, whose event is inserted under the NEW row', async () => {
    const repo = fakeRepo([far()]);
    const trace: string[] = [];
    const mirror: ScheduleMirror = {
      create: vi.fn(async (_b, row) => { trace.push(`create ${row.id}`); return { googleEventId: `g-${row.id}`, googleCalendarId: 'cal1' }; }),
      update: vi.fn(async () => { trace.push('update far'); throw gone(); }),
      delete: vi.fn(async () => { trace.push('delete'); }),
    };

    const res = await applyDesiredSchedule(repo, 'u1', desired([eBlock()]), opts(mirror));

    expect(res).toEqual({ created: 1, updated: 0, deleted: 1, pinnedSynced: 0, pinnedFailed: 0, attached: 0, attachFailed: 0 });
    expect(trace).toEqual(['update far', 'create new-2']); // no Google delete: the event is already gone
    expect(repo.rows().map((r) => [r.id, r.engineKey, r.startsAt.toISOString(), r.googleEventId])).toEqual([
      ['new-2', 'task:t1:0', '2026-01-05T09:00:00.000Z', 'g-new-2'],
    ]);
  });

  it('the new row is saved even when its insert then fails (app first): created + attachFailed', async () => {
    class Answer extends Error {}
    const repo = fakeRepo([far()]);
    const mirror: ScheduleMirror = {
      create: vi.fn(async () => { throw new Answer('google 503'); }),
      update: vi.fn(async () => { throw gone(); }),
      delete: vi.fn(async () => undefined),
    };
    const res = await applyDesiredSchedule(repo, 'u1', desired([eBlock()]), opts(mirror, { isRowScoped: (e: unknown) => e instanceof Answer }));
    expect(res).toMatchObject({ created: 1, deleted: 1, attachFailed: 1 });
    expect(repo.rows().map((r) => [r.engineKey, r.googleEventId])).toEqual([['task:t1:0', null]]);
  });

  it('a row-scoped failure deleting the gone row is counted once as updateFailed; nothing is created', async () => {
    const repo = fakeRepo([far()]);
    repo.delete.mockImplementation(async () => { throw Object.assign(new Error('gone'), { name: 'NotFoundError' }); });
    const mirror: ScheduleMirror = {
      create: vi.fn(async () => ({ googleEventId: 'g-x', googleCalendarId: 'cal1' })),
      update: vi.fn(async () => { throw gone(); }),
      delete: vi.fn(async () => undefined),
    };
    const res = await applyDesiredSchedule(repo, 'u1', desired([eBlock()]), opts(mirror));
    expect(res).toMatchObject({ created: 0, deleted: 0, updateFailed: 1 });
    expect(mirror.create).not.toHaveBeenCalled();
  });

  it('the pinned pass keeps it a failed row (the next drift honours the user\'s delete)', async () => {
    const pinned = dbBlock({ id: 'p1', pinned: true, engineKey: null, googleEventId: 'g-p1', googleCalendarId: 'cal1' });
    const repo = fakeRepo([pinned]);
    const mirror: ScheduleMirror = {
      create: vi.fn(async () => ({ googleEventId: 'g-x', googleCalendarId: 'cal1' })),
      update: vi.fn(async () => { throw new MirrorEventGone('g-p1', new Error('google 404')); }),
      delete: vi.fn(async () => undefined),
    };
    const snapshot = new Map([['g-p1', { start: Date.parse('2026-01-05T15:00:00.000Z'), end: Date.parse('2026-01-05T16:00:00.000Z'), title: 'A' }]]);
    const res = await applyDesiredSchedule(repo, 'u1', desired([]), opts(mirror, { mirrorSnapshot: snapshot }));
    expect(res).toMatchObject({ pinnedFailed: 1, deleted: 0, created: 0 });
    expect(repo.rows()).toEqual([expect.objectContaining({ id: 'p1', googleEventId: 'g-p1' })]);
  });
});

/**
 * The limit of "app first" (characterisation): a new block's row is saved before its insert, but
 * an insert that gets NO answer (a timeout, a network failure: not row-scoped) still aborts the
 * apply at that row, as every such error does. Later new blocks are then not saved, and the next
 * cycle stops at the same unmirrored row again while Google stays unreachable. New blocks appear
 * at once only when Google answers and refuses (isolated) or the circuit is open.
 */
describe('applyDesiredSchedule: app first covers refusals, not an unreachable Google', () => {
  it('an insert with no answer aborts after saving that one row; the next cycle stops at the same row', async () => {
    const repo = fakeRepo([]);
    const unreachable = new TypeError('fetch failed');
    const mirror: ScheduleMirror = {
      create: vi.fn(async () => { throw unreachable; }),
      update: vi.fn(async () => undefined),
      delete: vi.fn(async () => undefined),
    };
    const plan = desired([
      eBlock({ id: 'task:t1:0', sourceId: 't1' }),
      eBlock({ id: 'task:t2:0', sourceId: 't2', start: Date.parse('2026-01-05T11:00:00.000Z'), end: Date.parse('2026-01-05T12:00:00.000Z') }),
    ]);
    const opts = { now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null, mirror, isRowScoped: () => false };

    await expect(applyDesiredSchedule(repo, 'u1', plan, opts)).rejects.toBe(unreachable);
    expect(repo.rows().map((r) => [r.engineKey, r.googleEventId])).toEqual([['task:t1:0', null]]);
    await expect(applyDesiredSchedule(repo, 'u1', plan, opts)).rejects.toBe(unreachable);
    expect(repo.rows().map((r) => r.engineKey)).toEqual(['task:t1:0']); // t2 still not saved
  });
});

/**
 * C8 × Started rows (re-plan after Started): a Started block is a record of tracked time, so the
 * "event gone → replace the row" path must never delete one. Through assemble it is unreachable
 * (a task's pieces never take a key a Started row holds; frozen and pinned rows never reach the
 * diff), so this feeds apply a plan that names a Started row's key directly. Defence in depth:
 * the row stays, the failure is isolated and counted.
 */
describe('applyDesiredSchedule: an "event gone" answer never replaces a Started row', () => {
  it('an un-pinned keyed Started row ahead is treated as pinned: never matched, updated or replaced; a plan naming its key only releases the key', async () => {
    const started = dbBlock({
      id: 'st', engineKey: 'task:t1:0', googleEventId: 'g-st', googleCalendarId: 'cal1', startedAt: new Date('2026-01-04T23:00:00.000Z'),
      startsAt: new Date('2026-01-05T13:00:00.000Z'), endsAt: new Date('2026-01-05T14:00:00.000Z'),
    });
    const repo = fakeRepo([started]);
    const mirror: ScheduleMirror = {
      create: vi.fn(async () => ({ googleEventId: 'g-x', googleCalendarId: 'cal1' })),
      update: vi.fn(async () => { throw new MirrorEventGone('g-st', new Error('google 404')); }),
      delete: vi.fn(async () => undefined),
    };
    const reports: Array<{ kind: string }> = [];

    const res = await applyDesiredSchedule(repo, 'u1', desired([eBlock()]), {
      now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null, mirror, onRowFailure: (f) => reports.push(f),
    });

    // Decision 2026-11-30: a Started row is pinned whatever its flag. Assemble never names its key;
    // a plan that does gets the pinned holder's treatment (key released, the block created anew).
    expect(res).toMatchObject({ created: 1, deleted: 0 });
    expect(res).not.toHaveProperty('updateFailed');
    expect(mirror.update).not.toHaveBeenCalled();
    expect(mirror.delete).not.toHaveBeenCalled();
    expect(repo.rows().find((r) => r.id === 'st')).toMatchObject({ startedAt: started.startedAt, startsAt: started.startsAt, endsAt: started.endsAt, engineKey: null });
    expect(reports).toEqual([]);
  });
});

/**
 * C4 × Started rows: the unpin-zombie sweep takes only NEVER-Started key-less rows. A key-less
 * Started row — pinned or not, ahead or beyond the horizon — is left alone. (An un-pinned Started
 * row that holds an engine key is treated as pinned since 2026-11-30, so the stale sweep never
 * takes it either.)
 */
describe('applyDesiredSchedule: the unpin-zombie sweep never takes a Started row', () => {
  const startedAt = new Date('2026-01-04T23:00:00.000Z');
  const ahead = { startsAt: new Date('2026-01-05T13:00:00.000Z'), endsAt: new Date('2026-01-05T14:00:00.000Z') };
  const beyond = { startsAt: new Date('2026-02-01T09:00:00.000Z'), endsAt: new Date('2026-02-01T10:00:00.000Z') };
  it.each([
    ['un-pinned, ahead', { pinned: false, ...ahead }],
    ['un-pinned, beyond the horizon', { pinned: false, ...beyond }],
    ['pinned, ahead', { pinned: true, ...ahead }],
    ['pinned, beyond the horizon', { pinned: true, ...beyond }],
  ] as const)('a key-less Started row (%s) is kept, with no Google call', async (_name, over) => {
    const repo = fakeRepo([dbBlock({ id: 'st', engineKey: null, startedAt, googleEventId: 'g-st', googleCalendarId: 'cal1', ...over })]);
    const mirror: ScheduleMirror = {
      create: vi.fn(async () => ({ googleEventId: 'g-x', googleCalendarId: 'cal1' })),
      update: vi.fn(async () => undefined),
      delete: vi.fn(async () => undefined),
    };
    const res = await applyDesiredSchedule(repo, 'u1', desired([]), { now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null, mirror });
    expect(res).toMatchObject({ deleted: 0 });
    expect(repo.rows().map((r) => r.id)).toEqual(['st']);
    expect(mirror.delete).not.toHaveBeenCalled();
  });
});

/**
 * Review A (MEDIUM): an un-mirrored row whose insert DID land (the reply or the id write was
 * lost) and that is swept before a later cycle adopts that event would leave the event in the
 * calendar for good — nothing references the row-derived id any more. So sweeping a row with no
 * stored event id that has not ended also asks the mirror to remove the event an insert under
 * its own derived id may have left (`deleteUnmirrored`; "not there" is no error). It is an
 * external call like any other (isolated per row, transient ones count toward the circuit,
 * skipped once it is open) — but speculative, so its failure never keeps the row: it is reported
 * as an 'orphan', like a compensating delete.
 */
describe('applyDesiredSchedule: sweeping a row with no event id also removes a lost insert\'s event', () => {
  const at = (hh: number) => ({
    startsAt: new Date(`2026-01-05T${String(hh).padStart(2, '0')}:00:00.000Z`),
    endsAt: new Date(`2026-01-05T${String(hh).padStart(2, '0')}:30:00.000Z`),
  });
  const stale = (id: string, hh: number, over: Partial<DbScheduledBlock> = {}) =>
    dbBlock({ id, taskId: id, engineKey: `task:${id}:0`, ...at(hh), ...over });
  class Answer extends Error { constructor(readonly status: number) { super(`google ${status}`); } }
  const isRowScoped = (e: unknown) => e instanceof Answer;
  const isTransient = (e: unknown) => e instanceof Answer && e.status >= 500;
  const mirrorWith = (unmirrored: (row: DbScheduledBlock) => Promise<void>) => ({
    create: vi.fn(async () => ({ googleEventId: 'g-x', googleCalendarId: 'cal1' })),
    update: vi.fn(async () => undefined),
    delete: vi.fn(async (_row: DbScheduledBlock) => undefined),
    deleteUnmirrored: vi.fn(async (row: DbScheduledBlock) => unmirrored(row)),
  });
  const opts = (mirror: ScheduleMirror, extra = {}) => ({ now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null, mirror, isRowScoped, isTransient, ...extra });

  it('a swept row with no event id: deleteUnmirrored runs for it (a "not there" answer is no failure), then the row goes', async () => {
    const repo = fakeRepo([stale('a', 13), stale('m', 14, { googleEventId: 'g-m', googleCalendarId: 'cal1' })]);
    const mirror = mirrorWith(async () => undefined);
    const reports: unknown[] = [];
    const res = await applyDesiredSchedule(repo, 'u1', desired([]), opts(mirror, { onRowFailure: (f: unknown) => reports.push(f) }));
    expect(res).toMatchObject({ deleted: 2 });
    expect(res).not.toHaveProperty('deleteFailed');
    expect(mirror.deleteUnmirrored.mock.calls.map(([r]) => r.id)).toEqual(['a']); // the mirrored one goes through delete
    expect(mirror.delete.mock.calls.map(([r]) => r.id)).toEqual(['a', 'm']);
    expect(reports).toEqual([]);
    expect(repo.rows()).toEqual([]);
  });

  it('its failure never keeps the row: reported as an orphan, not counted; row-scoped ones are isolated', async () => {
    const repo = fakeRepo([stale('a', 13), stale('b', 14)]);
    const refused = new Answer(403);
    const mirror = mirrorWith(async (row) => { if (row.id === 'a') throw refused; });
    const reports: unknown[] = [];
    const res = await applyDesiredSchedule(repo, 'u1', desired([]), opts(mirror, { onRowFailure: (f: unknown) => reports.push(f) }));
    expect(res).toMatchObject({ deleted: 2 });
    expect(res).not.toHaveProperty('deleteFailed');
    expect(reports).toEqual([{ kind: 'orphan', blockId: 'a', engineKey: 'task:a:0', error: refused }]);
  });

  it('transient failures count toward the circuit; once open the call is skipped (not reported) and the rows still go', async () => {
    const repo = fakeRepo([stale('a', 13), stale('b', 14), stale('c', 15), stale('d', 16)]);
    const mirror = mirrorWith(async () => { throw new Answer(503); });
    const reports: Array<{ kind: string }> = [];
    const res = await applyDesiredSchedule(repo, 'u1', desired([]), opts(mirror, { onRowFailure: (f: { kind: string }) => reports.push(f) }));
    expect(mirror.deleteUnmirrored).toHaveBeenCalledTimes(3); // the fourth is skipped
    expect(res).toMatchObject({ deleted: 4 });
    expect(reports.map((r) => r.kind)).toEqual(['orphan', 'orphan', 'circuit-open', 'orphan']);
  });

  it('a call with no answer at all aborts the apply, like any other external call (the row is kept)', async () => {
    const repo = fakeRepo([stale('a', 13)]);
    const down = new TypeError('fetch failed');
    const mirror = mirrorWith(async () => { throw down; });
    await expect(applyDesiredSchedule(repo, 'u1', desired([]), opts(mirror))).rejects.toBe(down);
    expect(repo.rows().map((r) => r.id)).toEqual(['a']);
  });

  it('a mirror without deleteUnmirrored (or no mirror: a local plan) makes no such call', async () => {
    const repo = fakeRepo([stale('a', 13)]);
    const res = await applyDesiredSchedule(repo, 'u1', desired([]), { now: NOW, horizonEnd: HORIZON, requireStartToTrack: false, requireStartSince: null });
    expect(res).toMatchObject({ deleted: 1 });
  });
});
