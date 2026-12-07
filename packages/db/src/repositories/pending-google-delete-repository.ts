import type { PrismaClient, PendingGoogleDelete } from '@prisma/client';

/** One Google event to delete: the calendar it lives on and its id. */
export interface PendingDeleteRef {
  calendarId: string;
  eventId: string;
  /** The id was derived for a row never known to have been sent — the event may not exist. */
  speculative?: boolean;
}

export interface EnqueueOptions {
  now?: Date;
  /** Keep at most this many entries per user; the oldest beyond it are evicted and returned. */
  maxPerUser?: number;
}

const OLDEST_FIRST = [{ createdAt: 'asc' as const }, { id: 'asc' as const }];

/**
 * Per-entry back-off: `waitMs[n]` is how long an entry that has failed `n` times waits after its
 * last failed try (`lastAttemptAt`); the last value holds for every larger `n`. An entry with no
 * `lastAttemptAt` (never failed, or failed before the column existed) is always due.
 */
export interface RetryBackoff {
  now: Date;
  waitMs: readonly number[];
}

/** Whether an entry is due for another try under `backoff` (the same rule listToTry filters by). */
export function isDueForRetry(entry: Pick<PendingGoogleDelete, 'attempts' | 'lastAttemptAt'>, backoff: RetryBackoff): boolean {
  if (entry.lastAttemptAt == null || backoff.waitMs.length === 0) return true;
  const wait = backoff.waitMs[Math.min(entry.attempts, backoff.waitMs.length - 1)]!;
  return entry.lastAttemptAt.getTime() <= backoff.now.getTime() - wait;
}

/**
 * isDueForRetry as a Prisma filter: one branch per back-off level, the last one for all beyond. No
 * levels at all is no back-off: every entry is due, as isDueForRetry says.
 */
function dueFilter(backoff: RetryBackoff) {
  if (backoff.waitMs.length === 0) return {};
  const last = backoff.waitMs.length - 1;
  const since = (wait: number) => ({ lte: new Date(backoff.now.getTime() - wait) });
  return {
    OR: [
      { lastAttemptAt: null },
      ...backoff.waitMs.map((wait, n) => ({ attempts: n < last ? n : { gte: n }, lastAttemptAt: since(wait) })),
    ],
  };
}

/**
 * The durable list of Google events whose app row is already gone but whose Google delete has
 * not been confirmed. Callers record an entry only AFTER the row's own delete committed.
 */
export function createPendingGoogleDeleteRepository(prisma: PrismaClient) {
  return {
    /** Records refs (an existing (user, calendar, event) keeps its first time); evicts beyond the cap. */
    async enqueue(
      userId: string,
      refs: readonly PendingDeleteRef[],
      opts: EnqueueOptions = {},
    ): Promise<{ evicted: PendingGoogleDelete[] }> {
      if (refs.length === 0) return { evicted: [] };
      const createdAt = opts.now ?? new Date();
      await prisma.pendingGoogleDelete.createMany({
        data: refs.map((r) => ({
          userId,
          googleCalendarId: r.calendarId,
          googleEventId: r.eventId,
          speculative: r.speculative ?? false,
          createdAt,
        })),
        skipDuplicates: true,
      });
      if (opts.maxPerUser === undefined) return { evicted: [] };
      const count = await prisma.pendingGoogleDelete.count({ where: { userId } });
      const excess = count - opts.maxPerUser;
      if (excess <= 0) return { evicted: [] };
      const evicted = await prisma.pendingGoogleDelete.findMany({ where: { userId }, orderBy: OLDEST_FIRST, take: excess });
      await prisma.pendingGoogleDelete.deleteMany({ where: { userId, id: { in: evicted.map((r) => r.id) } } });
      return { evicted };
    },

    listOldest(userId: string, limit: number): Promise<PendingGoogleDelete[]> {
      return prisma.pendingGoogleDelete.findMany({ where: { userId }, orderBy: OLDEST_FIRST, take: limit });
    },

    /**
     * The order a drain tries entries in: fewest failed attempts first, then oldest. An entry
     * Google keeps failing on sinks behind the others instead of holding them back. With
     * `backoff`, only the entries due for a try (isDueForRetry) — filtered before the limit, so
     * entries still waiting never take the places of due ones.
     */
    listToTry(userId: string, limit: number, backoff?: RetryBackoff): Promise<PendingGoogleDelete[]> {
      return prisma.pendingGoogleDelete.findMany({
        where: { userId, ...(backoff ? dueFilter(backoff) : {}) }, orderBy: [{ attempts: 'asc' }, ...OLDEST_FIRST], take: limit,
      });
    },

    async remove(userId: string, ids: readonly string[]): Promise<void> {
      if (ids.length === 0) return;
      await prisma.pendingGoogleDelete.deleteMany({ where: { userId, id: { in: [...ids] } } });
    },

    /** Forgets (calendar, event) entries — the delete succeeded on another path. */
    async removeEvents(userId: string, calendarId: string, eventIds: readonly string[]): Promise<void> {
      if (eventIds.length === 0) return;
      await prisma.pendingGoogleDelete.deleteMany({
        where: { userId, googleCalendarId: calendarId, googleEventId: { in: [...eventIds] } },
      });
    },

    /** Counts a failed try on each entry, at `at` (its lastAttemptAt; default the wall clock). */
    async recordAttempt(userId: string, ids: readonly string[], at: Date = new Date()): Promise<void> {
      if (ids.length === 0) return;
      await prisma.pendingGoogleDelete.updateMany({
        where: { userId, id: { in: [...ids] } },
        data: { attempts: { increment: 1 }, lastAttemptAt: at },
      });
    },

    /** Removes and returns the entries recorded before `cutoff` (the retention limit). */
    async takeOlderThan(userId: string, cutoff: Date): Promise<PendingGoogleDelete[]> {
      const old = await prisma.pendingGoogleDelete.findMany({
        where: { userId, createdAt: { lt: cutoff } },
        orderBy: OLDEST_FIRST,
      });
      if (old.length > 0) {
        await prisma.pendingGoogleDelete.deleteMany({ where: { userId, id: { in: old.map((r) => r.id) } } });
      }
      return old;
    },

    /** Which of `eventIds` on `calendarId` have a pending delete. */
    async pendingEventIds(userId: string, calendarId: string, eventIds: readonly string[]): Promise<Set<string>> {
      if (eventIds.length === 0) return new Set();
      const rows = await prisma.pendingGoogleDelete.findMany({
        where: { userId, googleCalendarId: calendarId, googleEventId: { in: [...eventIds] } },
        select: { googleEventId: true },
      });
      return new Set(rows.map((r) => r.googleEventId));
    },
  };
}

export type PendingGoogleDeleteRepository = ReturnType<typeof createPendingGoogleDeleteRepository>;
