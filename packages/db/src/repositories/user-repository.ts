import type { PrismaClient, User } from '@prisma/client';
import { translatePrismaError } from '../errors.js';
import { updateOwned } from './owned.js';

export interface CreateUserInput {
  email: string;
  googleId?: string | null;
  passwordHash?: string | null;
  isAdmin?: boolean;
}

export type UpdateUserInput = Partial<CreateUserInput> & {
  googleRefreshToken?: string | null;
  googleAuthBrokenAt?: Date | null;
  autoScheduledCalendarId?: string | null;
};

export function createUserRepository(prisma: PrismaClient) {
  return {
    async create(data: CreateUserInput): Promise<User> {
      try {
        return await prisma.user.create({ data });
      } catch (error) {
        translatePrismaError(error);
      }
    },

    findById(id: string): Promise<User | null> {
      return prisma.user.findUnique({ where: { id } });
    },

    findByEmail(email: string): Promise<User | null> {
      return prisma.user.findUnique({ where: { email } });
    },

    findByGoogleId(googleId: string): Promise<User | null> {
      return prisma.user.findUnique({ where: { googleId } });
    },

    /**
     * Users the poller syncs: a stored refresh token and a connection not known to be broken (a
     * revoked grant waits for the user to reconnect — polling it would only fail every interval).
     */
    async listConnectedIds(): Promise<string[]> {
      const rows = await prisma.user.findMany({
        where: { googleRefreshToken: { not: null }, googleAuthBrokenAt: null },
        select: { id: true },
      });
      return rows.map((r) => r.id);
    },

    /**
     * Compare-and-set on the broken-connection flag: marking only matches a user whose flag is
     * clear, clearing only one whose flag is set. Returns whether THIS call performed the
     * transition, so concurrent refreshes (poll + mutation) can't double-announce it, overwrite
     * the first failure's timestamp, or let a stale read resurrect an already-cleared flag.
     */
    async setGoogleAuthBroken(id: string, at: Date | null): Promise<boolean> {
      const guard = at === null ? { not: null } : null;
      const result = await prisma.user.updateMany({
        where: { id, googleAuthBrokenAt: guard },
        data: { googleAuthBrokenAt: at },
      });
      return result.count === 1;
    },

    /**
     * Compare-and-set for the Google sign-in: writes the Google id and refresh token only while the
     * row still links `expect.googleId` (null: not linked) and, with `expect.passwordless`, has no
     * password. Returns whether THIS call wrote, so a sign-in never moves a link or overwrites a
     * re-link that landed after its lookup. With `expect.email`, also only while the row still has
     * that email (the sign-in matched by it). A Google id another user holds is a ConflictError.
     *
     * INVARIANT the passwordless link relies on: a user row with no password and no Google link is
     * only ever an admin-made `create-user --google-only` account that nobody has signed into yet —
     * no other path makes one. A future "disconnect Google" or "remove password" feature must keep
     * that true (refuse to leave an account with neither, or end its sessions and treat it as
     * unclaimed): otherwise anyone whose Google account carries that email could take it over by
     * signing in with Google.
     */
    async setGoogleLink(
      id: string,
      link: { googleId: string; googleRefreshToken: string },
      expect: { googleId: string | null; passwordless?: boolean; email?: string },
    ): Promise<boolean> {
      try {
        const result = await prisma.user.updateMany({
          where: {
            id,
            googleId: expect.googleId,
            ...(expect.passwordless ? { passwordHash: null } : {}),
            ...(expect.email !== undefined ? { email: expect.email } : {}),
          },
          data: link,
        });
        return result.count === 1;
      } catch (error) {
        translatePrismaError(error);
      }
    },

    update(id: string, data: UpdateUserInput): Promise<User> {
      return updateOwned(
        `User ${id} not found`,
        () => prisma.user.updateMany({ where: { id }, data }),
        () => prisma.user.findUniqueOrThrow({ where: { id } }),
      );
    },
  };
}

export type UserRepository = ReturnType<typeof createUserRepository>;
