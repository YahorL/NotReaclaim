import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest';
import { createGoogleClient } from '../src/google-client.js';
import { GoogleApiError, GoogleAuthError, GoogleTimeoutError, SyncTokenExpiredError } from '../src/errors.js';

const EVENTS_URL = 'https://www.googleapis.com/calendar/v3/calendars/cal%20one/events/g%3A1';

const client = createGoogleClient({ clientId: 'cid', clientSecret: 'secret' });
const write = {
  summary: 'Renamed',
  startDateTime: '2026-01-05T14:00:00.000Z',
  endDateTime: '2026-01-05T15:00:00.000Z',
};

let fetchMock: Mock<(...args: Parameters<typeof fetch>) => Promise<Response>>;
const realFetch = globalThis.fetch;

function lastCall() {
  const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
  return { url, method: init.method, headers: init.headers as Record<string, string>, body: JSON.parse(init.body as string) };
}

beforeEach(() => {
  fetchMock = vi.fn<(...args: Parameters<typeof fetch>) => Promise<Response>>(async () => new Response('{}', { status: 200 }));
  globalThis.fetch = fetchMock as unknown as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

describe('googleClient.patchEvent', () => {
  it('PATCHes the event so unspecified Google-side fields are preserved', async () => {
    await client.patchEvent('at-1', 'cal one', 'g:1', write);
    const call = lastCall();
    expect(call.url).toBe(EVENTS_URL);
    expect(call.method).toBe('PATCH');
    expect(call.headers.Authorization).toBe('Bearer at-1');
    expect(call.body).toEqual({
      summary: 'Renamed',
      start: { dateTime: '2026-01-05T14:00:00.000Z' },
      end: { dateTime: '2026-01-05T15:00:00.000Z' },
    });
  });

  it('throws GoogleApiError on a non-ok response', async () => {
    fetchMock.mockResolvedValueOnce(new Response('nope', { status: 403 }));
    await expect(client.patchEvent('at-1', 'cal one', 'g:1', write)).rejects.toBeInstanceOf(GoogleApiError);
  });
});

describe('googleClient.insertEvent', () => {
  it('sends a client-chosen id in the body when given', async () => {
    fetchMock.mockResolvedValueOnce(new Response('{"id":"nrbabc12"}', { status: 200 }));
    expect(await client.insertEvent('at-1', 'cal one', write, { id: 'nrbabc12' })).toEqual({ googleEventId: 'nrbabc12' });
    const call = lastCall();
    expect(call.method).toBe('POST');
    expect(call.body).toEqual({ id: 'nrbabc12', summary: 'Renamed', start: { dateTime: write.startDateTime }, end: { dateTime: write.endDateTime } });
  });

  it('sends no id without one (Google picks it), and a status only when the write carries one', async () => {
    fetchMock.mockResolvedValueOnce(new Response('{"id":"g1"}', { status: 200 }));
    await client.insertEvent('at-1', 'cal one', write);
    expect(lastCall().body).not.toHaveProperty('id');
    expect(lastCall().body).not.toHaveProperty('status');
  });

  it('an adopting write sends status confirmed', async () => {
    await client.updateEvent('at-1', 'cal one', 'g:1', { ...write, status: 'confirmed' });
    expect(lastCall().body).toMatchObject({ status: 'confirmed' });
  });
});

describe('googleClient.calendarExists (Calendars: get — the calendar itself, not its calendar-list entry)', () => {
  it('GETs the calendar resource; 200 means it exists', async () => {
    fetchMock.mockResolvedValueOnce(new Response('{"id":"cal one"}', { status: 200 }));
    expect(await client.calendarExists('at-1', 'cal one')).toBe(true);
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toBe('https://www.googleapis.com/calendar/v3/calendars/cal%20one');
    expect(init.method).toBeUndefined();
  });

  it.each([404, 410])('%s means it no longer exists', async (status) => {
    fetchMock.mockResolvedValueOnce(new Response('{"error":{"code":404}}', { status }));
    expect(await client.calendarExists('at-1', 'cal one')).toBe(false);
  });

  it.each([403, 429, 500, 503])('%s is no answer about existence: it throws', async (status) => {
    fetchMock.mockResolvedValueOnce(new Response('nope', { status }));
    await expect(client.calendarExists('at-1', 'cal one')).rejects.toBeInstanceOf(GoogleApiError);
  });
});

describe('GoogleApiError reason and domain', () => {
  it('are parsed from Google\'s JSON error body', async () => {
    const body = JSON.stringify({ error: { errors: [{ domain: 'usageLimits', reason: 'rateLimitExceeded', message: 'Rate Limit Exceeded' }], code: 403, message: 'Rate Limit Exceeded' } });
    fetchMock.mockResolvedValueOnce(new Response(body, { status: 403 }));
    const err = await client.patchEvent('at-1', 'cal one', 'g:1', write).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GoogleApiError);
    expect(err).toMatchObject({ status: 403, reason: 'rateLimitExceeded', domain: 'usageLimits' });
  });

  it.each([
    ['a non-JSON body', 'nope'],
    ['JSON without an errors list', '{"error":{"code":403}}'],
    ['a non-string reason', '{"error":{"errors":[{"reason":42,"domain":null}]}}'],
    ['a reason that is not one word', '{"error":{"errors":[{"reason":"at-1 leaked","domain":"a b"}]}}'],
    ['JSON null', 'null'],
  ])('are undefined for %s', async (_name, body) => {
    fetchMock.mockResolvedValueOnce(new Response(body, { status: 403 }));
    const err = await client.patchEvent('at-1', 'cal one', 'g:1', write).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GoogleApiError);
    expect((err as GoogleApiError).reason).toBeUndefined();
    expect((err as GoogleApiError).domain).toBeUndefined();
    expect((err as Error).message).toBe('Google API error 403: no usable reason'); // never the body: it reaches the log
  });
});

