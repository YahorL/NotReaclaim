import { describe, it, expect } from 'vitest';
import type { CalendarEvent, Settings } from '@notreclaim/db';
import { GoogleApiError } from '@notreclaim/google';
import { buildTestApp, tokenFor } from './fakes.js';

function event(over: Partial<CalendarEvent> = {}): CalendarEvent {
  return {
    id: 'e1', userId: 'u1', googleCalendarId: 'primary', googleEventId: 'g1',
    title: 'Standup', source: 'app', kind: 'event',
    startsAt: new Date('2026-01-05T10:00:00.000Z'),
    endsAt: new Date('2026-01-05T10:30:00.000Z'),
    createdAt: new Date(0), updatedAt: new Date(0), ...over,
  };
}
function settings(over: Partial<Settings> = {}): Settings {
  return {
    id: 's1', userId: 'u1', timezone: 'utc', workingHours: [] as unknown as Settings['workingHours'],
    horizonDays: 14, defaultMinChunkMs: 0, defaultMaxChunkMs: 0,
    meetingBufferMs: 0, taskBufferMs: 0, requireStartToTrack: false, requireStartSince: null, dayStartMinute: 0, fillShortGaps: false,
    createdAt: new Date(0), updatedAt: new Date(0), ...over,
  };
}

describe('calendar routes', () => {
  it('requires authentication', async () => {
    const { app } = buildTestApp();
    const res = await app.inject({ method: 'GET', url: '/calendar/events' });
    expect(res.statusCode).toBe(401);
  });

  it('returns events in the default now->horizon range', async () => {
    const { app } = buildTestApp({
      settings: settings(),
      calendarEvents: [
        event(),
        event({ id: 'e2', googleEventId: 'g2', title: 'Later',
          startsAt: new Date('2026-02-01T10:00:00.000Z'), endsAt: new Date('2026-02-01T11:00:00.000Z') }),
      ],
    });
    const token = await tokenFor(app);
    const res = await app.inject({ method: 'GET', url: '/calendar/events', headers: { authorization: `Bearer ${token}` } });
    expect(res.statusCode).toBe(200);
    const body = res.json() as CalendarEvent[];
    expect(body).toHaveLength(1);
    expect(body[0]!.title).toBe('Standup');
  });

  it('uses the 14-day default horizon when the user has no settings', async () => {
    const { app } = buildTestApp({ settings: null, calendarEvents: [event()] });
    const token = await tokenFor(app);
    const res = await app.inject({ method: 'GET', url: '/calendar/events', headers: { authorization: `Bearer ${token}` } });
    expect(res.statusCode).toBe(200);
    expect((res.json() as CalendarEvent[])).toHaveLength(1);
  });

  it('honors explicit from/to', async () => {
    const { app } = buildTestApp({
      settings: settings(),
      calendarEvents: [event({ startsAt: new Date('2026-01-09T10:00:00.000Z'), endsAt: new Date('2026-01-09T10:30:00.000Z') })],
    });
    const token = await tokenFor(app);
    const inRange = await app.inject({ method: 'GET',
      url: '/calendar/events?from=2026-01-08T00:00:00.000Z&to=2026-01-10T00:00:00.000Z',
      headers: { authorization: `Bearer ${token}` } });
    expect((inRange.json() as CalendarEvent[])).toHaveLength(1);

    const outOfRange = await app.inject({ method: 'GET',
      url: '/calendar/events?from=2026-01-01T00:00:00.000Z&to=2026-01-02T00:00:00.000Z',
      headers: { authorization: `Bearer ${token}` } });
    expect((outOfRange.json() as CalendarEvent[])).toHaveLength(0);
  });
});

