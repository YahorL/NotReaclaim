import { describe, it, expect } from 'vitest';
import type { User } from '@notreclaim/db';
import { buildTestApp, tokenFor } from './fakes.js';
import { buildOAuthTestApp, issueTokens } from './mcp/oauth-flow.js';
import { initialize } from './mcp/mcp-client.js';

const user = (id: string, googleId: string, email: string): User => ({
  id, email, passwordHash: null, isAdmin: false, googleId,
  googleRefreshToken: 'enc', googleAuthBrokenAt: null, autoScheduledCalendarId: null,
  createdAt: new Date(0), updatedAt: new Date(0),
} as User);

const USERS = [user('u1', 'g-1', 'a@example.com'), user('u2', 'g-2', 'b@example.com')];
const OTHER_CLIENT = 'https://claude.ai/oauth/other-client';

type Built = ReturnType<typeof buildTestApp>;

async function session(built: Built, userId = 'u1') {
  return { authorization: `Bearer ${await tokenFor(built.app, userId)}` };
}

describe('Settings → Connected apps', () => {
  it("lists only the caller's non-revoked grants", async () => {
    const built = buildOAuthTestApp({ users: USERS, mcp: { staticClientId: 'local-inspector' } });
    const kept = await issueTokens(built);
    const revoked = await issueTokens(built, { clientId: OTHER_CLIENT });
    const staticGrant = await issueTokens(built, { clientId: 'local-inspector' });
    await issueTokens(built, { userId: 'u2' });
    await built.oauth.revokeGrant(revoked.grantId, new Date(built.deps.now()));
    await built.oauth.touchGrant(kept.grantId, new Date('2026-01-06T09:30:00.000Z'));

    const res = await built.app.inject({ method: 'GET', url: '/auth/connected-apps', headers: await session(built) });

    expect(res.statusCode).toBe(200);
    // Newest first; exactly these fields (no userId / clientId / revokedAt).
    expect(res.json()).toEqual([
      {
        id: staticGrant.grantId, clientName: 'Custom client', clientHost: 'local-inspector',
        createdAt: '2026-01-05T00:00:00.000Z', lastUsedAt: null, expired: false,
      },
      {
        id: kept.grantId, clientName: 'Claude', clientHost: 'claude.ai',
        createdAt: '2026-01-05T00:00:00.000Z', lastUsedAt: '2026-01-06T09:30:00.000Z', expired: false,
      },
    ]);
  });

  it('a grant whose refresh token has expired is still listed, flagged expired, and DELETE removes it', async () => {
    const built = buildOAuthTestApp();
    const live = await issueTokens(built);
    const lapsed = await issueTokens(built, { clientId: OTHER_CLIENT });
    // Idle past its refresh token's 30 days (not purged yet): no valid refresh token left.
    for (const t of built.oauth.refreshTokens) if (t.grantId === lapsed.grantId) t.expiresAt = new Date(built.deps.now());

    const res = await built.app.inject({ method: 'GET', url: '/auth/connected-apps', headers: await session(built) });

    expect(res.statusCode).toBe(200);
    expect(res.json().map((a: { id: string; expired: boolean }) => [a.id, a.expired])).toEqual([
      [lapsed.grantId, true], [live.grantId, false],
    ]);

    const del = await built.app.inject({ method: 'DELETE', url: `/auth/connected-apps/${lapsed.grantId}`, headers: await session(built) });
    expect(del.statusCode).toBe(204);
    const after = await built.app.inject({ method: 'GET', url: '/auth/connected-apps', headers: await session(built) });
    expect(after.json().map((a: { id: string }) => a.id)).toEqual([live.grantId]);
  });

  it('with the MCP flag off the API is still on, and the list is empty', async () => {
    const built = buildTestApp();
    const res = await built.app.inject({ method: 'GET', url: '/auth/connected-apps', headers: await session(built) });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual([]);
  });

  it("DELETE revokes, and that grant's access token is rejected on /mcp at once", async () => {
    const built = buildOAuthTestApp();
    const { accessToken, grantId } = await issueTokens(built);
    expect((await initialize(built, accessToken)).status).toBe(200);

    const del = await built.app.inject({ method: 'DELETE', url: `/auth/connected-apps/${grantId}`, headers: await session(built) });

    expect(del.statusCode).toBe(204);
    expect((await initialize(built, accessToken)).status).toBe(401);
    // The grant's tokens are deleted, not just orphaned behind revokedAt (pre-flight P17).
    expect(built.oauth.accessTokens.filter((t) => t.grantId === grantId)).toEqual([]);
    expect(built.oauth.refreshTokens.filter((t) => t.grantId === grantId)).toEqual([]);
    const list = await built.app.inject({ method: 'GET', url: '/auth/connected-apps', headers: await session(built) });
    expect(list.json()).toEqual([]);
  });

  it("another user's grant → 404", async () => {
    const built = buildOAuthTestApp({ users: USERS });
    const theirs = await issueTokens(built, { userId: 'u2' });
    const headers = await session(built, 'u1');

    const foreign = await built.app.inject({ method: 'DELETE', url: `/auth/connected-apps/${theirs.grantId}`, headers });
    const unknown = await built.app.inject({ method: 'DELETE', url: '/auth/connected-apps/no-such-grant', headers });

    expect(foreign.statusCode).toBe(404);
    expect(unknown.statusCode).toBe(404);
    // Indistinguishable from an unknown id: the grant's existence is not revealed.
    expect(foreign.json()).toEqual(unknown.json());
    expect(built.oauth.grants.find((g) => g.id === theirs.grantId)?.revokedAt).toBeNull();
    expect((await initialize(built, theirs.accessToken)).status).toBe(200);
  });

  it('an MCP access token cannot call these routes (401)', async () => {
    const built = buildOAuthTestApp();
    const { accessToken, grantId } = await issueTokens(built);
    const headers = { authorization: `Bearer ${accessToken}` };

    const list = await built.app.inject({ method: 'GET', url: '/auth/connected-apps', headers });
    const del = await built.app.inject({ method: 'DELETE', url: `/auth/connected-apps/${grantId}`, headers });

    expect(list.statusCode).toBe(401);
    expect(del.statusCode).toBe(401);
    expect(built.oauth.grants.find((g) => g.id === grantId)?.revokedAt).toBeNull();
  });

  it.each([
    ['the surface header', { 'x-notreclaim-surface': 'public' }],
    ['the public Host', { host: 'nr-mcp.t.ts.net' }],
  ])('is not reachable on the public MCP host (flagged by %s) → 404, even with a session', async (_label, surface) => {
    const built = buildOAuthTestApp();
    const { grantId } = await issueTokens(built);
    const headers = { ...(await session(built)), ...surface };

    const list = await built.app.inject({ method: 'GET', url: '/auth/connected-apps', headers });
    const del = await built.app.inject({ method: 'DELETE', url: `/auth/connected-apps/${grantId}`, headers });

    expect(list.statusCode).toBe(404);
    expect(del.statusCode).toBe(404);
    expect(built.oauth.grants.find((g) => g.id === grantId)?.revokedAt).toBeNull();
  });
});
