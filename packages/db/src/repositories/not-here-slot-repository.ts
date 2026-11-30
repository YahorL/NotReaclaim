import type { PrismaClient, NotHereSlot } from '@prisma/client';
import { NotFoundError } from '../errors.js';

/**
 * A "not here" marker to record: the removed tile's range, for exactly one task or habit. `id`
 * (optional) is the removed block's id, so a client that removed the tile can undo it by that id.
 */
export type CreateNotHereSlotInput = { id?: string; engineKey?: string | null; startsAt: Date; endsAt: Date }
  & ({ taskId: string; habitId?: undefined } | { habitId: string; taskId?: undefined });

/**
 * How long after its end a marker is still read: a habit marker skips its whole day, which can
 * outlast the occurrence's own end by up to a day. Older markers have no effect and are deleted.
 */
export const NOT_HERE_GRACE_MS = 24 * 60 * 60 * 1000;

const OLDEST_FIRST = [{ createdAt: 'asc' as const }, { id: 'asc' as const }];

/**
 * "Not here" markers (2026-12-01): a future tile the user removed with ×, remembered so planning
 * places that task's time elsewhere (a habit skips that day). Read only by planning; never a tile.
 */
export function createNotHereSlotRepository(prisma: PrismaClient) {
  return {
    /**
     * Records a marker. First deletes the user's markers that ended more than NOT_HERE_GRACE_MS
     * before `now`; then, with `maxPerUser`, drops the oldest beyond it.
     */
    async create(
      userId: string,
      data: CreateNotHereSlotInput,
      opts: { now?: Date; maxPerUser?: number } = {},
    ): Promise<NotHereSlot> {
      const now = opts.now ?? new Date();
      await prisma.notHereSlot.deleteMany({ where: { userId, endsAt: { lt: new Date(now.getTime() - NOT_HERE_GRACE_MS) } } });
      const row = await prisma.notHereSlot.create({
        data: { ...(data.id ? { id: data.id } : {}), userId, taskId: data.taskId ?? null, habitId: data.habitId ?? null, engineKey: data.engineKey ?? null, startsAt: data.startsAt, endsAt: data.endsAt, createdAt: now },
      });
      if (opts.maxPerUser !== undefined) {
        const count = await prisma.notHereSlot.count({ where: { userId } });
        const excess = count - opts.maxPerUser;
        if (excess > 0) {
          const oldest = await prisma.notHereSlot.findMany({ where: { userId }, orderBy: OLDEST_FIRST, take: excess, select: { id: true } });
          await prisma.notHereSlot.deleteMany({ where: { userId, id: { in: oldest.map((r) => r.id) } } });
        }
      }
      return row;
    },

    /** The user's markers still read by planning (ended at most NOT_HERE_GRACE_MS before `now`), oldest first. */
    listLive(userId: string, now: Date): Promise<NotHereSlot[]> {
      return prisma.notHereSlot.findMany({
        where: { userId, endsAt: { gte: new Date(now.getTime() - NOT_HERE_GRACE_MS) } },
        orderBy: OLDEST_FIRST,
      });
    },

    /** Removes one of the user's markers (Undo); NotFoundError when it is unknown or another user's. */
    async remove(userId: string, id: string): Promise<NotHereSlot> {
      const row = await prisma.notHereSlot.findFirst({ where: { id, userId } });
      if (!row) throw new NotFoundError(`NotHereSlot ${id} not found`);
      const { count } = await prisma.notHereSlot.deleteMany({ where: { id, userId } });
      if (count === 0) throw new NotFoundError(`NotHereSlot ${id} not found`);
      return row;
    },
  };
}

export type NotHereSlotRepository = ReturnType<typeof createNotHereSlotRepository>;
