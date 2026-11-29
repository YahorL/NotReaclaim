import type { PrismaClient, CalendarEvent, CalendarEventKind } from '@prisma/client';
import { deleteOwned, updateOwned } from './owned.js';

export interface CreateCalendarEventInput {
  title: string;
  startsAt: Date;
  endsAt: Date;
  /** `blocked` = local busy time, never mirrored to Google. Defaults to `event`. */
  kind?: CalendarEventKind;
}

export interface UpsertCalendarEventInput {
  googleCalendarId: string;
  googleEventId: string;
  title: string;
  startsAt: Date;
  endsAt: Date;
}

/** The fields an app edit writes (PATCH /calendar/events/:id). */
export interface EditValues { title: string; startsAt: Date; endsAt: Date }

/** `kind` is fixed at creation. */
export type UpdateCalendarEventInput = Partial<Omit<CreateCalendarEventInput, 'kind'>>;

export function createCalendarEventRepository(prisma: PrismaClient) {
  return {
    /** A locally created event (no Google ids until written back). */
    create(userId: string, data: CreateCalendarEventInput): Promise<CalendarEvent> {
      return prisma.calendarEvent.create({ data: { userId, ...data, source: 'app' } });
    },

    /** Edit an owned event's fields. Never touches `source` or the Google ids. */
    update(userId: string, id: string, data: UpdateCalendarEventInput): Promise<CalendarEvent> {
      return updateOwned(
        `CalendarEvent ${id}`,
        () => prisma.calendarEvent.updateMany({ where: { id, userId }, data }),
        () => prisma.calendarEvent.findFirstOrThrow({ where: { id, userId } }),
      );
    },

    /**
     * The PATCH route's re-write of its own edit, once Google has taken it: ONE atomic
     * conditional update that writes `values` again only while the row holds
     *  - this request's own write — its `updatedAt` stamp AND its values (the values close the
     *    same-millisecond tie: a newer write in the same millisecond shares the stamp); or
     *  - exactly the PRE-EDIT values (`previous`): a sync listing taken before the patch reached
     *    Google put them back.
     * A newer edit with other values makes it miss (that request re-writes for itself). Null when
     * nothing was written (also for another user's or a deleted row). `updatedAt` moves forward.
     */
    async rewriteOwnEdit(
      userId: string, id: string, expect: { updatedAt: Date; values: EditValues; previous: EditValues },
    ): Promise<CalendarEvent | null> {
      const { values, previous } = expect;
      const { count } = await prisma.calendarEvent.updateMany({
        where: {
          id, userId,
          OR: [
            { updatedAt: expect.updatedAt, title: values.title, startsAt: values.startsAt, endsAt: values.endsAt },
            { title: previous.title, startsAt: previous.startsAt, endsAt: previous.endsAt },
          ],
        },
        data: values,
      });
      return count === 0 ? null : prisma.calendarEvent.findFirst({ where: { id, userId } });
    },

    /** Attach Google ids after a successful write-back. Throws NotFound for other users' events. */
    setGoogleIds(userId: string, id: string, googleCalendarId: string, googleEventId: string): Promise<CalendarEvent> {
      return updateOwned(
        `CalendarEvent ${id}`,
        () => prisma.calendarEvent.updateMany({ where: { id, userId }, data: { googleCalendarId, googleEventId } }),
        () => prisma.calendarEvent.findFirstOrThrow({ where: { id, userId } }),
      );
    },

    /**
     * Unlink an owned event from Google again (null ids): its write-back was definitely refused,
     * so edits stay local. Throws NotFound for other users' events.
     */
    clearGoogleIds(userId: string, id: string): Promise<CalendarEvent> {
      return updateOwned(
        `CalendarEvent ${id}`,
        () => prisma.calendarEvent.updateMany({ where: { id, userId }, data: { googleCalendarId: null, googleEventId: null } }),
        () => prisma.calendarEvent.findFirstOrThrow({ where: { id, userId } }),
      );
    },

    findById(userId: string, id: string): Promise<CalendarEvent | null> {
      return prisma.calendarEvent.findFirst({ where: { id, userId } });
    },

    /** Delete a single locally-listed event. Throws NotFound for missing / other users' events. */
    delete(userId: string, id: string): Promise<void> {
      return deleteOwned(`CalendarEvent ${id}`, () => prisma.calendarEvent.deleteMany({ where: { id, userId } }));
    },

    /** Events whose [startsAt, endsAt) overlaps [start, end). */
    listByUserInRange(userId: string, start: Date, end: Date): Promise<CalendarEvent[]> {
      return prisma.calendarEvent.findMany({
        where: { userId, startsAt: { lt: end }, endsAt: { gt: start } },
        orderBy: { startsAt: 'asc' },
      });
    },

    /**
     * Mirror listed Google events: update the row holding each (calendar, event) id, create the
     * missing ones as `source: 'google'`, in one transaction. Never touches `source`: an
     * app-created event that was written back to Google and is listed again stays 'app'.
     *
     * `listedAt` (when the listing was taken; the sync's own clock): an APP row is overwritten
     * only when it was last written before it (`updatedAt < listedAt`), so a listing that
     * predates an app edit — and the edit's PATCH to Google — cannot revert that edit (owner
     * decision 2026-11-27, "the app's edit wins"). Mirrored rows are always updated. Without
     * `listedAt` every listed row is overwritten. An id listed twice keeps its last copy.
     */
    async upsertMany(userId: string, events: UpsertCalendarEventInput[], opts: { listedAt?: Date } = {}): Promise<void> {
      const last = new Map<string, UpsertCalendarEventInput>();
      for (const e of events) last.set(`${e.googleCalendarId}\u0000${e.googleEventId}`, e);
      const unique = [...last.values()];
      if (unique.length === 0) return;
      const appGuard = opts.listedAt ? { OR: [{ source: 'google' as const }, { updatedAt: { lt: opts.listedAt } }] } : {};
      await prisma.$transaction([
        ...unique.map((e) =>
          prisma.calendarEvent.updateMany({
            where: { userId, googleCalendarId: e.googleCalendarId, googleEventId: e.googleEventId, ...appGuard },
            data: { title: e.title, startsAt: e.startsAt, endsAt: e.endsAt },
          }),
        ),
        // A row that exists (updated above, or guarded) is skipped by its unique key.
        prisma.calendarEvent.createMany({
          data: unique.map((e) => ({ userId, ...e, source: 'google' as const })),
          skipDuplicates: true,
        }),
      ]);
    },

    async deleteByGoogleEventIds(
      userId: string,
      googleCalendarId: string,
      googleEventIds: string[],
    ): Promise<void> {
      await prisma.calendarEvent.deleteMany({
        where: { userId, googleCalendarId, googleEventId: { in: googleEventIds } },
      });
    },

    /**
     * Drop the calendar's MIRRORED rows (source 'google') — the full-resync purge.
     * App-created events that were written back to Google keep source 'app' and must
     * survive: they are owned locally, and a re-mirror would only be able to recreate
     * them as read-only 'google' rows under a new id.
     */
    async deleteMirroredByCalendar(userId: string, googleCalendarId: string): Promise<void> {
      await prisma.calendarEvent.deleteMany({ where: { userId, googleCalendarId, source: 'google' } });
    },
  };
}

export type CalendarEventRepository = ReturnType<typeof createCalendarEventRepository>;
