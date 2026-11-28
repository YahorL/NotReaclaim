import { describe, it, expect } from 'vitest';
import { prisma } from '../../src/client.js';
import { createUserRepository } from '../../src/repositories/user-repository.js';
import { createOAuthRepository } from '../../src/repositories/oauth-repository.js';

const users = createUserRepository(prisma);
const repo = createOAuthRepository(prisma);

const NOW = new Date('2026-11-27T12:00:00Z');
const at = (offsetMs: number) => new Date(NOW.getTime() + offsetMs);
const CLIENT = 'https://claude.ai/oauth/mcp-oauth-client-metadata';
const RESOURCE = 'https://mcp.example.test/mcp';

async function user() {
  return users.create({ email: `u-${Math.random()}@x.com` });
}

async function code(userId: string, codeHash: string, expiresAt = at(60_000)) {
  await repo.createAuthCode({
    codeHash,
    userId,
    clientId: CLIENT,
    clientName: 'Claude',
    codeChallenge: 'challenge',
    redirectUri: 'https://claude.ai/api/mcp/auth_callback',
    resource: RESOURCE,
    expiresAt,
  });
}

/** Create a code, redeem it and turn it into a grant with the given token hashes. */
async function grant(userId: string, tag: string, opts: { accessExpiresAt?: Date; refreshExpiresAt?: Date } = {}) {
  await code(userId, `code-${tag}`);
  const redeemed = await repo.redeemAuthCode(`code-${tag}`, NOW);
  if (redeemed.kind !== 'ok') throw new Error('setup: redeem failed');
  return repo.createGrant({
    userId,
    clientId: CLIENT,
    clientName: 'Claude',
    authCodeId: redeemed.code.id,
    access: { tokenHash: `at-${tag}`, expiresAt: opts.accessExpiresAt ?? at(3_600_000), resource: RESOURCE },
    refresh: { tokenHash: `rt-${tag}`, expiresAt: opts.refreshExpiresAt ?? at(30 * 86_400_000) },
  });
}

const nextPair = (tag: string) => ({
  access: { tokenHash: `at-${tag}`, expiresAt: at(3_600_000), resource: RESOURCE },
  refresh: { tokenHash: `rt-${tag}`, expiresAt: at(30 * 86_400_000) },
});

async function tokenCounts(grantId: string) {
  return {
    access: await prisma.oAuthAccessToken.count({ where: { grantId } }),
    refresh: await prisma.oAuthRefreshToken.count({ where: { grantId } }),
  };
}

