import { describe, it, expect, vi, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import { randomBytes } from 'node:crypto';
import type { CalendarEvent } from '@notreclaim/db';

// What a failed Google call leaves in the server log: our own words, the HTTP status and Google's
// one-word error, never Google's text nor a token. The real google-auth-library and the real Calendar
// client run against a local HTTP stub, and the app's real logger is captured.
const stub = vi.hoisted(() => ({ base: '' }));
const PLANTED = 'PLANTED';
vi.mock('google-auth-library', async (importOriginal) => {
  const actual = await importOriginal<typeof import('google-auth-library')>();
  class OAuth2Client extends actual.OAuth2Client {
    constructor(opts: import('google-auth-library').OAuth2ClientOptions = {}) {
      super({ ...opts, endpoints: { oauth2TokenUrl: `${stub.base}/token?key=PLANTED-url` } });
    }
  }
  return { ...actual, OAuth2Client };
});

import { createGoogleClient, createTokenService, encryptToken } from '@notreclaim/google';
import { buildTestApp, tokenFor } from './fakes.js';
import { createReachabilityWiring } from '../src/google-reachability.js';

type Reply = { status: number; body: string; type?: string } | 'hang' | 'reset' | 'garbage' | 'cut';
let token: Reply;
let calendar: Reply;
let server: http.Server;
const realFetch = globalThis.fetch;

const json = (status: number, body: unknown): Reply => ({ status, body: JSON.stringify(body), type: 'application/json' });
const GOOD_TOKEN = json(200, { access_token: `ya29.${PLANTED}-access`, expires_in: 3599, token_type: 'Bearer' });

beforeAll(async () => {
  server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const reply = req.url!.startsWith('/token') ? token : calendar;
      if (reply === 'hang') return;
      if (reply === 'reset') return req.socket.destroy();
      if (reply === 'garbage') return void req.socket.end(`${PLANTED}-garbage ${PLANTED}\r\n\r\n`);
      const headers = { connection: 'close', 'x-debug': `${PLANTED}-header`, 'set-cookie': `s=${PLANTED}-cookie`, 'www-authenticate': `Bearer realm="${PLANTED}-realm"` };
      if (reply === 'cut') {
        res.writeHead(200, { ...headers, 'content-type': 'application/json', 'content-length': '1000' });
        res.write(`{"items":["${PLANTED}-cut"`, () => req.socket.destroy());
        return;
      }
      res.writeHead(reply.status, { ...headers, ...(reply.type ? { 'content-type': reply.type } : {}) });
      res.end(reply.body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  stub.base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});
beforeEach(() => {
  token = GOOD_TOKEN;
  calendar = json(200, { items: [] });
  vi.stubGlobal('fetch', (url: string | URL, init?: RequestInit) => {
    const u = new URL(url);
    if (u.origin !== 'https://www.googleapis.com') throw new Error('unexpected origin');
    return realFetch(`${stub.base}${u.pathname}?key=${PLANTED}-url`, init);
  });
});
afterEach(() => { vi.unstubAllGlobals(); });

const event: CalendarEvent = {
  id: 'e1', userId: 'u1', googleCalendarId: 'primary', googleEventId: 'g1', title: 'Standup', source: 'app', kind: 'event',
  startsAt: new Date('2026-01-05T10:00:00.000Z'), endsAt: new Date('2026-01-05T10:30:00.000Z'), createdAt: new Date(0), updatedAt: new Date(0),
};

/**
 * One failing Google call through each way an error reaches the log: a best-effort write-back
 * (`warn({ err })`), a failed replan (the error handler) and a failed poll (describeError, or
 * `error(err)`). Answers the errors' own lines.
 */
async function logOf(): Promise<string> {
  const lines: string[] = [];
  const key = randomBytes(32);
  const client = createGoogleClient({ clientId: 'cid', clientSecret: `${PLANTED}-client-secret`, requestTimeoutMs: 150 });
  const listEvents = async () => {
    const accessToken = await built.deps.google.tokens.getAccessToken('u1', 0);
    await client.listEvents({ accessToken, calendarId: 'primary', syncToken: `${PLANTED}-sync` });
  };
  const built = buildTestApp({
    calendarEvents: [event],
    logStream: new Writable({ write(chunk, _enc, done) { lines.push(String(chunk)); done(); } }),
    replan: async () => { await listEvents(); throw new Error('the call did not fail'); },
  });
  const tokens = createTokenService({ client, users: built.deps.repos.users, encryptionKey: key });
  await built.deps.repos.users.update('u1', { googleRefreshToken: encryptToken(`${PLANTED}-refresh`, key) });
  built.deps.google.tokens = tokens;
  built.deps.google.client = client;
  const auth = { authorization: `Bearer ${await tokenFor(built.app)}` };

  expect((await built.app.inject({ method: 'DELETE', url: '/calendar/events/e1', headers: auth })).statusCode).toBe(204);
  const replanned = await built.app.inject({ method: 'POST', url: '/schedule/replan', headers: auth });
  expect(replanned.statusCode).toBeGreaterThanOrEqual(400);
  expect(replanned.body).not.toContain(PLANTED);

  const wiring = createReachabilityWiring({
    log: { warn: (f, m) => built.app.log.warn(f, m), info: (f, m) => built.app.log.info(f, m), error: (e) => built.app.log.error(e) },
    emit: () => {},
  });
  const err = await listEvents().then(() => undefined, (e: unknown) => e);
  wiring.onSyncFailed('u1', err, 0);
  built.app.log.error(err);
  await new Promise((resolve) => setImmediate(resolve));
  const errors = lines.filter((l) => (JSON.parse(l) as { level: number }).level >= 40);
  expect(errors.length).toBeGreaterThanOrEqual(2);
  expect(lines.join('')).not.toContain(PLANTED);
  return errors.join('');
}

describe('a failed token refresh in the server log', () => {
  it.each<[string, Reply, string]>([
    ['a revoked grant', json(400, { error: 'invalid_grant', error_description: `${PLANTED}-description` }), 'HTTP 400, invalid_grant'],
    ['a refusal that is not JSON', { status: 403, body: `<html>${PLANTED}-page</html>`, type: 'text/html' }, 'HTTP 403'],
    ['an error word that is not one', json(400, { error: `${PLANTED} someone@example.com` }), 'HTTP 400'],
    ['an error object', json(400, { error: { message: `${PLANTED}-message`, status: `${PLANTED}-status` } }), 'HTTP 400'],
    ['a 500', json(500, { error: 'internal_failure', error_description: `${PLANTED}-description` }), 'HTTP 500, internal_failure'],
    ['a 500 with a text body', { status: 500, body: `${PLANTED}-text`, type: 'text/plain' }, 'HTTP 500'],
    ['a lost connection', 'reset', 'ECONNRESET'],
    ['an answer that is not HTTP', 'garbage', 'HPE_INVALID_CONSTANT'],
    ['a hung request', 'hang', 'no response within 150 ms'],
    ['a 200 that is not JSON', { status: 200, body: `${PLANTED}-ok`, type: 'application/json' }, 'Google token refresh failed (no usable answer'],
    ['a 200 without an access token', json(200, { id_token: `${PLANTED}-id` }), 'No access token after refresh'],
  ])('%s: our words only', async (_label, reply, says) => {
    token = reply;
    expect(await logOf()).toContain(says);
  }, 60_000);

  it('a refused connection: the network code, not the URL', async () => {
    const base = stub.base;
    stub.base = 'http://127.0.0.1:1';
    try {
      expect(await logOf()).toContain('ECONNREFUSED');
    } finally {
      stub.base = base;
    }
  }, 60_000);
});

describe('a failed Calendar request in the server log', () => {
  it.each<[string, Reply, string]>([
    ['a refusal with a classification', json(403, { error: { code: 403, message: `${PLANTED}-message`, errors: [{ reason: 'forbiddenForNonOrganizer', domain: 'calendar', message: PLANTED }] } }), 'Google API error 403: forbiddenForNonOrganizer (calendar)'],
    ['a refusal whose reason is not a word', json(400, { error: { errors: [{ reason: `${PLANTED} 1`, domain: `${PLANTED} 2` }] } }), 'Google API error 400: no usable reason'],
    ['a refusal that is not JSON', { status: 404, body: `<html>${PLANTED}</html>`, type: 'text/html' }, 'Google API error 404'],
    ['a 500', { status: 500, body: `${PLANTED}-body`, type: 'text/plain' }, 'Google API error 500'],
    ['a 401', json(401, { error: { message: `ya29.${PLANTED}`, errors: [{ reason: 'authError', domain: 'global' }] } }), 'Google API error 401: authError (global)'],
    ['a lost connection', 'reset', '"code":"UND_ERR_SOCKET"},"msg":"Google Calendar cannot be used'],
    ['an answer that is not HTTP', 'garbage', '"code":"HPE_INVALID_CONSTANT"},"msg":"Google Calendar cannot be used'],
    ['a hung request', 'hang', 'no response within 150 ms'],
  ])('%s: our words only', async (_label, reply, says) => {
    calendar = reply;
    expect(await logOf()).toContain(says);
  });

  // Only a listing reads the body of a 200, so these go by the replan and the poll alone.
  it.each<[string, Reply]>([
    ['an answer cut off', 'cut'],
    ['a 200 that is not JSON', { status: 200, body: `${PLANTED}-ok`, type: 'application/json' }],
  ])('%s: our words only', async (_label, reply) => {
    calendar = reply;
    await logOf();
  });

  it('an access token no header can carry: a bug stays loud, without the token', async () => {
    token = json(200, { access_token: `ya29.${PLANTED}\nx`, expires_in: 3599 });
    expect(await logOf()).toContain('is an invalid header value');
  });
});
