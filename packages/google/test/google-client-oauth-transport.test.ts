import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { inspect } from 'node:util';

// The other OAuth tests replace google-auth-library wholesale, so they pin our side of the
// contract but cannot see what the library itself rejects with. Here the REAL library runs
// against a local HTTP stub: the only change is that each OAuth2Client the wrapper builds has
// its networked endpoints pointed at the stub (the consent URL base, which never hits the
// network, stays Google's). The library makes its requests through its own transport (gaxios →
// node-fetch on Node), not global fetch, so stubbing fetch would not intercept them.
const stub = vi.hoisted(() => ({ base: '' }));
vi.mock('google-auth-library', async (importOriginal) => {
  const actual = await importOriginal<typeof import('google-auth-library')>();
  class OAuth2Client extends actual.OAuth2Client {
    constructor(opts: import('google-auth-library').OAuth2ClientOptions = {}) {
      super({
        ...opts,
        endpoints: {
          tokenInfoUrl: `${stub.base}/tokeninfo`,
          oauth2TokenUrl: `${stub.base}/token`,
          oauth2RevokeUrl: `${stub.base}/revoke`,
          oauth2FederatedSignonPemCertsUrl: `${stub.base}/oauth2/v1/certs`,
          oauth2FederatedSignonJwkCertsUrl: `${stub.base}/oauth2/v3/certs`,
          oauth2IapPublicKeyUrl: `${stub.base}/iap`,
        },
      });
    }
  }
  return { ...actual, OAuth2Client };
});

import { createGoogleClient } from '../src/google-client.js';
import { GoogleApiError, GoogleAuthError, GoogleGrantRevokedError, GoogleNetworkError, GoogleTimeoutError } from '../src/errors.js';

const CLIENT_ID = 'cid.apps.example';
const REDIRECT = 'https://app.example/auth/google/callback';

type Reply = { status: number; body: string; contentType?: string; encoding?: string } | 'hang' | 'reset';
interface Seen { method: string; path: string; contentType?: string; form: Record<string, string> }

/** One reply for every request to a path, or a list answered in turn (the last one repeats). */
let replies: Record<string, Reply | Reply[]> = {};
let seen: Seen[] = [];
let server: http.Server;
let idKey: KeyObject;
let publicPem: string;

const json = (status: number, body: unknown, contentType = 'application/json'): Reply => ({ status, body: JSON.stringify(body), contentType });

function idToken(claims: Record<string, unknown> = {}): string {
  const now = Math.floor(Date.now() / 1000);
  const enc = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
  const data = `${enc({ alg: 'RS256', kid: 'k1', typ: 'JWT' })}.${enc({
    iss: 'https://accounts.google.com', aud: CLIENT_ID, sub: 'g-42', email: 'owner@example.com', email_verified: true,
    iat: now - 10, exp: now + 3600, ...claims,
  })}`;
  return `${data}.${sign('sha256', Buffer.from(data), idKey).toString('base64url')}`;
}

beforeAll(async () => {
  // The key the id_tokens are signed with is the one the stub serves as Google's certificate.
  const pair = generateKeyPairSync('rsa', { modulusLength: 2048 });
  idKey = pair.privateKey;
  publicPem = pair.publicKey.export({ type: 'spki', format: 'pem' }).toString();
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c: Buffer) => (raw += c));
    req.on('end', () => {
      const path = new URL(req.url ?? '/', 'http://stub').pathname;
      seen.push({ method: req.method ?? '', path, contentType: req.headers['content-type'], form: Object.fromEntries(new URLSearchParams(raw)) });
      const queued = replies[path];
      const reply = (Array.isArray(queued) ? (queued.length > 1 ? queued.shift() : queued[0]) : queued) ?? (path === '/oauth2/v1/certs' ? json(200, { k1: publicPem }) : json(404, { error: 'not_found' }));
      if (reply === 'hang') return; // never answers
      if (reply === 'reset') return req.socket.destroy();
      // One request per connection, so no idle keep-alive socket left by an earlier answer can
      // swallow a later attempt and skew the attempt counts below.
      res.writeHead(reply.status, { connection: 'close', ...(reply.contentType ? { 'content-type': reply.contentType } : {}), ...(reply.encoding ? { 'content-encoding': reply.encoding } : {}) });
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
  replies = {};
  seen = [];
  server.closeAllConnections();
});

