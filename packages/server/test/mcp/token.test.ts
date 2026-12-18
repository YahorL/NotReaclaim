import { describe, it, expect } from 'vitest';
import { Writable } from 'node:stream';
import { TEST_MCP_PUBLIC_URL } from '../fakes.js';
import { sha256Hex } from '../../src/mcp/oauth/crypto.js';
import {
  authorizeCode, buildOAuthTestApp, CIMD_URL, exchangeCode, issueTokens, PUBLIC, REDIRECT, RESOURCE, tokenRequest,
} from './oauth-flow.js';

type Built = ReturnType<typeof buildOAuthTestApp>;
type Res = Awaited<ReturnType<Built['app']['inject']>>;

const T0 = Date.parse('2026-11-27T12:00:00Z');

function setup(opts: Parameters<typeof buildOAuthTestApp>[0] = {}) {
  let t = T0;
  const built = buildOAuthTestApp({ now: () => t, ...opts });
  return { ...built, advance: (ms: number) => { t += ms; } };
}

function expectError(res: Res, error: string): void {
  expect(res.statusCode).toBe(400);
  expect(res.headers['cache-control']).toBe('no-store');
  expect(res.json()).toEqual({ error });
}

function expectTokens(res: Res): { access_token: string; refresh_token: string } {
  expect(res.statusCode).toBe(200);
  expect(res.headers['cache-control']).toBe('no-store');
  const body = res.json<{ access_token: string; refresh_token: string }>();
  expect(body).toEqual({
    access_token: expect.stringMatching(/^nra_[A-Za-z0-9_-]{43}$/),
    token_type: 'Bearer',
    expires_in: 3600,
    refresh_token: expect.stringMatching(/^nrr_[A-Za-z0-9_-]{43}$/),
  });
  return body;
}

const resolves = async (built: Built, accessToken: string) =>
  built.oauth.findActiveAccessToken(sha256Hex(accessToken), new Date(built.deps.now()));

const refresh = (built: Built, refreshToken: string, overrides: Record<string, string | undefined> = {}) =>
  tokenRequest(built, { grant_type: 'refresh_token', refresh_token: refreshToken, client_id: CIMD_URL, ...overrides });

function captureLogs() {
  const lines: string[] = [];
  const stream = new Writable({ write(chunk, _e, done) { lines.push(String(chunk)); done(); } });
  return { stream, text: () => lines.join('') };
}

