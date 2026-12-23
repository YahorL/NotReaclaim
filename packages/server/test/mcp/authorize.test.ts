import { describe, it, expect, vi } from 'vitest';
import { createHash, createHmac } from 'node:crypto';
import { Writable } from 'node:stream';
import type { User } from '@notreclaim/db';
import { GoogleApiError, GoogleAuthError, GoogleTimeoutError } from '@notreclaim/google';
import { buildTestApp, TEST_MCP_PUBLIC_URL, type TestAppOptions } from '../fakes.js';
import { newSecret, safeEqual, sha256Hex } from '../../src/crypto.js';
import { verifyPkce } from '../../src/mcp/oauth/crypto.js';
import { escapeHtml, pageHeaders } from '../../src/mcp/oauth/pages.js';

const CIMD_URL = 'https://claude.ai/oauth/mcp-oauth-client-metadata';
const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';
const RESOURCE = `${TEST_MCP_PUBLIC_URL}/mcp`;
const CALLBACK = `${TEST_MCP_PUBLIC_URL}/oauth/google/callback`;
const CHALLENGE = createHash('sha256').update('v'.repeat(43)).digest('base64url');
const COOKIE = '__Host-nr_mcp_tx';
const PUBLIC = { 'x-notreclaim-surface': 'public' };
const DOC = { client_id: CIMD_URL, client_name: 'Claude', redirect_uris: [REDIRECT] };
const CSP = "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; form-action 'self' https://claude.ai";
const NOT_LINKED = 'This Google account is not linked to a NotReclaim user. Sign in to NotReclaim on your tailnet and link Google in Settings first.';

type Built = ReturnType<typeof setup>;
type Res = Awaited<ReturnType<Built['app']['inject']>>;

function setup(opts: TestAppOptions & { doc?: unknown } = {}) {
  const { doc = DOC, ...rest } = opts;
  const fetch = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
    new Response(JSON.stringify(doc), { status: 200, headers: { 'content-type': 'application/json' } }));
  const built = buildTestApp({ mcp: true, mcpFetch: fetch as unknown as typeof globalThis.fetch, ...rest });
  return { ...built, fetch };
}

function authorizeUrl(overrides: Record<string, string | undefined> = {}): string {
  const params: Record<string, string | undefined> = {
    response_type: 'code', client_id: CIMD_URL, redirect_uri: REDIRECT, code_challenge: CHALLENGE,
    code_challenge_method: 'S256', state: 'client-state', resource: RESOURCE, scope: '', ...overrides,
  };
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined) q.set(k, v);
  return `/oauth/authorize?${q.toString()}`;
}

const authorize = (built: Built, overrides?: Record<string, string | undefined>) =>
  built.app.inject({ method: 'GET', url: authorizeUrl(overrides), headers: PUBLIC });

function expectPageHeaders(res: Res): void {
  expect(res.headers['content-security-policy']).toBe(CSP);
  expect(res.headers['cache-control']).toBe('no-store');
  expect(res.headers['referrer-policy']).toBe('no-referrer');
}

function expectErrorPage(res: Res, status = 400): void {
  expect(res.statusCode).toBe(status);
  expect(res.headers['content-type']).toMatch(/^text\/html/);
  expect(res.headers.location).toBeUndefined();
  expect(res.body).not.toMatch(/name="decision"/);
  expectPageHeaders(res);
}

/** Authorize → the nonce cookie and the Google `state` (the authorize tx). */
async function startFlow(built: Built, overrides?: Record<string, string | undefined>) {
  const res = await authorize(built, overrides);
  expect(res.statusCode).toBe(302);
  const nonce = res.cookies.find((c) => c.name === COOKIE)!.value;
  const state = new URL(res.headers.location as string).searchParams.get('state')!;
  return { nonce, state };
}

function callback(built: Built, q: Record<string, string | undefined>, nonce?: string) {
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(q)) if (v !== undefined) params.set(k, v);
  return built.app.inject({
    method: 'GET',
    url: `/oauth/google/callback?${params.toString()}`,
    headers: { ...PUBLIC, ...(nonce !== undefined ? { cookie: `${COOKIE}=${nonce}` } : {}) },
  });
}

const field = (html: string, name: string) => new RegExp(`name="${name}" value="([^"]*)"`).exec(html)?.[1];