const client = (requestTimeoutMs?: number) =>
  createGoogleClient({ clientId: CLIENT_ID, clientSecret: 'the-client-secret', ...(requestTimeoutMs ? { requestTimeoutMs } : {}) });

describe('token refresh through the real google-auth-library', () => {
  it('posts the refresh grant and returns the new access token', async () => {
    replies['/token'] = json(200, { access_token: 'at-9', expires_in: 3599, token_type: 'Bearer' });
    const before = Date.now();
    const { accessToken, expiresAt } = await client().refreshAccessToken('rt-1');
    expect(accessToken).toBe('at-9');
    expect(expiresAt).toBeGreaterThanOrEqual(before + 3_599_000);
    expect(expiresAt).toBeLessThanOrEqual(Date.now() + 3_599_000);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ method: 'POST', path: '/token' });
    expect(seen[0]!.contentType).toMatch(/^application\/x-www-form-urlencoded/);
    expect(seen[0]!.form).toEqual({ grant_type: 'refresh_token', refresh_token: 'rt-1', client_id: CLIENT_ID, client_secret: 'the-client-secret' });
  });

  it.each([
    ['400 JSON', json(400, { error: 'invalid_grant', error_description: 'Token has been expired or revoked.' })],
    ['400 JSON sent as text/plain', json(400, { error: 'invalid_grant' }, 'text/plain')],
    ['401 JSON', json(401, { error: 'invalid_grant' })],
  ])('an invalid_grant refusal (%s) is a revoked grant', async (_label, reply) => {
    replies['/token'] = reply;
    await expect(client().refreshAccessToken('rt-1')).rejects.toBeInstanceOf(GoogleGrantRevokedError);
    expect(seen).toHaveLength(1); // a 4xx is not retried
  });

  it.each([
    ['a 400 that is not invalid_grant', json(400, { error: 'invalid_client' })],
    ['invalid_grant under another status (403)', json(403, { error: 'invalid_grant' })],
  ])('%s stays a plain (transient) GoogleAuthError', async (_label, reply) => {
    replies['/token'] = reply;
    const err = await client().refreshAccessToken('rt-1').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GoogleAuthError);
    expect(err).not.toBeInstanceOf(GoogleGrantRevokedError);
  });

  // The attempt counts below are the library's own retry policy (1 + 3 retries for a 5xx/429,
  // 1 + 2 "noResponseRetries" for no answer at all), pinned so a change to it is noticed.
  it('a 5xx outage is not taken for a revocation (the library retries it first)', async () => {
    replies['/token'] = json(503, { error: 'backend_error' });
    const err = await client().refreshAccessToken('rt-1').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GoogleAuthError);
    expect(err).not.toBeInstanceOf(GoogleGrantRevokedError);
    expect(seen.map((s) => `${s.method} ${s.path}`)).toEqual(Array(4).fill('POST /token'));
  }, 60_000);

  it('a reset connection is not taken for a revocation (the library retries it first)', async () => {
    replies['/token'] = 'reset';
    const err = await client().refreshAccessToken('rt-1').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GoogleAuthError);
    expect(err).not.toBeInstanceOf(GoogleGrantRevokedError);
    expect(seen).toHaveLength(3);
  });

  // The library's message can be Google's whole answer or the request's URL, and ours reaches the
  // server log (server/test/google-log-privacy.test.ts checks the log itself).
  it.each<[string, Reply, string]>([
    ['a revoked grant', json(400, { error: 'invalid_grant', error_description: 'rt-1 owner@example.com' }), 'Google refused the stored refresh token (HTTP 400, invalid_grant)'],
    ['another refusal', json(401, { error: 'invalid_client', error_description: 'the-client-secret' }), 'Google token refresh failed (HTTP 401, invalid_client)'],
    ['a refusal that is not JSON', { status: 403, body: '<html>rt-1</html>', contentType: 'text/html' }, 'Google token refresh failed (HTTP 403)'],
    ['an error that is not a plain word', json(400, { error: 'rt-1 owner@example.com' }), 'Google token refresh failed (HTTP 400)'],
    ['a lost connection', 'reset', 'Google token refresh failed (no usable answer: ECONNRESET)'],
    ['a hung request', 'hang', 'Google token refresh failed (no response within 150 ms)'],
    ['an answer without an access token', json(200, { id_token: 'eyJ' }), 'No access token after refresh'],
  ])('the error for %s is in our words and carries nothing of the request or the answer', async (_label, reply, message) => {
    replies['/token'] = reply;
    const err = (await client(150).refreshAccessToken('rt-1').catch((e: unknown) => e)) as Error;
    expect(err).toBeInstanceOf(GoogleAuthError);
    expect(err.message).toBe(message);
    const everything = [inspect(err, { depth: 20, showHidden: true }), JSON.stringify(err), String(err.stack), String(err.cause)].join('\n');
    for (const secret of ['rt-1', 'the-client-secret', 'owner@example.com', 'eyJ', '127.0.0.1']) expect(everything).not.toContain(secret);
  });

  it('a refused connection is not taken for a revocation', async () => {
    const closed = http.createServer();
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
    const { port } = closed.address() as AddressInfo;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    const base = stub.base;
    stub.base = `http://127.0.0.1:${port}`;
    try {
      const err = await client().refreshAccessToken('rt-1').catch((e: unknown) => e);
      expect(err).toBeInstanceOf(GoogleAuthError);
      expect(err).not.toBeInstanceOf(GoogleGrantRevokedError);
    } finally {
      stub.base = base;
    }
  });

  it('a hung token endpoint is cut off by the request timeout, as a transient GoogleAuthError', async () => {
    replies['/token'] = 'hang';
    const started = Date.now();
    const err = await client(150).refreshAccessToken('rt-1').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GoogleAuthError);
    expect(err).not.toBeInstanceOf(GoogleGrantRevokedError);
    // Each attempt is aborted at the timeout, and the library retries a timed-out attempt twice.
    expect(seen.map((s) => `${s.method} ${s.path}`)).toEqual(Array(3).fill('POST /token'));
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(150 * 3);
    expect(elapsed).toBeLessThan(150 * 3 + 2_000);
  });
});

