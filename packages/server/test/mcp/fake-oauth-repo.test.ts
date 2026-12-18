import { describe, it, expect } from 'vitest';
import { fakeOAuthRepo } from '../fakes.js';

// The fake must behave like the Prisma repository (Task 5's oauth-repository.test.ts, ported):
// the OAuth route tests (Tasks 9, 10, 16) rely on its reuse and revoke semantics.

const NOW = new Date('2026-11-27T12:00:00Z');
const at = (offsetMs: number) => new Date(NOW.getTime() + offsetMs);
const CLIENT = 'https://claude.ai/oauth/mcp-oauth-client-metadata';
const RESOURCE = 'https://mcp.example.test/mcp';

function setup() {
  let t = NOW.getTime();
  const repo = fakeOAuthRepo({ now: () => t });
  const code = (userId: string, codeHash: string, expiresAt = at(60_000)) =>
    repo.createAuthCode({
      codeHash, userId, clientId: CLIENT, clientName: 'Claude', codeChallenge: 'challenge',
      redirectUri: 'https://claude.ai/api/mcp/auth_callback', resource: RESOURCE, expiresAt,
    });
  const pair = (tag: string, opts: { accessExpiresAt?: Date; refreshExpiresAt?: Date } = {}) => ({
    access: { tokenHash: `at-${tag}`, expiresAt: opts.accessExpiresAt ?? at(3_600_000), resource: RESOURCE },
    refresh: { tokenHash: `rt-${tag}`, expiresAt: opts.refreshExpiresAt ?? at(30 * 86_400_000) },
  });
  const grant = async (userId: string, tag: string, opts: { accessExpiresAt?: Date; refreshExpiresAt?: Date } = {}) => {
    await code(userId, `code-${tag}`);
    const redeemed = await repo.redeemAuthCode(`code-${tag}`, NOW);
    if (redeemed.kind !== 'ok') throw new Error('setup: redeem failed');
    return repo.createGrant({ userId, clientId: CLIENT, clientName: 'Claude', authCodeId: redeemed.code.id, ...pair(tag, opts) });
  };
  const tokenCounts = (grantId: string) => ({
    access: repo.accessTokens.filter((x) => x.grantId === grantId).length,
    refresh: repo.refreshTokens.filter((x) => x.grantId === grantId).length,
  });
  const tick = (ms: number) => { t += ms; };
  return { repo, code, pair, grant, tokenCounts, tick };
}