describe('POST /calendar/events', () => {
  const body = { title: 'Standup', startsAt: '2026-01-06T09:00:00.000Z', endsAt: '2026-01-06T09:30:00.000Z' };

  it('creates a local event (null google ids), reflows, returns 201', async () => {
    const { app, reconcileCalls } = buildTestApp();
    const token = await tokenFor(app);
    const res = await app.inject({ method: 'POST', url: '/calendar/events', headers: { authorization: `Bearer ${token}` }, payload: body });
    expect(res.statusCode).toBe(201);
    expect(res.json().title).toBe('Standup');
    expect(res.json().googleEventId).toBeNull();
    expect(reconcileCalls.length).toBeGreaterThan(0); // afterMutation reflow fired
  });

  it('writes back to the primary Google calendar when connected', async () => {
    const inserted: Array<{ calendarId: string; summary: string }> = [];
    const { app } = buildTestApp({
      accessToken: 'at-1',
      insertEvent: async (_t, calendarId, ev) => { inserted.push({ calendarId, summary: ev.summary }); return { googleEventId: 'g-new' }; },
    });
    const token = await tokenFor(app);
    const res = await app.inject({ method: 'POST', url: '/calendar/events', headers: { authorization: `Bearer ${token}` }, payload: body });
    expect(res.statusCode).toBe(201);
    expect(inserted).toEqual([{ calendarId: 'primary', summary: 'Standup' }]);
    expect(res.json().googleEventId).toBe('g-new');
    expect(res.json().googleCalendarId).toBe('primary');
  });

  it('stays local when Google refuses the write-back', async () => {
    const { app } = buildTestApp({
      accessToken: 'at-1',
      insertEvent: async () => { throw new GoogleApiError(400, 'bad request'); },
    });
    const token = await tokenFor(app);
    const res = await app.inject({ method: 'POST', url: '/calendar/events', headers: { authorization: `Bearer ${token}` }, payload: body });
    expect(res.statusCode).toBe(201);
    expect(res.json().googleEventId).toBeNull();
  });

  it("defaults kind to 'event'", async () => {
    const { app } = buildTestApp();
    const token = await tokenFor(app);
    const res = await app.inject({ method: 'POST', url: '/calendar/events', headers: { authorization: `Bearer ${token}` }, payload: body });
    expect(res.statusCode).toBe(201);
    expect(res.json().kind).toBe('event');
  });

  it('creates blocked time locally and never attempts a Google insert, even when connected', async () => {
    let tokenCalls = 0;
    let insertCalls = 0;
    const { app, reconcileCalls } = buildTestApp({
      // Connected: only the kind guard can stop the write-back. The token lookup is
      // counted too — a blocked entry must not even ask for an access token.
      getAccessToken: async () => { tokenCalls += 1; return 'at-1'; },
      insertEvent: async () => { insertCalls += 1; return { googleEventId: 'g-nope' }; },
    });
    const token = await tokenFor(app);
    const before = reconcileCalls.length;
    const res = await app.inject({
      method: 'POST', url: '/calendar/events', headers: { authorization: `Bearer ${token}` },
      payload: { ...body, title: 'Gym', kind: 'blocked' },
    });
    expect(res.statusCode).toBe(201);
    expect(res.json().kind).toBe('blocked');
    expect(res.json().source).toBe('app');
    expect(res.json().googleEventId).toBeNull();
    expect(res.json().googleCalendarId).toBeNull();
    expect(insertCalls).toBe(0);
    expect(tokenCalls).toBe(0);
    expect(reconcileCalls.length).toBe(before + 1); // afterMutation reflow still fires
  });

  it('rejects an unknown kind with 400', async () => {
    const { app } = buildTestApp();
    const token = await tokenFor(app);
    const res = await app.inject({
      method: 'POST', url: '/calendar/events', headers: { authorization: `Bearer ${token}` },
      payload: { ...body, kind: 'nonsense' },
    });
    expect(res.statusCode).toBe(400);
  });

  it('rejects an inverted range with 400', async () => {
    const { app } = buildTestApp();
    const token = await tokenFor(app);
    const res = await app.inject({ method: 'POST', url: '/calendar/events', headers: { authorization: `Bearer ${token}` }, payload: { ...body, endsAt: '2026-01-06T08:00:00.000Z' } });
    expect(res.statusCode).toBe(400);
  });
});