describe('code exchange and id_token verification through the real google-auth-library', () => {
  /** What both exchanges reject with (undefined if one did not). */
  const bothFail = async (requestTimeoutMs?: number) => {
    const failure = (p: Promise<unknown>) => p.then(() => undefined, (e: unknown) => e);
    return [
      await failure(client(requestTimeoutMs).exchangeCode('the-code', REDIRECT)),
      await failure(client(requestTimeoutMs).exchangeIdentityCode('the-code', REDIRECT)),
    ];
  };
  const tokens = (claims: Record<string, unknown> = {}) =>
    json(200, { access_token: 'at-1', refresh_token: 'rt-1', id_token: idToken(claims), expires_in: 3599, token_type: 'Bearer' });

  it('exchanges the code and verifies the id_token against the served certificates', async () => {
    replies['/token'] = tokens();
    const result = await client().exchangeCode('the-code', REDIRECT);
    expect(result).toMatchObject({ refreshToken: 'rt-1', accessToken: 'at-1', googleUserId: 'g-42', email: 'owner@example.com', emailVerified: true });
    expect(seen.map((s) => `${s.method} ${s.path}`)).toEqual(['POST /token', 'GET /oauth2/v1/certs']);
    expect(seen[0]!.form).toEqual({
      grant_type: 'authorization_code', code: 'the-code', redirect_uri: REDIRECT, client_id: CLIENT_ID, client_secret: 'the-client-secret',
    }); // no PKCE, so no code_verifier (google-auth-library 9 sent it empty; 10+ drops it)
  });

  it.each([
    ['another audience', { aud: 'someone-else' }, 'Wrong recipient'],
    ['another issuer', { iss: 'https://evil.example' }, 'Invalid issuer'],
    ['an expired token', { iat: Math.floor(Date.now() / 1000) - 7200, exp: Math.floor(Date.now() / 1000) - 3600 }, 'Token used too late'],
    ['a token from the future', { iat: Math.floor(Date.now() / 1000) + 3600, exp: Math.floor(Date.now() / 1000) + 7200 }, 'Token used too early'],
  ])('refuses an id_token with %s', async (_label, claims, reason) => {
    replies['/token'] = tokens(claims);
    for (const err of await bothFail()) {
      expect(err).toBeInstanceOf(GoogleAuthError);
      expect((err as Error).message).toBe(`Google's id_token was refused: ${reason}`);
    }
  });

  it('refuses an id_token signed by another key', async () => {
    const forged = idToken();
    const otherKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
    const data = forged.split('.').slice(0, 2).join('.');
    replies['/token'] = json(200, { access_token: 'a', refresh_token: 'r', id_token: `${data}.${sign('sha256', Buffer.from(data), otherKey).toString('base64url')}` });
    for (const err of await bothFail()) {
      expect(err).toBeInstanceOf(GoogleAuthError);
      expect((err as Error).message).toBe("Google's id_token was refused: Invalid token signature");
    }
  });

  it.each([
    ['a refused, expired or reused code', json(400, { error: 'invalid_grant', error_description: 'Malformed auth code.' }), 'HTTP 400, invalid_grant'],
    ['a wrong client secret', json(401, { error: 'invalid_client' }), 'HTTP 401, invalid_client'],
    ['a body that is not an OAuth error', { status: 403, body: '<html>the-code</html>', contentType: 'text/html' } as Reply, 'HTTP 403'],
    ['an error code that is not a plain word', json(400, { error: 'the-code owner@example.com' }), 'HTTP 400'],
  ])('%s is a GoogleAuthError, asked for once', async (_label, reply, detail) => {
    replies['/token'] = reply;
    for (const err of await bothFail()) {
      expect(err).toBeInstanceOf(GoogleAuthError);
      expect(err).not.toBeInstanceOf(GoogleGrantRevokedError); // says nothing about a stored grant
      expect((err as Error).message).toBe(`Google refused the sign-in code (${detail})`);
    }
    expect(seen).toHaveLength(2); // one request per exchange
  });

  // The code is single use: a second attempt with a code Google already redeemed is answered
  // invalid_grant (RFC 6749 4.1.2 also asks for the tokens it gave out to be revoked), which would
  // report a network problem as a refused code. So the exchange makes one attempt.
  it.each([
    ['408', json(408, { error: 'timeout' }), 408],
    ['429', json(429, { error: 'rate_limited' }), 429],
    ['503', json(503, { error: 'backend_error' }), 503],
  ])('a %s from the token endpoint is Google being unusable, and the code is not sent again', async (_label, reply, status) => {
    replies['/token'] = [reply, json(400, { error: 'invalid_grant' })];
    const err = await client().exchangeCode('the-code', REDIRECT).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GoogleApiError);
    expect((err as GoogleApiError).status).toBe(status);
    expect(seen).toHaveLength(1);
  });

  it('a connection lost during the exchange is a GoogleNetworkError, and the code is not sent again', async () => {
    replies['/token'] = ['reset', json(400, { error: 'invalid_grant' })];
    const err = await client().exchangeCode('the-code', REDIRECT).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GoogleNetworkError);
    expect((err as Error).message).toBe('Google API error 503: no answer: ECONNRESET');
    expect(seen).toHaveLength(1);
  });

  it('an answer that cannot be decompressed is a GoogleNetworkError', async () => {
    replies['/token'] = { status: 200, body: 'not gzip', contentType: 'application/json', encoding: 'gzip' };
    for (const err of await bothFail()) {
      expect(err).toBeInstanceOf(GoogleNetworkError);
      expect((err as Error).message).toBe('Google API error 503: no answer: Z_DATA_ERROR');
    }
  });

  it.each([['null', null], ['an empty object', {}], ['a string', 'x']])('a 200 whose JSON body is %s is a GoogleAuthError', async (_label, body) => {
    replies['/token'] = json(200, body);
    for (const err of await bothFail()) expect(err).toBeInstanceOf(GoogleAuthError);
  });

  it('a hung token endpoint is a GoogleTimeoutError after one timeout, and the code is not sent again', async () => {
    replies['/token'] = ['hang', json(400, { error: 'invalid_grant' })];
    const started = Date.now();
    const err = await client(1_000).exchangeCode('the-code', REDIRECT).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GoogleTimeoutError);
    expect(seen.map((s) => `${s.method} ${s.path}`)).toEqual(['POST /token']);
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(999);
    expect(elapsed).toBeLessThan(1_000 + 2_000);
  });

  it('a hung certificate endpoint is a GoogleTimeoutError (that read is still retried twice)', async () => {
    replies['/token'] = tokens();
    replies['/oauth2/v1/certs'] = 'hang';
    const started = Date.now();
    await expect(client(150).exchangeIdentityCode('the-code', REDIRECT)).rejects.toBeInstanceOf(GoogleTimeoutError);
    expect(seen.map((s) => `${s.method} ${s.path}`)).toEqual(['POST /token', ...Array(3).fill('GET /oauth2/v1/certs')]);
    const elapsed = Date.now() - started;
    expect(elapsed).toBeGreaterThanOrEqual(150 * 3);
    expect(elapsed).toBeLessThan(150 * 3 + 2_000);
  });

  it('a certificate endpoint that refuses is Google being unusable, not a refused sign-in', async () => {
    replies['/token'] = tokens();
    replies['/oauth2/v1/certs'] = json(404, { error: 'not_found' });
    const err = await client().exchangeCode('the-code', REDIRECT).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GoogleApiError);
    expect((err as GoogleApiError).status).toBe(404);
  });

  // The library's own errors hold the request (the code), the answer (tokens) and, in the
  // id_token ones, the JWT or its claims in the message.
  it.each([
    ['a refused code', () => { replies['/token'] = json(400, { error: 'invalid_grant', error_description: 'the-code owner@example.com' }); }],
    ['a 429 that carries tokens', () => { replies['/token'] = json(429, { error: 'x', refresh_token: 'rt-1', id_token: idToken() }); }],
    ['a lost connection', () => { replies['/token'] = 'reset'; }],
    ['a timeout', () => { replies['/token'] = 'hang'; }],
    ['an expired id_token', () => { replies['/token'] = tokens({ exp: 1000, iat: 1 }); }],
    ['an id_token for another audience', () => { replies['/token'] = tokens({ aud: 'someone-else' }); }],
    ['an id_token with an unknown key', () => { replies['/token'] = tokens(); replies['/oauth2/v1/certs'] = json(200, { other: publicPem }); }],
    ['an unreadable id_token', () => { replies['/token'] = json(200, { access_token: 'at-1', refresh_token: 'rt-1', id_token: 'owner@example.com.x.y' }); }],
    ['refused certificates', () => { replies['/token'] = tokens(); replies['/oauth2/v1/certs'] = json(404, {}); }],
  ])('the error for %s carries no code, token, email or secret', async (_label, arrange) => {
    arrange();
    for (const err of await bothFail(150)) {
      expect(err).toBeInstanceOf(Error);
      const everything = [
        inspect(err, { depth: 20, showHidden: true }), JSON.stringify(err), String((err as Error).stack), String((err as Error).cause),
      ].join('\n');
      for (const secret of ['the-code', 'eyJ', 'rt-1', 'at-1', 'owner@example.com', 'the-client-secret', 'g-42']) expect(everything).not.toContain(secret);
    }
  });
});

describe('consent URLs from the real google-auth-library', () => {
  it('the calendar consent URL asks for offline access, consent, and the calendar scope', () => {
    const url = new URL(client().getConsentUrl(REDIRECT, 'st.ate'));
    expect(url.origin + url.pathname).toBe('https://accounts.google.com/o/oauth2/v2/auth');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      access_type: 'offline', prompt: 'consent', scope: 'openid email https://www.googleapis.com/auth/calendar',
      state: 'st.ate', response_type: 'code', client_id: CLIENT_ID, redirect_uri: REDIRECT,
    });
  });

  it('the identity consent URL asks for openid email only, with no offline access', () => {
    const url = new URL(client().getIdentityConsentUrl(REDIRECT, 'tx'));
    expect(Object.fromEntries(url.searchParams)).toEqual({
      prompt: 'select_account', scope: 'openid email', state: 'tx', response_type: 'code', client_id: CLIENT_ID, redirect_uri: REDIRECT,
    });
  });
});