/** Authorize → Google callback → the consent page's tx and csrf. */
async function toConsent(built: Built) {
  const { nonce, state } = await startFlow(built);
  const page = await callback(built, { code: 'google-code', state }, nonce);
  expect(page.statusCode).toBe(200);
  return { nonce, tx: field(page.body, 'tx')!, csrf: field(page.body, 'csrf')!, page };
}

function consent(built: Built, form: Record<string, string | undefined>, nonce?: string) {
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(form)) if (v !== undefined) body.set(k, v);
  return built.app.inject({
    method: 'POST',
    url: '/oauth/consent',
    payload: body.toString(),
    headers: {
      ...PUBLIC,
      'content-type': 'application/x-www-form-urlencoded',
      ...(nonce !== undefined ? { cookie: `${COOKIE}=${nonce}` } : {}),
    },
  });
}

function captureLogs() {
  const lines: string[] = [];
  const stream = new Writable({ write(chunk, _e, done) { lines.push(String(chunk)); done(); } });
  return { stream, text: () => lines.join('') };
}

const unlinkedUser = { id: 'u1', email: 'a@example.com', passwordHash: null, isAdmin: false, googleId: null,
  googleRefreshToken: null, googleAuthBrokenAt: null, autoScheduledCalendarId: null,
  createdAt: new Date(0), updatedAt: new Date(0) } as User;