describe('POST /oauth/token — authorization_code', () => {
  it('a valid code → 200 with nra_/nrr_ tokens, expires_in 3600, no-store; the grant is created only now', async () => {
    const built = setup();
    const issued = await authorizeCode(built);
    expect(built.oauth.grants).toEqual([]);

    const body = expectTokens(await exchangeCode(built, issued));
    expect(built.oauth.grants).toHaveLength(1);
    expect(built.oauth.grants[0]).toMatchObject({ userId: 'u1', clientId: CIMD_URL, clientName: 'Claude', revokedAt: null });
    const grantId = built.oauth.grants[0]!.id;
    expect(built.oauth.authCodes[0]).toMatchObject({ usedAt: new Date(T0), grantId });

    // Stored only as hashes, with the spec lifetimes and the code's resource.
    expect(built.oauth.accessTokens).toEqual([expect.objectContaining({
      grantId, tokenHash: sha256Hex(body.access_token), resource: RESOURCE, expiresAt: new Date(T0 + 3_600_000),
    })]);
    expect(built.oauth.refreshTokens).toEqual([expect.objectContaining({
      grantId, tokenHash: sha256Hex(body.refresh_token), usedAt: null, expiresAt: new Date(T0 + 30 * 86_400_000),
    })]);
    expect(await resolves(built, body.access_token)).toMatchObject({ grantId, userId: 'u1', clientId: CIMD_URL, resource: RESOURCE });
  });

  it('consent without an exchange leaves no grant', async () => {
    const built = setup();
    await authorizeCode(built);
    expect(built.oauth.authCodes).toHaveLength(1);
    expect(built.oauth.grants).toEqual([]);
    expect(await built.oauth.listActiveGrants('u1', new Date(built.deps.now()))).toEqual([]);
  });

  it('accepts the form content type with a charset parameter, and an omitted resource', async () => {
    const built = setup();
    const issued = await authorizeCode(built);
    const body = new URLSearchParams({
      grant_type: 'authorization_code', code: issued.code, code_verifier: issued.verifier, redirect_uri: REDIRECT, client_id: CIMD_URL,
    });
    const res = await built.app.inject({
      method: 'POST', url: '/oauth/token', payload: body.toString(),
      headers: { ...PUBLIC, 'content-type': 'Application/X-WWW-Form-Urlencoded; charset=UTF-8' },
    });
    expectTokens(res);
  });

  it('wrong verifier → 400 invalid_grant', async () => {
    const built = setup();
    const issued = await authorizeCode(built);
    expectError(await exchangeCode(built, issued, { code_verifier: 'w'.repeat(43) }), 'invalid_grant');
    expect(built.oauth.grants).toEqual([]);
  });

  it('an unknown code → invalid_grant', async () => {
    const built = setup();
    const issued = await authorizeCode(built);
    expectError(await exchangeCode(built, issued, { code: 'not-a-code' }), 'invalid_grant');
  });

  it('an expired code → invalid_grant', async () => {
    const built = setup();
    const issued = await authorizeCode(built);
    built.advance(60_000);
    expectError(await exchangeCode(built, issued), 'invalid_grant');
    expect(built.oauth.grants).toEqual([]);
  });

  it("a reused code → invalid_grant and the first redemption's grant is revoked (its access token no longer resolves)", async () => {
    const built = setup();
    const issued = await authorizeCode(built);
    const first = expectTokens(await exchangeCode(built, issued));
    expect(await resolves(built, first.access_token)).not.toBeNull();

    built.advance(1_000);
    expectError(await exchangeCode(built, issued), 'invalid_grant');
    expect(built.oauth.grants).toHaveLength(1);
    expect(built.oauth.grants[0]!.revokedAt).toEqual(new Date(T0 + 1_000));
    expect(await resolves(built, first.access_token)).toBeNull();
    expectError(await refresh(built, first.refresh_token), 'invalid_grant');
  });

  it('a code reused after a failed first redemption → invalid_grant, and nothing to revoke', async () => {
    const built = setup();
    const issued = await authorizeCode(built);
    expectError(await exchangeCode(built, issued, { code_verifier: 'w'.repeat(43) }), 'invalid_grant');
    expectError(await exchangeCode(built, issued), 'invalid_grant');
    expect(built.oauth.grants).toEqual([]);
  });

  it.each([
    ['redirect_uri', 'https://claude.ai/api/mcp/other_callback'],
    ['client_id', 'https://claude.ai/oauth/other-client'],
    ['resource', `${TEST_MCP_PUBLIC_URL}/other`],
  ])('%s mismatch → invalid_grant', async (name, value) => {
    const built = setup();
    const issued = await authorizeCode(built);
    expectError(await exchangeCode(built, issued, { [name]: value }), 'invalid_grant');
    expect(built.oauth.grants).toEqual([]);
    // The code is spent: the redemption happens before the checks.
    expectError(await exchangeCode(built, issued), 'invalid_grant');
  });

  it.each(['code', 'code_verifier', 'redirect_uri', 'client_id'])('a missing %s → invalid_request, and the code is not spent', async (name) => {
    const built = setup();
    const issued = await authorizeCode(built);
    expectError(await exchangeCode(built, issued, { [name]: undefined }), 'invalid_request');
    expectTokens(await exchangeCode(built, issued));
  });

  it('a repeated parameter → invalid_request, and the code is not spent', async () => {
    const built = setup();
    const issued = await authorizeCode(built);
    const body = new URLSearchParams({
      grant_type: 'authorization_code', code: issued.code, code_verifier: issued.verifier, redirect_uri: REDIRECT, client_id: CIMD_URL,
    });
    body.append('redirect_uri', 'https://evil.example/cb');
    const res = await built.app.inject({
      method: 'POST', url: '/oauth/token', payload: body.toString(),
      headers: { ...PUBLIC, 'content-type': 'application/x-www-form-urlencoded' },
    });
    expectError(res, 'invalid_request');
    expectTokens(await exchangeCode(built, issued));
  });

  it('issueTokens signs in as the given user and client', async () => {
    const built = setup({
      users: [
        { id: 'u1', email: 'a@example.com', googleId: 'g-1' },
        { id: 'u2', email: 'b@example.com', googleId: 'g-2' },
      ].map((u) => ({
        ...u, passwordHash: null, isAdmin: false, googleRefreshToken: null, googleAuthBrokenAt: null,
        autoScheduledCalendarId: null, createdAt: new Date(0), updatedAt: new Date(0),
      })),
    });
    const other = 'https://claude.ai/oauth/other-client';
    const a = await issueTokens(built, { userId: 'u2', clientId: other });
    const b = await issueTokens(built);
    expect(await resolves(built, a.accessToken)).toMatchObject({ grantId: a.grantId, userId: 'u2', clientId: other });
    expect(await resolves(built, b.accessToken)).toMatchObject({ grantId: b.grantId, userId: 'u1', clientId: CIMD_URL });
    expect(a.refreshToken).toMatch(/^nrr_/);
  });
});

