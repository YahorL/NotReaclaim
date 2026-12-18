import { afterEach, describe, expect, it, vi } from 'vitest';
import { createHmac } from 'node:crypto';
import type { User } from '@notreclaim/db';
import { readGoogleState } from '../src/auth/google-state.js';
import { buildTestApp, googleCallback, startGoogleFlow, tokenFor, GOOGLE_STATE_COOKIE, type GoogleFlow, type TestAppOptions } from './fakes.js';

/**
 * The web Google sign-in (`/auth/google` and `/auth/google/link` → Google → `/auth/google/callback`)
 * binds its `state` to the browser that started it with a nonce cookie, so a callback carrying
 * someone else's code and state (login CSRF) is refused before the code is exchanged.
 */

const u2: User = {
  id: 'u2', email: 'b@example.com', passwordHash: 'h', isAdmin: false, googleId: null, googleRefreshToken: null,
  googleAuthBrokenAt: null, autoScheduledCalendarId: null, createdAt: new Date(0), updatedAt: new Date(0),
} as User;

/** A test app that counts code exchanges, so a test can assert a refused callback never spent the code. */
function build(opts: TestAppOptions = {}) {
  let exchanges = 0;
  const built = buildTestApp({ ...opts, exchangeGate: async () => { exchanges += 1; } });
  return { ...built, exchanges: () => exchanges };
}

function callback(app: ReturnType<typeof build>['app'], query: Record<string, string>, cookie?: string) {
  return app.inject({
    method: 'GET',
    url: `/auth/google/callback?${new URLSearchParams({ code: 'abc', ...query }).toString()}`,
    headers: cookie ? { cookie } : {},
  });
}

/** An HS256 JWT over `payload`, signed with `secret` (not the app's). */
function signWith(secret: string, payload: Record<string, unknown>): string {
  const part = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
  const body = `${part({ alg: 'HS256', typ: 'JWT' })}.${part(payload)}`;
  return `${body}.${createHmac('sha256', secret).update(body).digest('base64url')}`;
}

/** The JWT payload of a state, decoded without verifying it. */
function payloadOf(state: string): Record<string, unknown> {
  return JSON.parse(Buffer.from(state.split('.')[1]!, 'base64url').toString('utf8')) as Record<string, unknown>;
}

/** `state` with its payload replaced, keeping the original header and signature. */
function withPayload(state: string, payload: Record<string, unknown>): string {
  const [header, , signature] = state.split('.');
  return `${header}.${Buffer.from(JSON.stringify(payload)).toString('base64url')}.${signature}`;
}

function expectRefused(res: Awaited<ReturnType<typeof callback>>) {
  expect(res.statusCode).toBe(403);
  expect(res.json().code).toBe('invalid_state');
}

/** The Set-Cookie that clears the nonce cookie, if the response sent one. */
function clearing(res: Awaited<ReturnType<typeof callback>>) {
  return res.cookies.find((c) => c.name === GOOGLE_STATE_COOKIE && c.value === '');
}

afterEach(() => { vi.useRealTimers(); });

const HTTPS_REDIRECT = 'https://nr.t.ts.net/auth/google/callback';
const HOST_COOKIE = `__Host-${GOOGLE_STATE_COOKIE}`;

/** A sign-in started over https: the nonce from the `__Host-` cookie and the state it is bound to. */
async function startHttpsFlow(app: ReturnType<typeof build>['app']) {
  const start = await app.inject({ method: 'GET', url: '/auth/google' });
  const nonce = start.cookies.find((c) => c.name === HOST_COOKIE)!.value;
  const state = new URL(start.json().url as string).searchParams.get('state')!;
  return { nonce, state };
}