describe('OAuthRepository', () => {
  it('redeemAuthCode consumes once; the second redeem is reused with its grantId', async () => {
    const u = await user();
    await code(u.id, 'c1');
    const first = await repo.redeemAuthCode('c1', NOW);
    expect(first).toMatchObject({ kind: 'ok', code: { codeHash: 'c1', userId: u.id, resource: RESOURCE, usedAt: NOW } });
    // Before a grant exists the reuse reports a null grantId.
    expect(await repo.redeemAuthCode('c1', NOW)).toEqual({ kind: 'reused', grantId: null });

    if (first.kind !== 'ok') throw new Error('unreachable');
    const g = await repo.createGrant({
      userId: u.id,
      clientId: CLIENT,
      clientName: 'Claude',
      authCodeId: first.code.id,
      ...nextPair('c1'),
    });
    expect(await repo.redeemAuthCode('c1', NOW)).toEqual({ kind: 'reused', grantId: g.id });
    expect(await repo.redeemAuthCode('unknown', NOW)).toEqual({ kind: 'invalid' });
  });

  it('two concurrent redeems: exactly one ok', async () => {
    const u = await user();
    await code(u.id, 'race');
    const results = await Promise.all([repo.redeemAuthCode('race', NOW), repo.redeemAuthCode('race', NOW)]);
    expect(results.filter((r) => r.kind === 'ok')).toHaveLength(1);
    expect(results.filter((r) => r.kind === 'reused')).toHaveLength(1);
  });

  it('an expired code is invalid and is not consumed', async () => {
    const u = await user();
    await code(u.id, 'old', at(-1));
    expect(await repo.redeemAuthCode('old', NOW)).toEqual({ kind: 'invalid' });
    // expiresAt == now is expired too (the condition is strictly expiresAt > now).
    await code(u.id, 'edge', NOW);
    expect(await repo.redeemAuthCode('edge', NOW)).toEqual({ kind: 'invalid' });
    const row = await prisma.oAuthAuthCode.findUnique({ where: { codeHash: 'old' } });
    expect(row?.usedAt).toBeNull();
  });

  it('createGrant creates the grant and both tokens and links the code', async () => {
    const u = await user();
    const g = await grant(u.id, 'g1');
    expect(g).toMatchObject({ userId: u.id, clientId: CLIENT, clientName: 'Claude', lastUsedAt: null, revokedAt: null });
    const codeRow = await prisma.oAuthAuthCode.findUnique({ where: { codeHash: 'code-g1' } });
    expect(codeRow?.grantId).toBe(g.id);
    const access = await prisma.oAuthAccessToken.findUnique({ where: { tokenHash: 'at-g1' } });
    expect(access).toMatchObject({ grantId: g.id, resource: RESOURCE, expiresAt: at(3_600_000) });
    const refresh = await prisma.oAuthRefreshToken.findUnique({ where: { tokenHash: 'rt-g1' } });
    expect(refresh).toMatchObject({ grantId: g.id, usedAt: null, expiresAt: at(30 * 86_400_000) });
  });

  it('createGrant is all-or-nothing: a duplicate token hash leaves no grant behind', async () => {
    const u = await user();
    await grant(u.id, 'dup');
    await code(u.id, 'code-dup2');
    const redeemed = await repo.redeemAuthCode('code-dup2', NOW);
    if (redeemed.kind !== 'ok') throw new Error('setup: redeem failed');
    await expect(
      repo.createGrant({
        userId: u.id,
        clientId: CLIENT,
        clientName: 'Claude',
        authCodeId: redeemed.code.id,
        access: { tokenHash: 'at-fresh', expiresAt: at(3_600_000), resource: RESOURCE },
        refresh: { tokenHash: 'rt-dup', expiresAt: at(30 * 86_400_000) }, // collides
      }),
    ).rejects.toThrow();
    expect(await prisma.oAuthGrant.count({ where: { userId: u.id } })).toBe(1);
    expect(await prisma.oAuthAccessToken.count({ where: { tokenHash: 'at-fresh' } })).toBe(0);
    expect((await prisma.oAuthAuthCode.findUnique({ where: { codeHash: 'code-dup2' } }))?.grantId).toBeNull();
  });

  it('findActiveAccessToken is null for unknown, expired and revoked', async () => {
    const u = await user();
    const g = await grant(u.id, 'live');
    expect(await repo.findActiveAccessToken('at-live', NOW)).toEqual({
      grantId: g.id,
      userId: u.id,
      clientId: CLIENT,
      resource: RESOURCE,
      lastUsedAt: null,
    });
    expect(await repo.findActiveAccessToken('nope', NOW)).toBeNull();

    await grant(u.id, 'exp', { accessExpiresAt: at(-1) });
    expect(await repo.findActiveAccessToken('at-exp', NOW)).toBeNull();

    // Revoked grant with its access token still present (stamp only): must still be refused.
    const r = await grant(u.id, 'rev');
    await prisma.oAuthGrant.update({ where: { id: r.id }, data: { revokedAt: NOW } });
    expect(await prisma.oAuthAccessToken.count({ where: { tokenHash: 'at-rev' } })).toBe(1);
    expect(await repo.findActiveAccessToken('at-rev', NOW)).toBeNull();
  });

  it('rotateRefreshToken issues a new pair and marks the old used; a replay is reused; expired or wrong client is invalid', async () => {
    const u = await user();
    const g = await grant(u.id, 'r1');

    const rotated = await repo.rotateRefreshToken('rt-r1', CLIENT, NOW, nextPair('r2'));
    expect(rotated).toEqual({ kind: 'ok', grant: expect.objectContaining({ id: g.id }) });
    expect((await prisma.oAuthRefreshToken.findUnique({ where: { tokenHash: 'rt-r1' } }))?.usedAt).toEqual(NOW);
    expect(await prisma.oAuthRefreshToken.findUnique({ where: { tokenHash: 'rt-r2' } })).toMatchObject({ grantId: g.id, usedAt: null });
    expect(await repo.findActiveAccessToken('at-r2', NOW)).toMatchObject({ grantId: g.id, resource: RESOURCE });

    // Replay of the used token.
    expect(await repo.rotateRefreshToken('rt-r1', CLIENT, NOW, nextPair('r3'))).toEqual({ kind: 'reused', grantId: g.id });
    expect(await prisma.oAuthRefreshToken.count({ where: { tokenHash: 'rt-r3' } })).toBe(0);

    // Wrong client: invalid, and the token is not consumed.
    expect(await repo.rotateRefreshToken('rt-r2', 'https://evil.example/client', NOW, nextPair('r4'))).toEqual({ kind: 'invalid' });
    expect((await prisma.oAuthRefreshToken.findUnique({ where: { tokenHash: 'rt-r2' } }))?.usedAt).toBeNull();

    // Expired: invalid, not consumed.
    await grant(u.id, 'old', { refreshExpiresAt: at(-1) });
    expect(await repo.rotateRefreshToken('rt-old', CLIENT, NOW, nextPair('r5'))).toEqual({ kind: 'invalid' });
    expect((await prisma.oAuthRefreshToken.findUnique({ where: { tokenHash: 'rt-old' } }))?.usedAt).toBeNull();

    // Unknown: invalid.
    expect(await repo.rotateRefreshToken('nope', CLIENT, NOW, nextPair('r6'))).toEqual({ kind: 'invalid' });

    // Revoked grant (stamp only, token row still present): invalid.
    const rv = await grant(u.id, 'rv');
    await prisma.oAuthGrant.update({ where: { id: rv.id }, data: { revokedAt: NOW } });
    expect(await repo.rotateRefreshToken('rt-rv', CLIENT, NOW, nextPair('r7'))).toEqual({ kind: 'invalid' });
    expect(await prisma.oAuthRefreshToken.count({ where: { tokenHash: 'rt-r7' } })).toBe(0);
  });

  it('two concurrent rotations of one refresh token: exactly one ok', async () => {
    const u = await user();
    await grant(u.id, 'cr');
    const results = await Promise.all([
      repo.rotateRefreshToken('rt-cr', CLIENT, NOW, nextPair('cr-a')),
      repo.rotateRefreshToken('rt-cr', CLIENT, NOW, nextPair('cr-b')),
    ]);
    expect(results.filter((r) => r.kind === 'ok')).toHaveLength(1);
    expect(results.filter((r) => r.kind === 'reused')).toHaveLength(1);
  });

  it('revokeGrant deletes tokens and hides the grant from listActiveGrants', async () => {
    const u = await user();
    const keep = await grant(u.id, 'keep');
    const gone = await grant(u.id, 'gone');
    // Pin createdAt so "newest first" does not depend on two inserts landing in different milliseconds.
    await prisma.oAuthGrant.update({ where: { id: keep.id }, data: { createdAt: at(-2_000) } });
    await prisma.oAuthGrant.update({ where: { id: gone.id }, data: { createdAt: at(-1_000) } });
    expect((await repo.listActiveGrants(u.id)).map((g) => g.id)).toEqual([gone.id, keep.id]); // newest first

    await repo.revokeGrant(gone.id, NOW);
    expect(await tokenCounts(gone.id)).toEqual({ access: 0, refresh: 0 });
    expect((await prisma.oAuthGrant.findUnique({ where: { id: gone.id } }))?.revokedAt).toEqual(NOW);
    expect((await repo.listActiveGrants(u.id)).map((g) => g.id)).toEqual([keep.id]);
    expect(await tokenCounts(keep.id)).toEqual({ access: 1, refresh: 1 });

    // A second revoke keeps the original stamp.
    await repo.revokeGrant(gone.id, at(5_000));
    expect((await prisma.oAuthGrant.findUnique({ where: { id: gone.id } }))?.revokedAt).toEqual(NOW);
  });

  it('touchGrant stamps lastUsedAt', async () => {
    const u = await user();
    const g = await grant(u.id, 't');
    await repo.touchGrant(g.id, at(1_000));
    expect((await repo.findActiveAccessToken('at-t', NOW))?.lastUsedAt).toEqual(at(1_000));
  });

  it('revokeGrantForUser is owner-scoped', async () => {
    const owner = await user();
    const other = await user();
    const g = await grant(owner.id, 'own');

    expect(await repo.revokeGrantForUser(other.id, g.id, NOW)).toBe(false);
    expect((await prisma.oAuthGrant.findUnique({ where: { id: g.id } }))?.revokedAt).toBeNull();
    expect(await tokenCounts(g.id)).toEqual({ access: 1, refresh: 1 });

    expect(await repo.revokeGrantForUser(owner.id, g.id, NOW)).toBe(true);
    expect((await prisma.oAuthGrant.findUnique({ where: { id: g.id } }))?.revokedAt).toEqual(NOW);
    expect(await tokenCounts(g.id)).toEqual({ access: 0, refresh: 0 });

    // Already revoked, or unknown: false.
    expect(await repo.revokeGrantForUser(owner.id, g.id, NOW)).toBe(false);
    expect(await repo.revokeGrantForUser(owner.id, '00000000-0000-0000-0000-000000000000', NOW)).toBe(false);
  });

  it('deleting the user cascades grants, codes and tokens', async () => {
    const u = await user();
    const g = await grant(u.id, 'cas');
    await code(u.id, 'loose'); // a code that never became a grant
    await prisma.user.delete({ where: { id: u.id } });
    expect(await prisma.oAuthGrant.count({ where: { id: g.id } })).toBe(0);
    expect(await prisma.oAuthAuthCode.count({ where: { userId: u.id } })).toBe(0);
    expect(await tokenCounts(g.id)).toEqual({ access: 0, refresh: 0 });
  });
});