describe('POST /oauth/token — refresh_token', () => {
  it('refresh rotates: a new pair, and the old refresh token is dead', async () => {
    const built = setup();
    const first = await issueTokens(built);
    built.advance(5_000);

    const next = expectTokens(await refresh(built, first.refreshToken));
    expect(next.access_token).not.toBe(first.accessToken);
    expect(next.refresh_token).not.toBe(first.refreshToken);
    expect(await resolves(built, next.access_token)).toMatchObject({ grantId: first.grantId, resource: RESOURCE });
    expect(built.oauth.accessTokens.find((t) => t.tokenHash === sha256Hex(next.access_token))!.expiresAt)
      .toEqual(new Date(T0 + 5_000 + 3_600_000));
    expect(built.oauth.refreshTokens.find((t) => t.tokenHash === sha256Hex(next.refresh_token))!.expiresAt)
      .toEqual(new Date(T0 + 5_000 + 30 * 86_400_000));
    expect(built.oauth.refreshTokens.find((t) => t.tokenHash === sha256Hex(first.refreshToken))!.usedAt).toEqual(new Date(T0 + 5_000));

    // The rotated token keeps rotating.
    expectTokens(await refresh(built, next.refresh_token));
    expect(built.oauth.grants).toHaveLength(1);
  });

  it('replaying an old refresh token → invalid_grant and the whole grant revoked', async () => {
    const built = setup();
    const first = await issueTokens(built);
    const next = expectTokens(await refresh(built, first.refreshToken));

    expectError(await refresh(built, first.refreshToken), 'invalid_grant');
    expect(built.oauth.grants[0]!.revokedAt).not.toBeNull();
    expect(await resolves(built, next.access_token)).toBeNull();
    expect(await resolves(built, first.accessToken)).toBeNull();
    expectError(await refresh(built, next.refresh_token), 'invalid_grant');
  });

  it('a refresh for another client_id → invalid_grant', async () => {
    const built = setup();
    const first = await issueTokens(built);
    expectError(await refresh(built, first.refreshToken, { client_id: 'https://claude.ai/oauth/other-client' }), 'invalid_grant');
    // Not consumed, and the grant stands.
    expect(built.oauth.grants[0]!.revokedAt).toBeNull();
    expectTokens(await refresh(built, first.refreshToken));
  });

  it('a resource other than the MCP URL → invalid_grant without consuming the token; the MCP URL itself is fine', async () => {
    const built = setup();
    const first = await issueTokens(built);
    expectError(await refresh(built, first.refreshToken, { resource: `${TEST_MCP_PUBLIC_URL}/other` }), 'invalid_grant');
    expect(built.oauth.grants[0]!.revokedAt).toBeNull();
    expectTokens(await refresh(built, first.refreshToken, { resource: RESOURCE }));
  });

  it('an expired refresh token → invalid_grant', async () => {
    const built = setup();
    const first = await issueTokens(built);
    built.advance(30 * 86_400_000);
    expectError(await refresh(built, first.refreshToken), 'invalid_grant');
  });

  it('every malformed refresh request → invalid_grant', async () => {
    const built = setup();
    const first = await issueTokens(built);
    expectError(await refresh(built, 'nrr_unknown'), 'invalid_grant');
    expectError(await refresh(built, first.refreshToken, { refresh_token: undefined }), 'invalid_grant');
    expectError(await refresh(built, first.refreshToken, { client_id: undefined }), 'invalid_grant');
    const repeated = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: first.refreshToken, client_id: CIMD_URL });
    repeated.append('refresh_token', first.refreshToken);
    expectError(await built.app.inject({
      method: 'POST', url: '/oauth/token', payload: repeated.toString(),
      headers: { ...PUBLIC, 'content-type': 'application/x-www-form-urlencoded' },
    }), 'invalid_grant');
    // None of them spent the token.
    expectTokens(await refresh(built, first.refreshToken));
  });
});