describe('starting the web Google sign-in', () => {
  it('sets a short-lived HttpOnly, SameSite=Lax nonce cookie (plain name over http) and binds the state to it', async () => {
    const { app } = build();
    const res = await app.inject({ method: 'GET', url: '/auth/google' });
    expect(res.statusCode).toBe(200);
    const cookie = res.cookies.find((c) => c.name === GOOGLE_STATE_COOKIE);
    expect(cookie).toMatchObject({ path: '/', httpOnly: true, sameSite: 'Lax', maxAge: 600 });
    expect(cookie?.secure).toBeFalsy(); // the redirect URI is http (local dev)
    expect(cookie?.domain).toBeUndefined();
    expect(cookie!.value.length).toBeGreaterThanOrEqual(43); // 256 random bits, base64url
    const state = new URL(res.json().url as string).searchParams.get('state')!;
    expect(payloadOf(state).st).toMatchObject({ purpose: 'login', n: cookie!.value });
  });

  it('uses a __Host- cookie (Secure, Path=/, no Domain) when the redirect URI is https, so a sibling host cannot plant one', async () => {
    const { app } = build({ googleRedirectUri: HTTPS_REDIRECT });
    const res = await app.inject({ method: 'GET', url: '/auth/google' });
    expect(res.cookies).toHaveLength(1);
    const cookie = res.cookies.find((c) => c.name === HOST_COOKIE);
    expect(cookie).toMatchObject({ path: '/', httpOnly: true, sameSite: 'Lax', secure: true, maxAge: 600 });
    expect(cookie?.domain).toBeUndefined();
  });

  it('gives every start a fresh nonce', async () => {
    const { app } = build();
    const a = await startGoogleFlow(app);
    const b = await startGoogleFlow(app);
    expect(a.nonce).not.toBe(b.nonce);
  });

  it('sets the cookie on the link start too, and its state names the signed-in user', async () => {
    const { app } = build();
    const flow = await startGoogleFlow(app, { token: await tokenFor(app, 'u1') });
    expect(payloadOf(flow.state).st).toMatchObject({ purpose: 'link', userId: 'u1', n: flow.nonce });
  });
});