describe('fakeOAuthRepo (Task 5 semantics)', () => {
  it('redeemAuthCode consumes once; the second redeem is reused with its grantId', async () => {
    const { repo, code, pair } = setup();
    await code('u1', 'c1');
    const first = await repo.redeemAuthCode('c1', NOW);
    expect(first).toMatchObject({ kind: 'ok', code: { codeHash: 'c1', userId: 'u1', resource: RESOURCE, usedAt: NOW } });
    expect(await repo.redeemAuthCode('c1', NOW)).toEqual({ kind: 'reused', grantId: null });
    if (first.kind !== 'ok') throw new Error('unreachable');
    const g = await repo.createGrant({ userId: 'u1', clientId: CLIENT, clientName: 'Claude', authCodeId: first.code.id, ...pair('c1') });
    expect(await repo.redeemAuthCode('c1', NOW)).toEqual({ kind: 'reused', grantId: g.id });
    // Used beats expired.
    expect(await repo.redeemAuthCode('c1', at(3_600_000))).toEqual({ kind: 'reused', grantId: g.id });
    expect(await repo.redeemAuthCode('unknown', NOW)).toEqual({ kind: 'invalid' });
  });

  it('two concurrent redeems: exactly one ok', async () => {
    const { repo, code } = setup();
    await code('u1', 'race');
    const results = await Promise.all([repo.redeemAuthCode('race', NOW), repo.redeemAuthCode('race', NOW)]);
    expect(results.map((r) => r.kind).sort()).toEqual(['ok', 'reused']);
  });

  it('an expired code (expiresAt <= now) is invalid and is not consumed', async () => {
    const { repo, code } = setup();
    await code('u1', 'old', at(-1));
    await code('u1', 'edge', NOW);
    expect(await repo.redeemAuthCode('old', NOW)).toEqual({ kind: 'invalid' });
    expect(await repo.redeemAuthCode('edge', NOW)).toEqual({ kind: 'invalid' });
    expect(repo.authCodes.find((c) => c.codeHash === 'old')?.usedAt).toBeNull();
  });

  it('createGrant creates the grant and both tokens and links the code', async () => {
    const { repo, grant } = setup();
    const g = await grant('u1', 'g1');
    expect(g).toMatchObject({ userId: 'u1', clientId: CLIENT, clientName: 'Claude', lastUsedAt: null, revokedAt: null });
    expect(repo.authCodes.find((c) => c.codeHash === 'code-g1')?.grantId).toBe(g.id);
    expect(repo.accessTokens.find((x) => x.tokenHash === 'at-g1')).toMatchObject({ grantId: g.id, resource: RESOURCE });
    expect(repo.refreshTokens.find((x) => x.tokenHash === 'rt-g1')).toMatchObject({ grantId: g.id, usedAt: null });
  });

  it('createGrant is all-or-nothing: a duplicate token hash leaves no grant behind', async () => {
    const { repo, code, grant } = setup();
    await grant('u1', 'dup');
    await code('u1', 'code-dup2');
    const redeemed = await repo.redeemAuthCode('code-dup2', NOW);
    if (redeemed.kind !== 'ok') throw new Error('setup: redeem failed');
    await expect(repo.createGrant({
      userId: 'u1', clientId: CLIENT, clientName: 'Claude', authCodeId: redeemed.code.id,
      access: { tokenHash: 'at-fresh', expiresAt: at(3_600_000), resource: RESOURCE },
      refresh: { tokenHash: 'rt-dup', expiresAt: at(30 * 86_400_000) },
    })).rejects.toThrow();
    expect(repo.grants).toHaveLength(1);
    expect(repo.accessTokens.some((x) => x.tokenHash === 'at-fresh')).toBe(false);
    expect(repo.authCodes.find((c) => c.codeHash === 'code-dup2')?.grantId).toBeNull();
  });

  it('findActiveAccessToken is null for unknown, expired and revoked', async () => {
    const { repo, grant } = setup();
    const g = await grant('u1', 'live');
    expect(await repo.findActiveAccessToken('at-live', NOW)).toEqual({
      grantId: g.id, userId: 'u1', clientId: CLIENT, resource: RESOURCE, lastUsedAt: null,
    });
    expect(await repo.findActiveAccessToken('nope', NOW)).toBeNull();
    await grant('u1', 'exp', { accessExpiresAt: at(-1) });
    expect(await repo.findActiveAccessToken('at-exp', NOW)).toBeNull();
    // Revoked (stamp only, token row still present): refused.
    const r = await grant('u1', 'rev');
    repo.grants.find((x) => x.id === r.id)!.revokedAt = NOW;
    expect(await repo.findActiveAccessToken('at-rev', NOW)).toBeNull();
  });

  it('rotateRefreshToken: new pair, replay reused (even if also expired or for another client), expired/wrong client/revoked invalid and not consumed', async () => {
    const { repo, grant, pair } = setup();
    const g = await grant('u1', 'r1');

    expect(await repo.rotateRefreshToken('rt-r1', CLIENT, NOW, pair('r2'))).toEqual({ kind: 'ok', grant: expect.objectContaining({ id: g.id }) });
    expect(repo.refreshTokens.find((x) => x.tokenHash === 'rt-r1')?.usedAt).toEqual(NOW);
    expect(await repo.findActiveAccessToken('at-r2', NOW)).toMatchObject({ grantId: g.id, resource: RESOURCE });

    expect(await repo.rotateRefreshToken('rt-r1', CLIENT, NOW, pair('r3'))).toEqual({ kind: 'reused', grantId: g.id });
    expect(await repo.rotateRefreshToken('rt-r1', 'https://evil.example/client', at(365 * 86_400_000), pair('r3'))).toEqual({ kind: 'reused', grantId: g.id });
    expect(repo.refreshTokens.some((x) => x.tokenHash === 'rt-r3')).toBe(false);

    expect(await repo.rotateRefreshToken('rt-r2', 'https://evil.example/client', NOW, pair('r4'))).toEqual({ kind: 'invalid' });
    expect(repo.refreshTokens.find((x) => x.tokenHash === 'rt-r2')?.usedAt).toBeNull();

    await grant('u1', 'old', { refreshExpiresAt: at(-1) });
    expect(await repo.rotateRefreshToken('rt-old', CLIENT, NOW, pair('r5'))).toEqual({ kind: 'invalid' });
    expect(repo.refreshTokens.find((x) => x.tokenHash === 'rt-old')?.usedAt).toBeNull();

    expect(await repo.rotateRefreshToken('nope', CLIENT, NOW, pair('r6'))).toEqual({ kind: 'invalid' });

    const rv = await grant('u1', 'rv');
    repo.grants.find((x) => x.id === rv.id)!.revokedAt = NOW;
    expect(await repo.rotateRefreshToken('rt-rv', CLIENT, NOW, pair('r7'))).toEqual({ kind: 'invalid' });
    expect(repo.refreshTokens.some((x) => x.tokenHash === 'rt-r7')).toBe(false);
  });

  it('a rotation that collides on a token hash consumes nothing', async () => {
    const { repo, grant, pair } = setup();
    await grant('u1', 'a');
    await expect(repo.rotateRefreshToken('rt-a', CLIENT, NOW, pair('a'))).rejects.toThrow();
    expect(repo.refreshTokens.find((x) => x.tokenHash === 'rt-a')?.usedAt).toBeNull();
  });

  it('two concurrent rotations of one refresh token: exactly one ok', async () => {
    const { repo, grant, pair } = setup();
    await grant('u1', 'cr');
    const results = await Promise.all([
      repo.rotateRefreshToken('rt-cr', CLIENT, NOW, pair('cr-a')),
      repo.rotateRefreshToken('rt-cr', CLIENT, NOW, pair('cr-b')),
    ]);
    expect(results.map((r) => r.kind).sort()).toEqual(['ok', 'reused']);
  });

  it('revokeGrant deletes tokens, hides the grant from listActiveGrants (newest first) and keeps the first stamp', async () => {
    const { repo, grant, tokenCounts, tick } = setup();
    const keep = await grant('u1', 'keep');
    tick(1_000);
    const gone = await grant('u1', 'gone');
    expect((await repo.listActiveGrants('u1', NOW)).map((g) => g.id)).toEqual([gone.id, keep.id]);

    await repo.revokeGrant(gone.id, NOW);
    expect(tokenCounts(gone.id)).toEqual({ access: 0, refresh: 0 });
    expect(repo.grants.find((g) => g.id === gone.id)?.revokedAt).toEqual(NOW);
    expect((await repo.listActiveGrants('u1', NOW)).map((g) => g.id)).toEqual([keep.id]);
    expect(tokenCounts(keep.id)).toEqual({ access: 1, refresh: 1 });

    await repo.revokeGrant(gone.id, at(5_000));
    expect(repo.grants.find((g) => g.id === gone.id)?.revokedAt).toEqual(NOW);
  });

  it('grants created at the same instant list the later one first', async () => {
    const { repo, grant } = setup();
    const a = await grant('u1', 'same-a');
    const b = await grant('u1', 'same-b');
    expect((await repo.listActiveGrants('u1', NOW)).map((g) => g.id)).toEqual([b.id, a.id]);
  });

  it('touchGrant stamps lastUsedAt', async () => {
    const { repo, grant } = setup();
    const g = await grant('u1', 't');
    await repo.touchGrant(g.id, at(1_000));
    expect((await repo.findActiveAccessToken('at-t', NOW))?.lastUsedAt).toEqual(at(1_000));
  });

  it('revokeGrantForUser is owner-scoped and deletes the tokens', async () => {
    const { repo, grant, tokenCounts } = setup();
    const g = await grant('owner', 'own');
    expect(await repo.revokeGrantForUser('other', g.id, NOW)).toBe(false);
    expect(repo.grants.find((x) => x.id === g.id)?.revokedAt).toBeNull();
    expect(tokenCounts(g.id)).toEqual({ access: 1, refresh: 1 });

    expect(await repo.revokeGrantForUser('owner', g.id, NOW)).toBe(true);
    expect(repo.grants.find((x) => x.id === g.id)?.revokedAt).toEqual(NOW);
    expect(tokenCounts(g.id)).toEqual({ access: 0, refresh: 0 });

    expect(await repo.revokeGrantForUser('owner', g.id, NOW)).toBe(false);
    expect(await repo.revokeGrantForUser('owner', 'missing', NOW)).toBe(false);
  });

  it('listActiveGrants flags a grant with no valid refresh token as expired', async () => {
    const { repo, grant } = setup();
    const live = await grant('u1', 'live');
    const lapsed = await grant('u1', 'lapsed', { refreshExpiresAt: at(-1_000) });
    const rotated = await grant('u1', 'rot');
    expect((await repo.rotateRefreshToken('rt-rot', CLIENT, NOW, { access: { tokenHash: 'at-rot2', expiresAt: at(3_600_000), resource: RESOURCE }, refresh: { tokenHash: 'rt-rot2', expiresAt: at(30 * 86_400_000) } })).kind).toBe('ok');

    expect((await repo.listActiveGrants('u1', NOW)).map((g) => [g.id, g.expired])).toEqual([
      [rotated.id, false], [lapsed.id, true], [live.id, false],
    ]);
    expect((await repo.listActiveGrants('u1', at(30 * 86_400_000))).every((g) => g.expired)).toBe(true);
  });

  describe('purgeExpired (the Postgres semantics, ported)', () => {
    const DAY = 86_400_000;

    it('deletes expired codes (used or not), expired access tokens and used refresh tokens past expiry; reuse is still detected', async () => {
      const { repo, code, grant } = setup();
      await code('u1', 'old', at(-1_000));
      const g = await grant('u1', 'a', { accessExpiresAt: at(-1_000), refreshExpiresAt: at(-10 * DAY) });
      repo.refreshTokens.find((t) => t.tokenHash === 'rt-a')!.usedAt = at(-35 * DAY);
      repo.refreshTokens.push({ id: 'rt-b-id', tokenHash: 'rt-b', grantId: g.id, expiresAt: at(20 * DAY), usedAt: at(-DAY), createdAt: at(-DAY) });
      repo.refreshTokens.push({ id: 'rt-c-id', tokenHash: 'rt-c', grantId: g.id, expiresAt: at(29 * DAY), usedAt: null, createdAt: at(-DAY) });

      expect(await repo.purgeExpired(NOW)).toEqual({ grants: 0, authCodes: 1, accessTokens: 1, refreshTokens: 1 });
      expect(repo.authCodes.map((c) => c.codeHash)).toEqual(['code-a']);
      expect(repo.refreshTokens.map((t) => t.tokenHash)).toEqual(['rt-b', 'rt-c']);
      expect(await repo.redeemAuthCode('code-a', NOW)).toEqual({ kind: 'reused', grantId: g.id });
      expect((await repo.rotateRefreshToken('rt-b', CLIENT, NOW, { access: { tokenHash: 'x1', expiresAt: at(1), resource: RESOURCE }, refresh: { tokenHash: 'x2', expiresAt: at(1) } })))
        .toEqual({ kind: 'reused', grantId: g.id });
    });

    it('deletes revoked grants and those with no valid refresh token for over 30 days (with their tokens, unlinking their codes)', async () => {
      const { repo, grant, tokenCounts } = setup();
      const live = await grant('u1', 'live');
      const revoked = await grant('u1', 'rev');
      await repo.revokeGrant(revoked.id, at(-1_000));
      const recent = await grant('u1', 'recent', { accessExpiresAt: at(-DAY - 1_000), refreshExpiresAt: at(-DAY) });
      const stale = await grant('u1', 'stale', { accessExpiresAt: at(-31 * DAY - 1_000), refreshExpiresAt: at(-31 * DAY) });
      repo.grants.find((g) => g.id === recent.id)!.createdAt = at(-31 * DAY);
      repo.grants.find((g) => g.id === stale.id)!.createdAt = at(-61 * DAY);

      expect((await repo.purgeExpired(NOW)).grants).toBe(2);
      expect((await repo.purgeExpired(at(1_000))).grants).toBe(0);
      expect(repo.grants.map((g) => g.id).sort()).toEqual([live.id, recent.id].sort());
      expect(tokenCounts(stale.id)).toEqual({ access: 0, refresh: 0 });
      expect(tokenCounts(recent.id)).toEqual({ access: 0, refresh: 1 });
      expect(repo.authCodes.find((c) => c.codeHash === 'code-stale')?.grantId).toBeNull();

      expect((await repo.purgeExpired(at(29 * DAY + 1_000))).grants).toBe(1);
      expect(repo.grants.map((g) => g.id)).toEqual([live.id]);
    });
  });

  it('hands out copies: a returned row does not change under its holder', async () => {
    const { repo, grant } = setup();
    const g = await grant('u1', 'copy');
    await repo.revokeGrant(g.id, NOW);
    expect(g.revokedAt).toBeNull();
  });
});