describe('POST /oauth/token — request shape', () => {
  it('unsupported grant_type → unsupported_grant_type', async () => {
    const built = setup();
    expectError(await tokenRequest(built, { grant_type: 'client_credentials', client_id: CIMD_URL }), 'unsupported_grant_type');
    expectError(await tokenRequest(built, { grant_type: 'password' }), 'unsupported_grant_type');
  });

  it('a missing grant_type → invalid_request', async () => {
    const built = setup();
    expectError(await tokenRequest(built, { client_id: CIMD_URL }), 'invalid_request');
  });

  it('a JSON body → invalid_request', async () => {
    const built = setup();
    const issued = await authorizeCode(built);
    const json = {
      grant_type: 'authorization_code', code: issued.code, code_verifier: issued.verifier, redirect_uri: REDIRECT, client_id: CIMD_URL,
    };
    expectError(await built.app.inject({ method: 'POST', url: '/oauth/token', payload: json, headers: PUBLIC }), 'invalid_request');
    // Malformed JSON never reaches the handler; it is still the OAuth error shape.
    expectError(await built.app.inject({
      method: 'POST', url: '/oauth/token', payload: '{"grant_type":', headers: { ...PUBLIC, 'content-type': 'application/json' },
    }), 'invalid_request');
    // The code was never touched.
    expectTokens(await exchangeCode(built, issued));
  });

  it('any other content type, or none → invalid_request', async () => {
    const built = setup();
    const form = 'grant_type=refresh_token&refresh_token=x&client_id=y';
    for (const type of ['text/plain', 'application/xml', 'multipart/form-data; boundary=x']) {
      expectError(await built.app.inject({ method: 'POST', url: '/oauth/token', payload: form, headers: { ...PUBLIC, 'content-type': type } }), 'invalid_request');
    }
    expectError(await built.app.inject({ method: 'POST', url: '/oauth/token', headers: PUBLIC }), 'invalid_request');
  });

  it('a repository failure → 500 server_error with no-store', async () => {
    const built = setup();
    const first = await issueTokens(built);
    built.oauth.rotateRefreshToken = async () => { throw new Error('db down'); };
    const res = await refresh(built, first.refreshToken);
    expect(res.statusCode).toBe(500);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.json()).toEqual({ error: 'server_error' });
  });

  it('logs never carry the code, the verifier, either token or the request body', async () => {
    const logs = captureLogs();
    const built = setup({ logStream: logs.stream });
    const issued = await authorizeCode(built);
    const pair = expectTokens(await exchangeCode(built, issued));
    const next = expectTokens(await refresh(built, pair.refresh_token));
    expectError(await refresh(built, pair.refresh_token), 'invalid_grant');
    expectError(await exchangeCode(built, issued), 'invalid_grant');
    // Not JSON: the parse error's message quotes the body ("nrr_…" is not valid JSON).
    expectError(await built.app.inject({
      method: 'POST', url: '/oauth/token', payload: next.refresh_token,
      headers: { ...PUBLIC, 'content-type': 'application/json' },
    }), 'invalid_request');

    const text = logs.text();
    expect(text).toContain('/oauth/token');
    // A prefix, not the whole secret: Node's JSON parse error quotes only the body's first ~10 characters.
    for (const secret of [issued.code, issued.verifier, pair.access_token, pair.refresh_token, next.access_token, next.refresh_token]) {
      expect(text).not.toContain(secret.slice(0, 11));
    }
  });
});