describe('an error reaches the server log, so it quotes no answer and no token', () => {
  it('a refusal says its status and classification only', async () => {
    const body = JSON.stringify({ error: { errors: [{ domain: 'calendar', reason: 'forbiddenForNonOrganizer', message: 'owner@example.com' }], message: 'owner@example.com' } });
    fetchMock.mockResolvedValueOnce(new Response(body, { status: 403 }));
    await expect(client.patchEvent('at-1', 'cal one', 'g:1', write)).rejects.toThrow(/^Google API error 403: forbiddenForNonOrganizer \(calendar\)$/);
  });

  it('a reason with digits in it is one word too', async () => {
    fetchMock.mockResolvedValueOnce(new Response('{"error":{"errors":[{"reason":"dailyLimitExceeded402","domain":"usageLimits"}]}}', { status: 403 }));
    const err = await client.patchEvent('at-1', 'cal one', 'g:1', write).catch((e: unknown) => e);
    expect(err).toMatchObject({ message: 'Google API error 403: dailyLimitExceeded402 (usageLimits)', reason: 'dailyLimitExceeded402', domain: 'usageLimits' });
  });

  it('a 200 that is not JSON stays a SyntaxError (a bug, not an outage), without the body', async () => {
    fetchMock.mockResolvedValueOnce(new Response('owner@example.com', { status: 200 }));
    const err = await client.listEvents({ accessToken: 'at-1', calendarId: 'cal' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SyntaxError);
    expect((err as Error).message).toBe('Google Calendar answered HTTP 200 with a body that is not JSON');
  });

  it('a token no header can carry stays a TypeError, with the token cut out', async () => {
    fetchMock.mockImplementationOnce(realFetch); // refused before anything is sent
    const err = await client.listEvents({ accessToken: 'at-1\nx', calendarId: 'cal' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TypeError);
    expect((err as Error).message).toContain('[redacted]');
    expect(String((err as Error).stack)).not.toContain('at-1');
  });
});

describe('googleClient.updateEvent', () => {
  it('still PUTs (full replace) — used for wholly app-owned scheduled blocks', async () => {
    await client.updateEvent('at-1', 'cal one', 'g:1', write);
    const call = lastCall();
    expect(call.url).toBe(EVENTS_URL);
    expect(call.method).toBe('PUT');
  });
});

describe('request timeout', () => {
  const TIMEOUT_MS = 20;
  const quick = createGoogleClient({ clientId: 'cid', clientSecret: 'secret', requestTimeoutMs: TIMEOUT_MS });

  /** A fetch that never answers on its own — like a real one, it rejects once its signal aborts. */
  function hangUntilAborted(_url: unknown, init?: RequestInit): Promise<Response> {
    return new Promise((_resolve, reject) => {
      const signal = init?.signal;
      if (!signal) return; // no signal = hangs forever (the defect)
      signal.addEventListener('abort', () => reject(signal.reason));
    });
  }

  it('gives up on a hung request after the timeout with a GoogleTimeoutError (a failed Google call)', async () => {
    fetchMock.mockImplementation(hangUntilAborted);
    const err = await quick.listEvents({ accessToken: 'at', calendarId: 'primary', syncToken: 'tok' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GoogleTimeoutError);
    // Callers treat it like any other failed Google call (server: 502), never as a revoked
    // grant ("reconnect" banner) or an expired sync token (full resync).
    expect(err).toBeInstanceOf(GoogleApiError);
    expect(err).not.toBeInstanceOf(GoogleAuthError);
    expect(err).not.toBeInstanceOf(SyncTokenExpiredError);
    expect((err as Error).message).toContain(`${TIMEOUT_MS} ms`);
  });

  it('a timed-out delete is an error, not the tolerated "already gone" 404/410', async () => {
    fetchMock.mockImplementation(hangUntilAborted);
    await expect(quick.deleteEvent('at', 'cal one', 'g:1')).rejects.toBeInstanceOf(GoogleTimeoutError);
  });

  it('applies to every Calendar call, including writes', async () => {
    fetchMock.mockImplementation(hangUntilAborted);
    await expect(quick.insertEvent('at', 'cal', write)).rejects.toBeInstanceOf(GoogleTimeoutError);
    await expect(quick.patchEvent('at', 'cal', 'g:1', write)).rejects.toBeInstanceOf(GoogleTimeoutError);
    await expect(quick.createCalendar('at', 'NotReclaim')).rejects.toBeInstanceOf(GoogleTimeoutError);
  });

  it('also covers a response whose body stalls after the headers arrive', async () => {
    fetchMock.mockImplementation(async (_url, init) => {
      const signal = init!.signal!;
      const body = new ReadableStream({
        start(controller) { signal.addEventListener('abort', () => controller.error(signal.reason)); },
      });
      return new Response(body, { status: 200 });
    });
    await expect(quick.insertEvent('at', 'cal', write)).rejects.toBeInstanceOf(GoogleTimeoutError);
  });

  it('still reports a non-ok answer as GoogleApiError with its real status', async () => {
    fetchMock.mockResolvedValueOnce(new Response('nope', { status: 503 }));
    const err = await quick.patchEvent('at', 'cal', 'g:1', write).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GoogleApiError);
    expect(err).not.toBeInstanceOf(GoogleTimeoutError);
    expect((err as GoogleApiError).status).toBe(503);
  });

  it('defaults to 15 seconds', async () => {
    const timeout = vi.spyOn(AbortSignal, 'timeout');
    await client.patchEvent('at-1', 'cal one', 'g:1', write);
    expect(timeout).toHaveBeenCalledWith(15_000);
    timeout.mockRestore();
  });
});