describe('the web Google callback refuses a state not bound to this browser', () => {
  it('refuses a callback without the nonce cookie, before exchanging the code', async () => {
    const ctx = build();
    const flow = await startGoogleFlow(ctx.app);
    expectRefused(await callback(ctx.app, { state: flow.state }));
    expect(ctx.exchanges()).toBe(0);
  });

  it('refuses a callback without a state (the old fall-through to login)', async () => {
    const ctx = build();
    const flow = await startGoogleFlow(ctx.app);
    expectRefused(await callback(ctx.app, {}, flow.cookie.cookie));
    expect(ctx.exchanges()).toBe(0);
  });

  it('refuses a cookie and a state from two different flows (an attacker\'s state in the victim\'s browser)', async () => {
    const ctx = build();
    const victim = await startGoogleFlow(ctx.app);
    const attacker = await startGoogleFlow(ctx.app);
    expectRefused(await callback(ctx.app, { state: attacker.state }, victim.cookie.cookie));
    expect(ctx.exchanges()).toBe(0);
  });

  it('refuses a tampered state (link target swapped, original signature kept)', async () => {
    const ctx = build({ users: [u2] });
    const flow = await startGoogleFlow(ctx.app, { token: await tokenFor(ctx.app, 'u2') });
    const forged = withPayload(flow.state, { ...payloadOf(flow.state), st: { purpose: 'link', userId: 'u1', n: flow.nonce } });
    expectRefused(await callback(ctx.app, { state: forged }, flow.cookie.cookie));
    expect(ctx.exchanges()).toBe(0);
  });

  it('refuses a state signed with another secret', async () => {
    const ctx = build();
    const flow = await startGoogleFlow(ctx.app);
    const exp = Math.floor(Date.now() / 1000) + 600;
    const forged = signWith('not-the-secret', { st: { purpose: 'login', n: flow.nonce }, exp });
    // The same token signed with the app's secret is accepted: the refusal is the signature's.
    expect(readGoogleState(ctx.app, signWith('test-secret', { st: { purpose: 'login', n: flow.nonce }, exp }))).not.toBeNull();
    expectRefused(await callback(ctx.app, { state: forged }, flow.cookie.cookie));
  });

  it('refuses a validly signed token that is not a Google state: the pre-fix state, a session, a nonce-less link', async () => {
    const ctx = build();
    const flow = await startGoogleFlow(ctx.app);
    await ctx.app.ready();
    const candidates = [
      ctx.app.jwt.sign({ st: { purpose: 'login' } }, { expiresIn: '10m' }), // the format before this fix
      ctx.app.jwt.sign({ st: { purpose: 'link', userId: 'u1' } }, { expiresIn: '10m' }),
      ctx.app.jwt.sign({ st: { purpose: 'link', n: flow.nonce } }, { expiresIn: '10m' }), // link without a user
      ctx.app.jwt.sign({ st: { purpose: 'other', n: flow.nonce } }, { expiresIn: '10m' }),
      ctx.app.jwt.sign({ sub: 'u1', st: { purpose: 'login', n: flow.nonce } }, { expiresIn: '10m' }),
      ctx.app.jwt.sign({ mt: { n: flow.nonce }, st: { purpose: 'login', n: flow.nonce } }, { expiresIn: '10m' }),
      await tokenFor(ctx.app, 'u1'),
    ];
    for (const state of candidates) expectRefused(await callback(ctx.app, { state }, flow.cookie.cookie));
    expect(ctx.exchanges()).toBe(0);
  });

  it('refuses an expired state (older than 10 minutes)', async () => {
    const ctx = build();
    const flow = await startGoogleFlow(ctx.app);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 11 * 60_000);
    expectRefused(await googleCallback(ctx.app, flow));
    expect(ctx.exchanges()).toBe(0);
  });

  it('redirects a refusal to the web client with error=invalid_state when WEB_CLIENT_URL is set', async () => {
    const ctx = build({ webClientUrl: 'http://localhost:5173' });
    const flow = await startGoogleFlow(ctx.app);
    const res = await callback(ctx.app, { state: flow.state });
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe('http://localhost:5173/auth/callback#error=invalid_state');
  });

  it('clears the nonce cookie on a refused callback too', async () => {
    const ctx = build();
    const victim = await startGoogleFlow(ctx.app);
    const attacker = await startGoogleFlow(ctx.app);
    const res = await callback(ctx.app, { state: attacker.state }, victim.cookie.cookie);
    expect(clearing(res)).toMatchObject({ path: '/' });
  });

  it('over https, refuses a plain-named or __Secure- cookie even when it holds the state\'s nonce (only __Host- is trusted)', async () => {
    const ctx = build({ googleRedirectUri: HTTPS_REDIRECT });
    const { nonce, state } = await startHttpsFlow(ctx.app);
    for (const name of [GOOGLE_STATE_COOKIE, `__Secure-${GOOGLE_STATE_COOKIE}`]) {
      expectRefused(await callback(ctx.app, { state }, `${name}=${nonce}`));
    }
    expect(ctx.exchanges()).toBe(0);
    // The same nonce under the __Host- name is accepted: the refusals were the names'.
    expect((await callback(ctx.app, { state }, `${HOST_COOKIE}=${nonce}`)).statusCode).toBe(200);
  });

  it('refuses a callback carrying two cookies of the accepted name, whichever comes first, and clears the cookie', async () => {
    const ctx = build({ googleRedirectUri: HTTPS_REDIRECT });
    const { nonce, state } = await startHttpsFlow(ctx.app);
    const planted = await startHttpsFlow(ctx.app);
    for (const cookie of [
      `${HOST_COOKIE}=${nonce}; ${HOST_COOKIE}=${planted.nonce}`,
      `${HOST_COOKIE}=${planted.nonce}; ${HOST_COOKIE}=${nonce}`,
      `${HOST_COOKIE}=${nonce}; ${HOST_COOKIE}=${nonce}`,
    ]) {
      const res = await callback(ctx.app, { state }, cookie);
      expectRefused(res);
      expect(res.cookies.find((c) => c.name === HOST_COOKIE && c.value === '')).toMatchObject({ path: '/', secure: true });
    }
    expect(ctx.exchanges()).toBe(0);
  });

  it('refuses two plain-named cookies over http too', async () => {
    const ctx = build();
    const flow = await startGoogleFlow(ctx.app);
    const other = await startGoogleFlow(ctx.app);
    expectRefused(await callback(ctx.app, { state: flow.state }, `${GOOGLE_STATE_COOKIE}=${flow.nonce}; ${GOOGLE_STATE_COOKIE}=${other.nonce}`));
    expect(ctx.exchanges()).toBe(0);
  });
});

