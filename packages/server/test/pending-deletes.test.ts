import { describe, it, expect, vi, afterEach } from 'vitest';
import type { User } from '@notreclaim/db';
import { eventIdFor, PENDING_DELETE_MAX_PER_USER } from '@notreclaim/google';
import { logPendingDropped, recordPendingDeletes, recordRemovedUnsentRows } from '../src/pending-deletes.js';
import { buildTestApp, fakePendingDeleteRepo } from './fakes.js';

/** The server side of the pending Google deletes (spec 2026-11-30): who records, and the one log line. */

const user = (over: Partial<User> = {}): User => ({
  id: 'u1', email: 'a@example.com', passwordHash: null, isAdmin: false, googleId: 'g-1',
  googleRefreshToken: 'enc', googleAuthBrokenAt: null, autoScheduledCalendarId: 'cal-auto',
  createdAt: new Date(0), updatedAt: new Date(0), ...over,
} as User);

async function setup(u: User) {
  const h = buildTestApp({ users: [u] });
  await h.app.ready();
  const warn = vi.spyOn(h.app.log, 'warn');
  const deps = { repos: { users: h.users, pendingGoogleDeletes: h.pendingDeletes } };
  return { h, warn, deps };
}

afterEach(() => { vi.restoreAllMocks(); });

describe('recordPendingDeletes (server)', () => {
  it('a user who is not Google-connected records nothing; a broken grant still records (drained after the reconnect)', async () => {
    const off = await setup(user({ googleRefreshToken: null }));
    await recordPendingDeletes(off.h.app, off.deps, 'u1', [{ calendarId: 'cal-auto', eventId: 'e1' }], 1);
    expect(off.h.pendingDeletes.ids()).toEqual([]);

    const broken = await setup(user({ googleAuthBrokenAt: new Date(0) }));
    await recordPendingDeletes(broken.h.app, broken.deps, 'u1', [{ calendarId: 'cal-auto', eventId: 'e1' }], 1);
    expect(broken.h.pendingDeletes.ids()).toEqual(['cal-auto/e1']);
  });

  it('beyond the bound the oldest are dropped with ONE warn line (ids only)', async () => {
    const { h, warn, deps } = await setup(user());
    await recordPendingDeletes(h.app, deps, 'u1', Array.from({ length: PENDING_DELETE_MAX_PER_USER }, (_, i) => ({ calendarId: 'cal-auto', eventId: `e${i}` })), 1);
    await recordPendingDeletes(h.app, deps, 'u1', [{ calendarId: 'cal-auto', eventId: 'new' }], 2);
    expect(warn.mock.calls).toEqual([[
      { userId: 'u1', reason: 'bound', dropped: 1, events: ['cal-auto/e0'] }, 'google: pending event deletes dropped unconfirmed',
    ]]);
  });

  it('a failure to record never throws: one warn line listing the ids', async () => {
    const failing = fakePendingDeleteRepo({ onEnqueue: () => { throw new Error('db down'); } });
    const h = buildTestApp({ users: [user()], pendingDeletes: failing });
    await h.app.ready();
    const warn = vi.spyOn(h.app.log, 'warn');
    await expect(recordPendingDeletes(h.app, { repos: { users: h.users, pendingGoogleDeletes: failing } }, 'u1', [{ calendarId: 'primary', eventId: 'g1' }], 1)).resolves.toBeUndefined();
    expect(warn.mock.calls).toEqual([[
      { err: expect.any(Error), userId: 'u1', events: ['primary/g1'] }, 'google: pending event deletes not recorded',
    ]]);
  });
});

describe('recordRemovedUnsentRows (a plan made without Google removed unsent rows)', () => {
  it('records each row\'s derived id on the NotReclaim calendar as speculative', async () => {
    const { h, deps } = await setup(user());
    await recordRemovedUnsentRows(h.app, deps, 'u1', ['r1', 'r2'], 1);
    expect(h.pendingDeletes.ids()).toEqual([`cal-auto/${eventIdFor('block', 'r1')}?`, `cal-auto/${eventIdFor('block', 'r2')}?`]);
  });

  it('no NotReclaim calendar yet, or not connected: nothing', async () => {
    for (const u of [user({ autoScheduledCalendarId: null }), user({ googleRefreshToken: null })]) {
      const { h, deps } = await setup(u);
      await recordRemovedUnsentRows(h.app, deps, 'u1', ['r1'], 1);
      expect(h.pendingDeletes.ids()).toEqual([]);
    }
  });

  it('a failed user read never throws (the replan goes on): one warn line', async () => {
    const { h, warn, deps } = await setup(user());
    deps.repos.users.findById = async () => { throw new Error('db down'); };
    await expect(recordRemovedUnsentRows(h.app, deps, 'u1', ['r1'], 1)).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe('logPendingDropped', () => {
  it('one line per drop with the reason, the count and the ids', () => {
    const lines: Array<[Record<string, unknown>, string]> = [];
    logPendingDropped({ warn: (f, m) => lines.push([f, m]) }, 'u1')({ reason: 'refused', events: ['cal-auto/x'] });
    expect(lines).toEqual([[{ userId: 'u1', reason: 'refused', dropped: 1, events: ['cal-auto/x'] }, 'google: pending event deletes dropped unconfirmed']]);
  });
});