describe('PATCH /calendar/events/:id', () => {
  const auth = (token: string) => ({ authorization: `Bearer ${token}` });

  it('retimes an app event, reflows, returns the updated row', async () => {
    const { app, reconcileCalls } = buildTestApp({
      settings: settings(),
      calendarEvents: [event({ googleEventId: null, googleCalendarId: null })],
    });
    const token = await tokenFor(app);
    const before = reconcileCalls.length;
    const res = await app.inject({
      method: 'PATCH', url: '/calendar/events/e1', headers: auth(token),
      payload: { startsAt: '2026-01-05T14:00:00.000Z', endsAt: '2026-01-05T15:00:00.000Z' },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as CalendarEvent;
    expect(body.startsAt).toBe('2026-01-05T14:00:00.000Z');
    expect(body.endsAt).toBe('2026-01-05T15:00:00.000Z');
    expect(body.title).toBe('Standup');
    expect(reconcileCalls.length).toBe(before + 1);
  });

  it('renames without touching the times', async () => {
    const { app } = buildTestApp({
      settings: settings(),
      calendarEvents: [event({ googleEventId: null, googleCalendarId: null })],
    });
    const token = await tokenFor(app);
    const res = await app.inject({
      method: 'PATCH', url: '/calendar/events/e1', headers: auth(token), payload: { title: 'Renamed' },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json() as CalendarEvent;
    expect(body.title).toBe('Renamed');
    expect(body.startsAt).toBe('2026-01-05T10:00:00.000Z');
    expect(body.endsAt).toBe('2026-01-05T10:30:00.000Z');
  });

  it('404s for a Google-sourced event without reflowing', async () => {
    const { app, reconcileCalls } = buildTestApp({ settings: settings(), calendarEvents: [event({ source: 'google' })] });
    const token = await tokenFor(app);
    const before = reconcileCalls.length;
    const res = await app.inject({
      method: 'PATCH', url: '/calendar/events/e1', headers: auth(token), payload: { title: 'Nope' },
    });
    expect(res.statusCode).toBe(404);
    expect(reconcileCalls.length).toBe(before);
  });

  it("404s for another user's event and for an unknown id", async () => {
    const { app } = buildTestApp({ settings: settings(), calendarEvents: [event({ userId: 'u2' })] });
    const token = await tokenFor(app);
    const foreign = await app.inject({
      method: 'PATCH', url: '/calendar/events/e1', headers: auth(token), payload: { title: 'Nope' },
    });
    expect(foreign.statusCode).toBe(404);
    const missing = await app.inject({
      method: 'PATCH', url: '/calendar/events/nope', headers: auth(token), payload: { title: 'Nope' },
    });
    expect(missing.statusCode).toBe(404);
  });

  it('400s when the merged range inverts, without reflowing', async () => {
    const { app, reconcileCalls } = buildTestApp({
      settings: settings(),
      calendarEvents: [event({ googleEventId: null, googleCalendarId: null })],
    });
    const token = await tokenFor(app);
    const before = reconcileCalls.length;
    const res = await app.inject({
      method: 'PATCH', url: '/calendar/events/e1', headers: auth(token),
      payload: { startsAt: '2026-01-05T11:00:00.000Z' }, // past the existing 10:30 end
    });
    expect(res.statusCode).toBe(400);
    expect(reconcileCalls.length).toBe(before);
  });

  it('cannot change kind — an unknown key is stripped, the row keeps its kind', async () => {
    const { app } = buildTestApp({
      settings: settings(),
      calendarEvents: [event({ googleEventId: null, googleCalendarId: null, kind: 'event' })],
    });
    const token = await tokenFor(app);
    const res = await app.inject({
      method: 'PATCH', url: '/calendar/events/e1', headers: auth(token),
      payload: { title: 'Renamed', kind: 'blocked' },
    });
    expect(res.statusCode).toBe(200);
    expect((res.json() as CalendarEvent).kind).toBe('event');
    const list = await app.inject({ method: 'GET', url: '/calendar/events', headers: auth(token) });
    expect((list.json() as CalendarEvent[])[0]!.kind).toBe('event');
  });

  it('400s on an empty update body', async () => {
    const { app } = buildTestApp({ settings: settings(), calendarEvents: [event()] });
    const token = await tokenFor(app);
    const res = await app.inject({ method: 'PATCH', url: '/calendar/events/e1', headers: auth(token), payload: {} });
    expect(res.statusCode).toBe(400);
  });

  it('writes the edit back to Google when the row carries Google ids', async () => {
    const patches: Array<{ calendarId: string; googleEventId: string; summary: string; startDateTime: string; endDateTime: string }> = [];
    const { app } = buildTestApp({
      settings: settings(),
      calendarEvents: [event()], // googleCalendarId 'primary', googleEventId 'g1'
      accessToken: 'at-1',
      patchEvent: async (_t, calendarId, googleEventId, ev) => {
        patches.push({ calendarId, googleEventId, summary: ev.summary, startDateTime: ev.startDateTime, endDateTime: ev.endDateTime });
      },
    });
    const token = await tokenFor(app);
    const res = await app.inject({
      method: 'PATCH', url: '/calendar/events/e1', headers: auth(token),
      payload: { title: 'Renamed', startsAt: '2026-01-05T14:00:00.000Z', endsAt: '2026-01-05T15:00:00.000Z' },
    });
    expect(res.statusCode).toBe(200);
    expect(patches).toEqual([{
      calendarId: 'primary', googleEventId: 'g1', summary: 'Renamed',
      startDateTime: '2026-01-05T14:00:00.000Z', endDateTime: '2026-01-05T15:00:00.000Z',
    }]);
  });

  it('skips the Google write-back for a row with no Google ids, even when connected', async () => {
    let patchCalls = 0;
    const { app } = buildTestApp({
      settings: settings(),
      calendarEvents: [event({ googleEventId: null, googleCalendarId: null })],
      accessToken: 'at-1', // connected, so only the id guard can stop the call
      patchEvent: async () => { patchCalls += 1; },
    });
    const token = await tokenFor(app);
    const res = await app.inject({
      method: 'PATCH', url: '/calendar/events/e1', headers: auth(token), payload: { title: 'Renamed' },
    });
    expect(res.statusCode).toBe(200);
    expect(patchCalls).toBe(0);
  });

  it('still updates locally when the Google write-back fails', async () => {
    const { app } = buildTestApp({
      settings: settings(),
      calendarEvents: [event()],
      accessToken: 'at-1',
      patchEvent: async () => { throw new Error('google down'); },
    });
    const token = await tokenFor(app);
    const res = await app.inject({
      method: 'PATCH', url: '/calendar/events/e1', headers: auth(token), payload: { title: 'Renamed' },
    });
    expect(res.statusCode).toBe(200);
    expect((res.json() as CalendarEvent).title).toBe('Renamed');
    const list = await app.inject({ method: 'GET', url: '/calendar/events', headers: auth(token) });
    expect((list.json() as CalendarEvent[])[0]!.title).toBe('Renamed');
  });
});

describe('DELETE /calendar/events/:id', () => {
  it('deletes a local event, reflows, returns 204', async () => {
    const { app, reconcileCalls } = buildTestApp({
      settings: settings(),
      calendarEvents: [event({ googleEventId: null, googleCalendarId: null })],
    });
    const token = await tokenFor(app);
    const del = await app.inject({ method: 'DELETE', url: '/calendar/events/e1', headers: { authorization: `Bearer ${token}` } });
    expect(del.statusCode).toBe(204);
    expect(reconcileCalls.length).toBeGreaterThan(0);
    const list = await app.inject({ method: 'GET', url: '/calendar/events', headers: { authorization: `Bearer ${token}` } });
    expect(list.json()).toHaveLength(0);
  });

  it('removes the event from Google when connected and previously written back', async () => {
    const deleted: Array<{ calendarId: string; googleEventId: string }> = [];
    const { app } = buildTestApp({
      settings: settings(),
      calendarEvents: [event()], // googleCalendarId 'primary', googleEventId 'g1'
      accessToken: 'at-1',
      deleteEvent: async (_t, calendarId, googleEventId) => { deleted.push({ calendarId, googleEventId }); },
    });
    const token = await tokenFor(app);
    const del = await app.inject({ method: 'DELETE', url: '/calendar/events/e1', headers: { authorization: `Bearer ${token}` } });
    expect(del.statusCode).toBe(204);
    expect(deleted).toEqual([{ calendarId: 'primary', googleEventId: 'g1' }]);
  });

  it('still deletes locally when the Google removal fails', async () => {
    const { app } = buildTestApp({
      settings: settings(),
      calendarEvents: [event()],
      accessToken: 'at-1',
      deleteEvent: async () => { throw new Error('google down'); },
    });
    const token = await tokenFor(app);
    const del = await app.inject({ method: 'DELETE', url: '/calendar/events/e1', headers: { authorization: `Bearer ${token}` } });
    expect(del.statusCode).toBe(204);
    const list = await app.inject({ method: 'GET', url: '/calendar/events', headers: { authorization: `Bearer ${token}` } });
    expect(list.json()).toHaveLength(0);
  });

  it('404s for an unknown / other-user event', async () => {
    const { app } = buildTestApp({ settings: settings(), calendarEvents: [event()] });
    const token = await tokenFor(app);
    const res = await app.inject({ method: 'DELETE', url: '/calendar/events/nope', headers: { authorization: `Bearer ${token}` } });
    expect(res.statusCode).toBe(404);
  });
});