describe('a valid web Google flow works as before', () => {
  it('logs an existing Google user in and clears the nonce cookie', async () => {
    const ctx = build();
    const res = await googleCallback(ctx.app, await startGoogleFlow(ctx.app));
    expect(res.statusCode).toBe(200);
    expect(res.json().userId).toBe('u1');
    expect(ctx.exchanges()).toBe(1);
    const cleared = clearing(res);
    expect(cleared).toMatchObject({ path: '/', httpOnly: true, sameSite: 'Lax' });
    expect(cleared!.maxAge === 0 || (cleared!.expires?.getTime() ?? Infinity) <= Date.now()).toBe(true);
  });

  it('completes over https with the __Host- cookie and clears it with the same attributes', async () => {
    const ctx = build({ googleRedirectUri: HTTPS_REDIRECT });
    const { nonce, state } = await startHttpsFlow(ctx.app);
    const res = await callback(ctx.app, { state }, `other=1; ${HOST_COOKIE}=${nonce}`);
    expect(res.statusCode).toBe(200);
    expect(res.json().userId).toBe('u1');
    expect(ctx.exchanges()).toBe(1);
    expect(res.cookies.find((c) => c.name === HOST_COOKIE && c.value === '')).toMatchObject({ path: '/', secure: true, httpOnly: true });
  });

  it('links Google to the signed-in user who started the link flow', async () => {
    const ctx = build({ users: [u2] });
    const flow = await startGoogleFlow(ctx.app, { token: await tokenFor(ctx.app, 'u2') });
    const res = await googleCallback(ctx.app, flow);
    expect(res.statusCode).toBe(200);
    expect(res.json().userId).toBe('u2');
    expect((await ctx.users.findById('u2'))?.googleId).toBe('g-1');
  });

  it('signs a new user up with the invite carried through the state (invite mode)', async () => {
    const ctx = build({ registrationMode: 'invite', validInvites: ['INV-1'], users: [] });
    const res = await googleCallback(ctx.app, await startGoogleFlow(ctx.app, { invite: 'INV-1' }));
    expect(res.statusCode).toBe(200);
    expect(await ctx.users.findByEmail('a@example.com')).not.toBeNull();
  });

  it('still refuses a sign-up without an invite in invite mode', async () => {
    const ctx = build({ registrationMode: 'invite', validInvites: ['INV-1'], users: [] });
    const res = await googleCallback(ctx.app, await startGoogleFlow(ctx.app));
    expect(res.statusCode).toBe(403);
    expect(res.json().code).toBe('invalid_invite');
  });

  it('refuses to replay the same state and cookie after a successful callback', async () => {
    const ctx = build();
    const flow: GoogleFlow = await startGoogleFlow(ctx.app);
    expect((await googleCallback(ctx.app, flow)).statusCode).toBe(200);
    expectRefused(await googleCallback(ctx.app, flow, 'second-code'));
    expect(ctx.exchanges()).toBe(1);
  });

  it('works with the MCP surface on (its own cookie plugin in a sibling scope)', async () => {
    const ctx = build({ mcp: true });
    const res = await googleCallback(ctx.app, await startGoogleFlow(ctx.app));
    expect(res.statusCode).toBe(200);
    expect(res.json().userId).toBe('u1');
  });
});

describe('Google sends the browser back without a code (the user cancelled, or Google refused)', () => {
  it('redirects a cancel (error=access_denied) to the web client like other refusals, clearing the cookie, without exchanging', async () => {
    const ctx = build({ webClientUrl: 'http://localhost:5173' });
    const flow = await startGoogleFlow(ctx.app);
    const res = await ctx.app.inject({
      method: 'GET',
      url: `/auth/google/callback?${new URLSearchParams({ error: 'access_denied', state: flow.state }).toString()}`,
      headers: flow.cookie,
    });
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe('http://localhost:5173/auth/callback#error=access_denied');
    expect(clearing(res)).toMatchObject({ path: '/' });
    expect(ctx.exchanges()).toBe(0);
  });

  it('redirects any other Google error, or a callback with no code at all, as google_error', async () => {
    const ctx = build({ webClientUrl: 'http://localhost:5173' });
    for (const query of ['?error=server_error', '', '?state=x']) {
      const res = await ctx.app.inject({ method: 'GET', url: `/auth/google/callback${query}` });
      expect(res.statusCode, query).toBe(302);
      expect(res.headers.location, query).toBe('http://localhost:5173/auth/callback#error=google_error');
    }
    expect(ctx.exchanges()).toBe(0);
  });

  it('answers 400 JSON with the same codes when WEB_CLIENT_URL is not set (API-style clients)', async () => {
    const ctx = build();
    const flow = await startGoogleFlow(ctx.app);
    const cancel = await ctx.app.inject({ method: 'GET', url: '/auth/google/callback?error=access_denied', headers: flow.cookie });
    expect(cancel.statusCode).toBe(400);
    expect(cancel.json()).toMatchObject({ code: 'access_denied' });
    expect(clearing(cancel)).toMatchObject({ path: '/' });
    const noCode = await ctx.app.inject({ method: 'GET', url: '/auth/google/callback' });
    expect(noCode.statusCode).toBe(400);
    expect(noCode.json()).toMatchObject({ code: 'google_error' });
  });
});
