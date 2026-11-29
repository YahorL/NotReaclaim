import { describe, it, expect } from 'vitest';
import type { CalendarEvent, Settings } from '@notreclaim/db';
import { GoogleTimeoutError, reconcile, type GoogleClient, type ReconcileDeps } from '@notreclaim/google';
import { buildTestApp, tokenFor } from './fakes.js';
import { makeReplan } from '../src/replan-router.js';
import type { AppDeps } from '../src/app.js';

// A Google request cut off by the client timeout is handled like any other failed Google call.
const settings: Settings = {
  id: 's1', userId: 'u1', timezone: 'utc', workingHours: [] as unknown as Settings['workingHours'],
  horizonDays: 14, defaultMinChunkMs: 0, defaultMaxChunkMs: 0,
  meetingBufferMs: 0, taskBufferMs: 0, requireStartToTrack: false, requireStartSince: null, dayStartMinute: 0, fillShortGaps: false,
  createdAt: new Date(0), updatedAt: new Date(0),
};
const event: CalendarEvent = {
  id: 'e1', userId: 'u1', googleCalendarId: 'primary', googleEventId: 'g1',
  title: 'Standup', source: 'app', kind: 'event',
  startsAt: new Date('2026-01-05T10:00:00.000Z'), endsAt: new Date('2026-01-05T10:30:00.000Z'),
  createdAt: new Date(0), updatedAt: new Date(0),
};

describe('a timed-out Google request', () => {
  // Changed on purpose 2026-11-29 (owner decision 2026-11-28): a replan whose Google requests
  // time out is no longer a 502 — it is planned without Google. Through the real router and a
  // real reconcile whose every Calendar call times out.
  it('an explicit replan is planned without Google: 200 with googleDeferred, and announced', async () => {
    const timeout = async () => { throw new GoogleTimeoutError(15_000); };
    const client = { listEvents: timeout, insertEvent: timeout, updateEvent: timeout, patchEvent: timeout, deleteEvent: timeout, calendarExists: timeout, createCalendar: timeout } as unknown as GoogleClient;
    let deps!: AppDeps;
    const replan = makeReplan({
      reconcile: (userId, now, onRowFailure) => reconcile({
        client, tokens: { getAccessToken: async () => 'tok' }, users: deps.repos.users as unknown as ReconcileDeps['users'],
        scheduledBlocks: deps.repos.scheduledBlocks as unknown as ReconcileDeps['scheduledBlocks'],
        schedulingRepos: deps.repos as unknown as ReconcileDeps['schedulingRepos'], onRowFailure,
      }, userId, now),
      planLocally: async () => { throw new Error('not this path'); },
      isConnected: async () => true,
    });
    const built = buildTestApp({ settings, replan });
    deps = built.deps;
    const res = await built.app.inject({ method: 'POST', url: '/schedule/replan', headers: { authorization: `Bearer ${await tokenFor(built.app)}` } });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ googleDeferred: true });
    expect(built.emitted).toContainEqual(expect.objectContaining({ type: 'schedule.updated', userId: 'u1' }));
  });

  // Was "fails an explicit replan with 502 and announces nothing" for a timeout. A replan that
  // still FAILS (anything that is not "Google unusable": reconcile no longer throws for a timeout)
  // keeps its 502 for a Google error and announces nothing.
  it('a replan that fails with a Google error still answers 502 and announces nothing', async () => {
    const { app, emitted } = buildTestApp({ reconcileError: new GoogleTimeoutError(15_000) });
    const token = await tokenFor(app);
    const res = await app.inject({ method: 'POST', url: '/schedule/replan', headers: { authorization: `Bearer ${token}` } });
    expect(res.statusCode).toBe(502);
    expect(res.json().code).toBe('google_api_error');
    expect(emitted).toEqual([]);
  });

  it('does not fail a best-effort write-back: the local delete still succeeds', async () => {
    const { app } = buildTestApp({
      settings, calendarEvents: [event], accessToken: 'at-1',
      deleteEvent: async () => { throw new GoogleTimeoutError(15_000); },
    });
    const token = await tokenFor(app);
    const auth = { authorization: `Bearer ${token}` };
    expect((await app.inject({ method: 'DELETE', url: '/calendar/events/e1', headers: auth })).statusCode).toBe(204);
    expect((await app.inject({ method: 'GET', url: '/calendar/events', headers: auth })).json()).toHaveLength(0);
  });
});