describe('GET /oauth/authorize', () => {
  it('a valid request sets the nonce cookie and 302s to Google with state = an authorize tx', async () => {
    const built = setup();
    const res = await authorize(built);
    expect(res.statusCode).toBe(302);

    const cookie = res.cookies.find((c) => c.name === COOKIE)!;
    expect(cookie).toMatchObject({ httpOnly: true, sameSite: 'Lax', path: '/', maxAge: 600, secure: true });
    expect(cookie.value).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(cookie).not.toHaveProperty('domain');

    const location = new URL(res.headers.location as string);
    expect(location.origin + location.pathname).toBe('https://consent.example/identity');
    expect(location.searchParams.get('redirect_uri')).toBe(CALLBACK);
    const state = location.searchParams.get('state')!;
    const payload = built.app.jwt.verify<Record<string, unknown>>(state);
    expect(payload).not.toHaveProperty('sub');
    expect(payload.mt).toEqual({
      ph: 'authorize', cid: CIMD_URL, cn: 'Claude', ru: REDIRECT, cc: CHALLENGE, st: 'client-state', rs: RESOURCE, n: cookie.value,
    });
    expect((payload.exp as number) - (payload.iat as number)).toBe(600);
    expect(built.fetch).toHaveBeenCalledTimes(1);
    expect(String(built.fetch.mock.calls[0]![0])).toBe(CIMD_URL);

    // The tx is never a web session.
    const tasks = await built.app.inject({ method: 'GET', url: '/tasks', headers: { authorization: `Bearer ${state}` } });
    expect(tasks.statusCode).toBe(401);
  });

  it('an unlisted client host → 400 page, no fetch', async () => {
    const built = setup();
    for (const clientId of ['https://evil.example/oauth/mcp-oauth-client-metadata', 'http://claude.ai/oauth/mcp-oauth-client-metadata']) {
      expectErrorPage(await authorize(built, { client_id: clientId }));
    }
    expect(built.fetch).not.toHaveBeenCalled();
  });

  it('an empty or missing client_id → 400 page, even with an empty static client id configured', async () => {
    const built = setup({ mcp: { staticClientId: '' } });
    expectErrorPage(await authorize(built, { client_id: '' }));
    expectErrorPage(await authorize(built, { client_id: undefined }));
    expect(built.fetch).not.toHaveBeenCalled();
  });

  it('a redirect_uri outside the allowlist → 400 page with no Location header', async () => {
    const built = setup({ doc: { ...DOC, redirect_uris: [REDIRECT, 'https://evil.example/cb'] } });
    for (const ru of ['https://evil.example/cb', `${REDIRECT}/`, `${REDIRECT}?x=1`, undefined]) {
      const res = await authorize(built, { redirect_uri: ru });
      expectErrorPage(res);
      expect(res.cookies).toEqual([]);
    }
    expect(built.fetch).not.toHaveBeenCalled();
  });

  it('CIMD without the redirect_uri → 400 page', async () => {
    const built = setup({ doc: { ...DOC, redirect_uris: ['https://claude.ai/other'] } });
    expectErrorPage(await authorize(built));
    expect(built.fetch).toHaveBeenCalledTimes(1);
  });

  it('a CIMD fetch failure → 400 page', async () => {
    const built = setup({ doc: { ...DOC, client_id: 'https://claude.ai/other' } });
    expectErrorPage(await authorize(built));
  });

  it('plain or missing PKCE → 400 page', async () => {
    const built = setup();
    for (const overrides of [
      { code_challenge_method: 'plain' },
      { code_challenge_method: undefined },
      { code_challenge: undefined },
      { code_challenge: 'too-short' },
    ]) {
      expectErrorPage(await authorize(built, overrides));
    }
    expect(built.fetch).not.toHaveBeenCalled();
  });

  it('a wrong or missing response_type → 400 page', async () => {
    const built = setup();
    expectErrorPage(await authorize(built, { response_type: 'token' }));
    expectErrorPage(await authorize(built, { response_type: undefined }));
  });

  it('a repeated parameter → 400 page', async () => {
    const built = setup();
    const res = await built.app.inject({ method: 'GET', url: `${authorizeUrl()}&redirect_uri=${encodeURIComponent('https://evil.example/cb')}`, headers: PUBLIC });
    expectErrorPage(res);
    expect(built.fetch).not.toHaveBeenCalled();
  });

  it('resource mismatch → 400 page; absent → defaults to <url>/mcp', async () => {
    const built = setup();
    expectErrorPage(await authorize(built, { resource: 'https://other.example/mcp' }));
    expectErrorPage(await authorize(built, { resource: TEST_MCP_PUBLIC_URL }));
    expect(built.fetch).not.toHaveBeenCalled();

    const { state } = await startFlow(built, { resource: undefined });
    expect(built.app.jwt.verify<{ mt: { rs: string } }>(state).mt.rs).toBe(RESOURCE);
  });

  it('a client state up to 4096 characters is carried; longer → 400 page', async () => {
    const built = setup();
    const { state } = await startFlow(built, { state: 's'.repeat(4096) });
    expect(built.app.jwt.verify<{ mt: { st: string } }>(state).mt.st).toHaveLength(4096);
    expectErrorPage(await authorize(built, { state: 's'.repeat(4097) }));
  });

  it('MCP_STATIC_CLIENT_ID skips CIMD but still needs an allowlisted redirect', async () => {
    const built = setup({ mcp: { staticClientId: 'my-static-client' } });
    const { state } = await startFlow(built, { client_id: 'my-static-client' });
    expect(built.fetch).not.toHaveBeenCalled();
    expect(built.app.jwt.verify<{ mt: Record<string, unknown> }>(state).mt).toMatchObject({ cid: 'my-static-client', cn: 'Custom client' });

    expectErrorPage(await authorize(built, { client_id: 'my-static-client', redirect_uri: 'https://evil.example/cb' }));
    expect(built.fetch).not.toHaveBeenCalled();
  });

  it('logs client_id and its host on every authorize, never the state or challenge', async () => {
    const logs = captureLogs();
    const built = setup({ logStream: logs.stream });
    await authorize(built, { state: 'SECRETSTATE' });
    await authorize(built, { client_id: 'https://evil.example/doc', state: 'SECRETSTATE' });
    const entries = logs.text().split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);
    const authorizeLogs = entries.filter((e) => e.msg === 'oauth authorize');
    expect(authorizeLogs.map((e) => [e.clientId, e.clientHost])).toEqual([
      [CIMD_URL, 'claude.ai'],
      ['https://evil.example/doc', 'evil.example'],
    ]);
    expect(logs.text()).not.toContain('SECRETSTATE');
    expect(logs.text()).not.toContain(CHALLENGE);
  });
});

