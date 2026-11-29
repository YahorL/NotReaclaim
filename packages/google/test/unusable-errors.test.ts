import { afterEach, describe, expect, it, vi } from 'vitest';
import { createGoogleClient } from '../src/google-client.js';
import {
  GoogleApiError, GoogleAuthError, GoogleGrantRevokedError, GoogleNetworkError, GoogleNotConnectedError,
  GoogleTimeoutError, SyncTokenExpiredError, isGoogleNoAnswer, isGoogleUnusable,
} from '../src/errors.js';

afterEach(() => { vi.unstubAllGlobals(); });

describe('a Calendar request that never reaches Google', () => {
  const client = createGoogleClient({ clientId: 'cid', clientSecret: 'secret', requestTimeoutMs: 1000 });

  it('fails with GoogleNetworkError (a failed Google call with no answer), keeping the cause', async () => {
    const cause = new TypeError('fetch failed');
    vi.stubGlobal('fetch', vi.fn(async () => { throw cause; }));
    const err = await client.deleteEvent('tok', 'cal', 'evt').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GoogleNetworkError);
    expect(err).toBeInstanceOf(GoogleApiError);
    expect(err).not.toBeInstanceOf(GoogleTimeoutError);
    expect((err as GoogleNetworkError).cause).toBe(cause);
    expect((err as Error).name).toBe('GoogleNetworkError');
  });

  it('applies to listings too', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw new TypeError('fetch failed'); }));
    await expect(client.listEvents({ accessToken: 'tok', calendarId: 'cal' })).rejects.toBeInstanceOf(GoogleNetworkError);
  });
});

describe('isGoogleNoAnswer / isGoogleUnusable', () => {
  const usable: Array<[string, unknown]> = [
    ['a bare TypeError (a bug, not the network)', new TypeError("Cannot read properties of undefined (reading 'x')")],
    ['an unknown error', new Error('boom')],
    ['a 403 refusal that is not a usage limit', new GoogleApiError(403, 'forbidden', 'forbiddenForNonOrganizer', 'calendar')],
    ['a 404', new GoogleApiError(404, 'Not Found', 'notFound', 'global')],
    ['a 400', new GoogleApiError(400, 'bad')],
    ['an expired sync token', new SyncTokenExpiredError()],
    ['no Google account', new GoogleNotConnectedError('u1')],
  ];
  const unusable: Array<[string, unknown]> = [
    ['a timeout', new GoogleTimeoutError(15000)],
    ['a network failure', new GoogleNetworkError(new TypeError('fetch failed'))],
    ['a failed token refresh', new GoogleAuthError('token endpoint down')],
    ['a revoked grant', new GoogleGrantRevokedError()],
    ['a 401', new GoogleApiError(401, 'invalid credentials')],
    ['a 429', new GoogleApiError(429, 'Rate Limit Exceeded')],
    ['a 500', new GoogleApiError(500, 'backend')],
    ['a 503', new GoogleApiError(503, 'backend')],
    ['a 403 usage limit', new GoogleApiError(403, 'x', 'userRateLimitExceeded', 'usageLimits')],
  ];

  it.each(unusable)('%s makes Google unusable for this cycle', (_n, err) => {
    expect(isGoogleUnusable(err)).toBe(true);
  });

  it.each(usable)('%s does not', (_n, err) => {
    expect(isGoogleUnusable(err)).toBe(false);
  });

  it('only a timeout and a network failure are "no answer at all"', () => {
    expect(isGoogleNoAnswer(new GoogleTimeoutError(1))).toBe(true);
    expect(isGoogleNoAnswer(new GoogleNetworkError(new TypeError('fetch failed')))).toBe(true);
    for (const [, err] of [...usable, ...unusable.slice(2)]) expect(isGoogleNoAnswer(err)).toBe(false);
  });
});

describe('only a real network failure is wrapped (Review A, 2026-11-29)', () => {
  const client = createGoogleClient({ clientId: 'cid', clientSecret: 'secret', requestTimeoutMs: 1000 });
  it('a fetch-time programming error (an invalid header value, a bad URL) is rethrown as it is: a bug stays loud', async () => {
    const header = new TypeError('Headers.append: "a\\nb" is an invalid header value.');
    vi.stubGlobal('fetch', vi.fn(async () => { throw header; }));
    await expect(client.deleteEvent('tok', 'cal', 'evt')).rejects.toBe(header);
    const url = new TypeError('Failed to parse URL from x', { cause: Object.assign(new TypeError('Invalid URL'), { code: 'ERR_INVALID_URL' }) });
    vi.stubGlobal('fetch', vi.fn(async () => { throw url; }));
    await expect(client.deleteEvent('tok', 'cal', 'evt')).rejects.toBe(url);
  });
});

describe('the client boundary, row by row (re-review, 2026-11-29)', () => {
  const client = createGoogleClient({ clientId: 'cid', clientSecret: 'secret', requestTimeoutMs: 1000 });
  const failed = (code: string) => new TypeError('fetch failed', { cause: Object.assign(new Error(code), { code }) });
  it.each([
    ['connection refused', failed('ECONNREFUSED')],
    ['connection closed before the response', failed('UND_ERR_SOCKET')],
    ['malformed response', failed('HPE_INVALID_CONSTANT')],
    ['DNS failure', failed('ENOTFOUND')],
    ['a reset reported under another message, with a network code', new TypeError('terminated', { cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }) })],
  ])('%s → GoogleNetworkError', async (_n, err) => {
    vi.stubGlobal('fetch', vi.fn(async () => { throw err; }));
    await expect(client.deleteEvent('tok', 'cal', 'evt')).rejects.toBeInstanceOf(GoogleNetworkError);
  });

  it('a body cut mid-read (headers arrived) → GoogleNetworkError', async () => {
    const cut = new TypeError('terminated', { cause: Object.assign(new Error('other side closed'), { code: 'UND_ERR_SOCKET' }) });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"items": ['));
        controller.error(cut);
      },
    }), { status: 200 })));
    const err = await client.listEvents({ accessToken: 'tok', calendarId: 'cal' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GoogleNetworkError);
    expect((err as GoogleNetworkError).cause).toBe(cut);
  });

  it('a TypeError with no network cause (an invalid header value) stays loud', async () => {
    const header = new TypeError('Headers.append: "a\\nb" is an invalid header value.');
    vi.stubGlobal('fetch', vi.fn(async () => { throw header; }));
    await expect(client.deleteEvent('tok', 'cal', 'evt')).rejects.toBe(header);
  });
});
