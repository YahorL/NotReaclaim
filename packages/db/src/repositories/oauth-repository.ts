import type { PrismaClient, Prisma, OAuthAuthCode, OAuthGrant } from '@prisma/client';

/** A new opaque token, already hashed by the caller (only SHA-256 hashes are stored). */
export type TokenInput = { tokenHash: string; expiresAt: Date };

export type RedeemResult =
  | { kind: 'ok'; code: OAuthAuthCode }
  | { kind: 'reused'; grantId: string | null }
  | { kind: 'invalid' };

export type RotateResult =
  | { kind: 'ok'; grant: OAuthGrant }
  | { kind: 'reused'; grantId: string }
  | { kind: 'invalid' };

type TokenPair = { access: TokenInput & { resource: string }; refresh: TokenInput };

// Sequential awaits, never Promise.all: an interactive transaction runs on one connection, and
// Prisma does not support concurrent queries on it.
async function createTokens(tx: Prisma.TransactionClient, grantId: string, { access, refresh }: TokenPair): Promise<void> {
  await tx.oAuthAccessToken.create({ data: { ...access, grantId } });
  await tx.oAuthRefreshToken.create({ data: { ...refresh, grantId } });
}

async function deleteTokens(tx: Prisma.TransactionClient, grantId: string): Promise<void> {
  await tx.oAuthAccessToken.deleteMany({ where: { grantId } });
  await tx.oAuthRefreshToken.deleteMany({ where: { grantId } });
}

export function createOAuthRepository(prisma: PrismaClient) {
  /** Stamp `revokedAt` on the matching unrevoked grant and delete its tokens. Returns whether a grant was stamped. */
  function revoke(where: { id: string; userId?: string }, now: Date, deleteWhenAlreadyRevoked: boolean): Promise<boolean> {
    return prisma.$transaction(async (tx) => {
      const { count } = await tx.oAuthGrant.updateMany({ where: { ...where, revokedAt: null }, data: { revokedAt: now } });
      if (count > 0 || deleteWhenAlreadyRevoked) await deleteTokens(tx, where.id);
      return count > 0;
    });
  }

  return {
    async createAuthCode(data: Omit<OAuthAuthCode, 'id' | 'usedAt' | 'grantId' | 'createdAt'>): Promise<void> {
      await prisma.oAuthAuthCode.create({ data });
    },

    /**
     * Consume a code once. A single conditional UPDATE, so concurrent redeems cannot both win.
     * On a miss: `reused` if the code exists and was already used (with the grant it produced,
     * if any), `invalid` otherwise (unknown or expired; an expired code is not consumed).
     */
    async redeemAuthCode(codeHash: string, now: Date): Promise<RedeemResult> {
      const { count } = await prisma.oAuthAuthCode.updateMany({
        where: { codeHash, usedAt: null, expiresAt: { gt: now } },
        data: { usedAt: now },
      });
      const code = await prisma.oAuthAuthCode.findUnique({ where: { codeHash } });
      if (count > 0 && code) return { kind: 'ok', code };
      if (code?.usedAt) return { kind: 'reused', grantId: code.grantId };
      return { kind: 'invalid' };
    },

    /** Create the grant, link the redeemed code to it and issue the first token pair, all in one transaction. */
    createGrant(input: {
      userId: string;
      clientId: string;
      clientName: string;
      authCodeId: string;
      access: TokenInput & { resource: string };
      refresh: TokenInput;
    }): Promise<OAuthGrant> {
      const { userId, clientId, clientName, authCodeId, access, refresh } = input;
      return prisma.$transaction(async (tx) => {
        const grant = await tx.oAuthGrant.create({ data: { userId, clientId, clientName } });
        await tx.oAuthAuthCode.update({ where: { id: authCodeId }, data: { grantId: grant.id } });
        await createTokens(tx, grant.id, { access, refresh });
        return grant;
      });
    },

    /** The unexpired access token on an unrevoked grant, or null. */
    async findActiveAccessToken(
      tokenHash: string,
      now: Date,
    ): Promise<{ grantId: string; userId: string; clientId: string; resource: string; lastUsedAt: Date | null } | null> {
      const token = await prisma.oAuthAccessToken.findFirst({
        where: { tokenHash, expiresAt: { gt: now }, grant: { revokedAt: null } },
        include: { grant: { select: { userId: true, clientId: true, lastUsedAt: true } } },
      });
      if (!token) return null;
      const { userId, clientId, lastUsedAt } = token.grant;
      return { grantId: token.grantId, userId, clientId, resource: token.resource, lastUsedAt };
    },

    /**
     * Rotate a refresh token: mark it used and issue a new pair, in one transaction. The mark is
     * a single conditional UPDATE (unused, unexpired, grant unrevoked, grant's client matches), so
     * concurrent rotations cannot both win. On a miss: `reused` if the token was already used,
     * `invalid` otherwise (unknown, expired, revoked grant, wrong client — not consumed).
     */
    rotateRefreshToken(tokenHash: string, clientId: string, now: Date, next: TokenPair): Promise<RotateResult> {
      return prisma.$transaction(async (tx) => {
        // Prisma emits the row's own predicates top-level and the grant check as an IN subquery,
        // so a concurrent loser re-checks `usedAt IS NULL` on the committed row and updates nothing.
        const { count } = await tx.oAuthRefreshToken.updateMany({
          where: { tokenHash, usedAt: null, expiresAt: { gt: now }, grant: { revokedAt: null, clientId } },
          data: { usedAt: now },
        });
        const token = await tx.oAuthRefreshToken.findUnique({ where: { tokenHash }, include: { grant: true } });
        if (count > 0 && token) {
          await createTokens(tx, token.grantId, next);
          return { kind: 'ok', grant: token.grant };
        }
        if (token?.usedAt) return { kind: 'reused', grantId: token.grantId };
        return { kind: 'invalid' };
      });
    },

    /** Stamp `revokedAt` (if not already) and delete the grant's access and refresh tokens. */
    async revokeGrant(grantId: string, now: Date): Promise<void> {
      await revoke({ id: grantId }, now, true);
    },

    async touchGrant(grantId: string, now: Date): Promise<void> {
      await prisma.oAuthGrant.updateMany({ where: { id: grantId }, data: { lastUsedAt: now } });
    },

    /** The user's unrevoked grants, newest first. */
    listActiveGrants(userId: string): Promise<OAuthGrant[]> {
      return prisma.oAuthGrant.findMany({ where: { userId, revokedAt: null }, orderBy: { createdAt: 'desc' } });
    },

    /**
     * Owner-scoped revoke: stamps `revokedAt` and deletes the grant's tokens. False when the
     * grant does not exist, belongs to another user, or is already revoked.
     */
    revokeGrantForUser(userId: string, grantId: string, now: Date): Promise<boolean> {
      return revoke({ id: grantId, userId }, now, false);
    },
  };
}

export type OAuthRepository = ReturnType<typeof createOAuthRepository>;