describe('GET /oauth/google/callback', () => {
  it('missing or mismatched cookie nonce → 400 page', async () => {
    const built = setup();
    const { nonce, state } = await startFlow(built);
    expectErrorPage(await callback(built, { code: 'c', state }));
    expectErrorPage(await callback(built, { code: 'c', state }, 'x'.repeat(43)));
    expectErrorPage(await callback(built, { code: 'c', state }, nonce.slice(1)));
    expect(built.identityCalls).toEqual([]);
  });

  it('a missing, forged, session or consent-phase state → 400 page, no exchange', async () => {
    const built = setup();
    const { nonce, tx } = await toConsent(built);
    const forged = built.app.jwt.sign({ sub: 'u1' });
    for (const state of [undefined, 'garbage', forged, tx]) {
      expectErrorPage(await callback(built, { code: 'c', state }, nonce));
    }
    expect(built.identityCalls).toHaveLength(1); // only toConsent's own exchange
  });

  it('a Google error param or a missing code → 400 page, no exchange (P19)', async () => {
    const built = setup();
    const { nonce, state } = await startFlow(built);
    expectErrorPage(await callback(built, { error: 'access_denied', state }, nonce));
    expectErrorPage(await callback(built, { state }, nonce));
    expect(built.identityCalls).toEqual([]);
  });

  it('any error from the Google exchange → 400 HTML page, not JSON (P19)', async () => {
    const built = setup();
    const { nonce, state } = await startFlow(built);
    for (const err of [new Error('invalid_grant'), Object.assign(new Error('x'), { name: 'GoogleAuthError' })]) {
      built.setIdentity(err);
      expectErrorPage(await callback(built, { code: 'c', state }, nonce));
    }
  });

  it('Google unusable during the exchange → its own error page (502); the log says why', async () => {
    const logs = captureLogs();
    const built = setup({ logStream: logs.stream });
    const { nonce, state } = await startFlow(built);
    for (const err of [new GoogleTimeoutError(15_000), new GoogleApiError(503, 'sign-in request failed')]) {
      built.setIdentity(err);
      const res = await callback(built, { code: 'c', state }, nonce);
      expectErrorPage(res, 502);
      expect(res.body).toContain('Google could not be reached.');
      expect(logs.text()).toContain(err.message);
    }
    built.setIdentity(new GoogleAuthError('Google refused the sign-in code (HTTP 400, invalid_grant)'));
    const refused = await callback(built, { code: 'c', state }, nonce);
    expectErrorPage(refused);
    expect(refused.body).toContain('Google sign-in was cancelled or failed.');
    expect(logs.text()).toContain('HTTP 400, invalid_grant');
  });

  it.each(['closed', 'invite', 'open'] as const)('unknown Google id → error page and no user created (%s)', async (registrationMode) => {
    const built = setup({ registrationMode, identity: { googleUserId: 'g-unknown', email: 'new@example.com', emailVerified: true } });
    const { nonce, state } = await startFlow(built);
    const res = await callback(built, { code: 'c', state }, nonce);
    expectErrorPage(res, 403);
    expect(res.body).toContain(NOT_LINKED);
    expect(await built.users.findByEmail('new@example.com')).toBeNull();
    expect(await built.users.findByGoogleId('g-unknown')).toBeNull();
  });

  it('an email match without a linked Google id → error page', async () => {
    const built = setup({ users: [unlinkedUser], identity: { googleUserId: 'g-1', email: 'a@example.com', emailVerified: true } });
    const { nonce, state } = await startFlow(built);
    const res = await callback(built, { code: 'c', state }, nonce);
    expectErrorPage(res, 403);
    expect(res.body).toContain(NOT_LINKED);
    expect((await built.users.findById('u1'))!.googleId).toBeNull();
  });

  it('the callback never calls users.update, users.create or exchangeCodeForLink', async () => {
    const built = setup();
    const spies = [
      vi.spyOn(built.users, 'update'),
      vi.spyOn(built.users, 'create'),
      vi.spyOn(built.users, 'findByEmail'),
      vi.spyOn(built.deps.google.tokens, 'exchangeCodeForLink'),
      vi.spyOn(built.deps.google.client, 'getConsentUrl'),
    ];
    await toConsent(built); // linked
    built.setIdentity({ googleUserId: 'g-unknown', email: 'a@example.com', emailVerified: true });
    const { nonce, state } = await startFlow(built);
    expectErrorPage(await callback(built, { code: 'c', state }, nonce), 403); // unknown, same email
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    expect(built.identityCalls).toEqual([
      { code: 'google-code', redirectUri: CALLBACK },
      { code: 'c', redirectUri: CALLBACK },
    ]);
  });

  it("a linked Google id → consent page naming client, host and email, with the spec's CSP, no-store and no-referrer", async () => {
    const built = setup({ identity: { googleUserId: 'g-1', email: 'other-google-address@example.com', emailVerified: true } });
    const { nonce, tx, csrf, page } = await toConsent(built);
    expect(page.headers['content-type']).toMatch(/^text\/html/);
    expectPageHeaders(page);
    expect(page.body).toContain('<strong>Claude</strong> (claude.ai)');
    // The NotReclaim account's email, not the Google identity's.
    expect(page.body).toContain('<strong>a@example.com</strong>');
    expect(page.body).not.toContain('other-google-address');
    expect(page.body).toContain('It will be able to read your tasks and calendar; create, edit, complete and delete tasks; pin, move and unpin task blocks; and reorder your Priorities board.');
    expect(page.body).toMatch(/<form method="post" action="\/oauth\/consent">/);
    expect(page.body).toContain('name="decision" value="approve"');
    expect(page.body).toContain('name="decision" value="deny"');

    expect(built.app.jwt.verify<{ mt: Record<string, unknown> }>(tx).mt).toMatchObject({ ph: 'consent', uid: 'u1', em: 'a@example.com', n: nonce });
    expect(csrf).toBe(createHmac('sha256', 'test-secret').update(`consent:${nonce}`).digest('base64url'));
  });

  it('consent page escapes HTML in client_name', async () => {
    const built = setup({ doc: { ...DOC, client_name: '<img src=x onerror=alert(1)>' } });
    const { page } = await toConsent(built);
    expect(page.body).toContain('&lt;img');
    expect(page.body).not.toContain('<img');
  });

  it('request logs never carry the Google code, also when the exchange throws an error that carries it', async () => {
    const logs = captureLogs();
    const built = setup({ logStream: logs.stream });
    const { nonce, state } = await startFlow(built);
    await callback(built, { code: 'SECRETCODE', state }, nonce);
    built.setIdentity(Object.assign(new Error('refused SECRETCODE'), { config: { data: 'code=SECRETCODE' } }));
    const failed = await callback(built, { code: 'SECRETCODE', state }, nonce);
    expectErrorPage(failed);
    expect(logs.text()).toContain('/oauth/google/callback');
    expect(logs.text()).not.toContain('SECRETCODE');
  });
});

