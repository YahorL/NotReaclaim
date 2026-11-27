/**
 * Drives the OAuth flow (authorize → Google callback → consent → token) through `app.inject`,
 * the way Claude and the owner's browser do. Build the app with `buildOAuthTestApp`: its CIMD
 * fetch serves a document for any client id, so `issueTokens(built, { clientId })` works for any
 * `https://claude.ai/...` id (the default client-host allowlist).
 */
import { createHash } from 'node:crypto';
import { expect } from 'vitest';
import { buildTestApp, TEST_MCP_PUBLIC_URL, type TestAppOptions } from '../fakes.js';
import { newSecret, sha256Hex } from '../../src/mcp/oauth/crypto.js';

export const CIMD_URL = 'https://claude.ai/oauth/mcp-oauth-client-metadata';
export const REDIRECT = 'https://claude.ai/api/mcp/auth_callback';
export const RESOURCE = `${TEST_MCP_PUBLIC_URL}/mcp`;
export const PUBLIC = { 'x-notreclaim-surface': 'public' };
const COOKIE = '__Host-nr_mcp_tx';

type Built = ReturnType<typeof buildTestApp>;

/** A CIMD fetch that answers every URL with a document for that client id. */
export const cimdFetch: typeof fetch = async (input) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  const doc = { client_id: url, client_name: 'Claude', redirect_uris: [REDIRECT] };
  return new Response(JSON.stringify(doc), { status: 200, headers: { 'content-type': 'application/json' } });
};

/** `buildTestApp` with the MCP surface on and a CIMD fetch that serves any client id. */
export function buildOAuthTestApp(opts: TestAppOptions = {}): Built {
  return buildTestApp({ mcp: true, mcpFetch: cimdFetch, ...opts });
}

/** POST /oauth/token with a form body (plus `headers`, e.g. a client-IP header). */
export function tokenRequest(built: Built, form: Record<string, string | undefined>, headers: Record<string, string> = {}) {
  const body = new URLSearchParams();
  for (const [k, v] of Object.entries(form)) if (v !== undefined) body.set(k, v);
  return built.app.inject({
    method: 'POST',
    url: '/oauth/token',
    payload: body.toString(),
    headers: { ...PUBLIC, 'content-type': 'application/x-www-form-urlencoded', ...headers },
  });
}

const field = (html: string, name: string) => new RegExp(`name="${name}" value="([^"]*)"`).exec(html)?.[1];

/**
 * Authorize → callback → Approve, signed in as `userId` (default `u1`, the test app's linked
 * user; the fake Google identity is set to that user's `googleId`). Returns the issued code and
 * the PKCE verifier that matches it.
 */
export async function authorizeCode(
  built: Built,
  opts: { userId?: string; clientId?: string } = {},
): Promise<{ code: string; verifier: string; clientId: string }> {
  const userId = opts.userId ?? 'u1';
  const clientId = opts.clientId ?? CIMD_URL;
  const user = await built.users.findById(userId);
  if (!user?.googleId) throw new Error(`authorizeCode: user ${userId} does not exist or has no linked Google id`);
  built.setIdentity({ googleUserId: user.googleId, email: user.email, emailVerified: true });

  const verifier = newSecret('');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const q = new URLSearchParams({
    response_type: 'code', client_id: clientId, redirect_uri: REDIRECT, code_challenge: challenge,
    code_challenge_method: 'S256', state: 'client-state', resource: RESOURCE,
  });
  const authorize = await built.app.inject({ method: 'GET', url: `/oauth/authorize?${q.toString()}`, headers: PUBLIC });
  expect(authorize.statusCode, 'authorize').toBe(302);
  const nonce = authorize.cookies.find((c) => c.name === COOKIE)!.value;
  const state = new URL(authorize.headers.location as string).searchParams.get('state')!;
  const cookie = { cookie: `${COOKIE}=${nonce}` };

  const page = await built.app.inject({
    method: 'GET',
    url: `/oauth/google/callback?${new URLSearchParams({ code: 'google-code', state }).toString()}`,
    headers: { ...PUBLIC, ...cookie },
  });
  expect(page.statusCode, 'google callback').toBe(200);

  const consent = await built.app.inject({
    method: 'POST',
    url: '/oauth/consent',
    payload: new URLSearchParams({ tx: field(page.body, 'tx')!, csrf: field(page.body, 'csrf')!, decision: 'approve' }).toString(),
    headers: { ...PUBLIC, ...cookie, 'content-type': 'application/x-www-form-urlencoded' },
  });
  expect(consent.statusCode, 'consent').toBe(302);
  const code = new URL(consent.headers.location as string).searchParams.get('code')!;
  return { code, verifier, clientId };
}

/** The `authorization_code` token request for a code from `authorizeCode`. */
export function exchangeCode(
  built: Built,
  issued: { code: string; verifier: string; clientId: string },
  overrides: Record<string, string | undefined> = {},
  headers: Record<string, string> = {},
) {
  return tokenRequest(built, {
    grant_type: 'authorization_code', code: issued.code, code_verifier: issued.verifier,
    redirect_uri: REDIRECT, client_id: issued.clientId, resource: RESOURCE, ...overrides,
  }, headers);
}

/**
 * The full flow, ending in a token pair for `userId` (default `u1`) and `clientId` (default the
 * Claude CIMD URL). `built` must come from `buildOAuthTestApp` (or carry an equivalent CIMD fetch).
 * `tokenHeaders` go on the token request only (e.g. an allowlisted client IP).
 */
export async function issueTokens(
  built: Built,
  opts: { userId?: string; clientId?: string; tokenHeaders?: Record<string, string> } = {},
): Promise<{ accessToken: string; refreshToken: string; grantId: string }> {
  const issued = await authorizeCode(built, opts);
  const res = await exchangeCode(built, issued, {}, opts.tokenHeaders);
  expect(res.statusCode, 'token').toBe(200);
  const { access_token: accessToken, refresh_token: refreshToken } = res.json<{ access_token: string; refresh_token: string }>();
  const active = await built.oauth.findActiveAccessToken(sha256Hex(accessToken), new Date(built.deps.now()));
  if (!active) throw new Error('issueTokens: the issued access token does not resolve');
  return { accessToken, refreshToken, grantId: active.grantId };
}