describe('POST /oauth/consent', () => {
  it('deny → 302 redirect_uri?error=access_denied&state=…&iss=…', async () => {
    const built = setup();
    const { nonce, tx, csrf } = await toConsent(built);
    const res = await consent(built, { tx, csrf, decision: 'deny' }, nonce);
    expect(res.statusCode).toBe(302);
    const location = new URL(res.headers.location as string);
    expect(location.origin + location.pathname).toBe(REDIRECT);
    expect(location.searchParams.get('error')).toBe('access_denied');
    expect(location.searchParams.get('state')).toBe('client-state');
    expect(location.searchParams.get('code')).toBeNull();
    expect(location.searchParams.get('iss')).toBe(TEST_MCP_PUBLIC_URL);
    expect(built.oauth.authCodes).toEqual([]);
    expect(res.cookies.find((c) => c.name === COOKIE)).toMatchObject({ value: '', path: '/', secure: true });
  });

  it('approve → 302 with code, state and iss; the stored code is hashed and carries challenge, redirect, resource, client, user and an expiry of now + 60 s', async () => {
    const built = setup();
    const { nonce, tx, csrf } = await toConsent(built);
    const res = await consent(built, { tx, csrf, decision: 'approve' }, nonce);
    expect(res.statusCode).toBe(302);
    expect(res.headers['cache-control']).toBe('no-store');
    const location = new URL(res.headers.location as string);
    expect(location.origin + location.pathname).toBe(REDIRECT);
    const code = location.searchParams.get('code')!;
    expect(code).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(location.searchParams.get('state')).toBe('client-state');
    expect(location.searchParams.get('iss')).toBe(TEST_MCP_PUBLIC_URL);

    expect(built.oauth.authCodes).toHaveLength(1);
    expect(built.oauth.authCodes[0]).toMatchObject({
      codeHash: createHash('sha256').update(code).digest('hex'),
      userId: 'u1',
      clientId: CIMD_URL,
      clientName: 'Claude',
      codeChallenge: CHALLENGE,
      redirectUri: REDIRECT,
      resource: RESOURCE,
      expiresAt: new Date(built.FIXED_NOW + 60_000),
    });
    expect(JSON.stringify(built.oauth.authCodes)).not.toContain(code);
    const cleared = res.cookies.find((c) => c.name === COOKIE)!;
    expect(cleared).toMatchObject({ value: '', path: '/', secure: true });
  });

  it('a client without state gets no state param back', async () => {
    const built = setup();
    const { nonce, state } = await startFlow(built, { state: undefined });
    const page = await callback(built, { code: 'c', state }, nonce);
    const res = await consent(built, { tx: field(page.body, 'tx'), csrf: field(page.body, 'csrf'), decision: 'approve' }, nonce);
    expect(res.statusCode).toBe(302);
    expect(new URL(res.headers.location as string).searchParams.has('state')).toBe(false);
  });

  it('a missing or mismatched csrf or cookie → 400 page and no code', async () => {
    const built = setup();
    const { nonce, tx, csrf } = await toConsent(built);
    const other = await toConsent(built); // another flow in another browser
    for (const [form, cookie] of [
      [{ tx, decision: 'approve' }, nonce],
      [{ tx, csrf: 'x', decision: 'approve' }, nonce],
      [{ tx, csrf: other.csrf, decision: 'approve' }, nonce],
      [{ tx, csrf, decision: 'approve' }, undefined],
      [{ tx, csrf, decision: 'approve' }, other.nonce],
      [{ tx, csrf: other.csrf, decision: 'approve' }, other.nonce],
      [{ tx, csrf, decision: 'maybe' }, nonce],
      [{ tx, csrf }, nonce],
      [{ csrf, decision: 'approve' }, nonce],
    ] as const) {
      const res = await consent(built, form, cookie);
      expectErrorPage(res);
      expect(res.cookies.find((c) => c.name === COOKIE)).toBeUndefined();
    }
    expect(built.oauth.authCodes).toEqual([]);
  });

  it('an authorize-phase tx is refused at /oauth/consent', async () => {
    const built = setup();
    const { nonce, state } = await startFlow(built);
    const csrf = createHmac('sha256', 'test-secret').update(`consent:${nonce}`).digest('base64url');
    expectErrorPage(await consent(built, { tx: state, csrf, decision: 'approve' }, nonce));
    expect(built.oauth.authCodes).toEqual([]);
  });

  it('a signed consent tx whose redirect_uri left the allowlist is refused', async () => {
    const built = setup();
    const { nonce, tx, csrf } = await toConsent(built);
    const claims = built.app.jwt.verify<{ mt: Record<string, unknown> }>(tx).mt;
    const stale = built.app.jwt.sign({ mt: { ...claims, ru: 'https://evil.example/cb' } }, { expiresIn: '10m' });
    for (const decision of ['approve', 'deny']) {
      const res = await consent(built, { tx: stale, csrf, decision }, nonce);
      expectErrorPage(res);
    }
    expect(built.oauth.authCodes).toEqual([]);
  });
});

describe('OAuth helpers', () => {
  it('newSecret is the prefix plus 32 random bytes in base64url', () => {
    for (const prefix of ['', 'nra_', 'nrr_'] as const) {
      const secret = newSecret(prefix);
      expect(secret.startsWith(prefix)).toBe(true);
      expect(Buffer.from(secret.slice(prefix.length), 'base64url')).toHaveLength(32);
    }
    expect(newSecret('')).not.toBe(newSecret(''));
  });

  it('sha256Hex and safeEqual (unequal lengths do not throw)', () => {
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
    expect(safeEqual('abc', 'abc')).toBe(true);
    expect(safeEqual('abc', 'abd')).toBe(false);
    expect(safeEqual('abc', 'abcd')).toBe(false);
  });

  it('verifyPkce: S256 of a well-formed verifier only', () => {
    const verifier = 'v'.repeat(43);
    expect(verifyPkce(verifier, CHALLENGE)).toBe(true);
    expect(verifyPkce(verifier, verifier)).toBe(false); // plain
    expect(verifyPkce('w'.repeat(43), CHALLENGE)).toBe(false);
    const short = 'v'.repeat(42);
    expect(verifyPkce(short, createHash('sha256').update(short).digest('base64url'))).toBe(false);
    const bad = `${'v'.repeat(42)}+`;
    expect(verifyPkce(bad, createHash('sha256').update(bad).digest('base64url'))).toBe(false);
  });

  it('escapeHtml escapes the five significant characters', () => {
    expect(escapeHtml(`<a href="x" onclick='y'>&</a>`)).toBe('&lt;a href=&quot;x&quot; onclick=&#39;y&#39;&gt;&amp;&lt;/a&gt;');
  });

  it("pageHeaders: form-action lists 'self' and each distinct redirect origin (a scheme for non-http URIs)", () => {
    const headers = pageHeaders({
      allowedRedirectUris: ['https://claude.ai/api/mcp/auth_callback', 'https://claude.ai/other', 'http://localhost:6274/cb', 'myapp://cb'],
    });
    expect(headers['content-security-policy']).toBe(
      "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; form-action 'self' https://claude.ai http://localhost:6274 myapp:",
    );
    expect(headers['cache-control']).toBe('no-store');
    expect(headers['referrer-policy']).toBe('no-referrer');
  });
});
