import type { FastifyInstance } from 'fastify';
import { NotFoundError } from '@notreclaim/db';
import type { AppDeps, AfterMutation } from './app.js';
import { mirrorAppEventEdit, mirrorNewAppEvent, removeMirroredEvent } from './google-writeback.js';
import { recordPendingDeletes } from './pending-deletes.js';
import { resolveRange } from './range.js';
import { rangeQuerySchema, createCalendarEventSchema, updateCalendarEventSchema, idParamSchema } from './schemas.js';
import { dataChanged } from './events.js';

export function registerCalendarRoutes(app: FastifyInstance, deps: AppDeps, afterMutation: AfterMutation): void {
  const guard = { onRequest: [app.authenticate] };
  const announce = (userId: string) => deps.events.emit(dataChanged(userId, 'calendarEvents', 'schedule'));

  app.get('/calendar/events', guard, async (request) => {
    const query = rangeQuerySchema.parse(request.query);
    const { start, end } = await resolveRange(
      query, deps.now, async () => (await deps.repos.settings.getByUserId(request.userId))?.horizonDays,
    );
    return deps.repos.calendarEvents.listByUserInRange(request.userId, start, end);
  });

  app.post('/calendar/events', guard, async (request, reply) => {
    const body = createCalendarEventSchema.parse(request.body);
    const kind = body.kind ?? 'event';
    let event = await deps.repos.calendarEvents.create(request.userId, {
      title: body.title, startsAt: new Date(body.startsAt), endsAt: new Date(body.endsAt), kind,
    });
    // Blocked time is local-only by definition: skip the write-back entirely (not even an
    // access-token lookup, so a connected user gets no warn-log noise for it). The row keeps
    // null Google ids, which is what makes the PATCH/DELETE guards below skip Google too.
    if (kind !== 'blocked') {
      // Best-effort Google write-back: connected users get the event mirrored to their
      // primary calendar; failures (or no Google account) leave the local row authoritative.
      event = await mirrorNewAppEvent(app, deps, request.userId, event, body);
    }
    announce(request.userId);
    afterMutation(request.userId);
    reply.code(201);
    return event;
  });

  // Only app-created events are editable here; Google-owned rows are mirrors of the
  // remote calendar and stay read-only (reported as 404 so ids don't leak).
  app.patch('/calendar/events/:id', guard, async (request, reply) => {
    const { id } = idParamSchema.parse(request.params);
    const body = updateCalendarEventSchema.parse(request.body);
    const event = await deps.repos.calendarEvents.findById(request.userId, id);
    if (!event || event.source !== 'app') throw new NotFoundError(`Event ${id} not found`);
    const startsAt = body.startsAt ? new Date(body.startsAt) : event.startsAt;
    const endsAt = body.endsAt ? new Date(body.endsAt) : event.endsAt;
    if (endsAt.getTime() <= startsAt.getTime()) {
      reply.code(400).send({ code: 'invalid_range', message: 'endsAt must be after startsAt' });
      return;
    }
    const title = body.title ?? event.title;
    let updated = await deps.repos.calendarEvents.update(request.userId, id, { title, startsAt, endsAt });
    if (await mirrorAppEventEdit(app, deps, request.userId, event, { title, startsAt, endsAt })) {
      // The app's edit wins (owner decision 2026-11-27): write the same values once more, AFTER
      // Google took the patch, so the row's updatedAt is later than any sync listing that could
      // predate the patch (upsertMany(listedAt) then never applies it). Only while the row still
      // holds THIS request's write (its updatedAt stamp AND values), or exactly the pre-edit
      // values — a sync listing taken before the patch reached Google put them back. A newer edit
      // (other values) makes it miss: that request re-writes for itself; re-writing here would put
      // this older edit back over it while Google holds the newer one. One atomic statement
      // (CalendarEventRepository.rewriteOwnEdit). Residual: an "undo" edit B that restores the
      // pre-edit values while this patch is in flight is taken for a stale listing (see the spec).
      updated = (await deps.repos.calendarEvents.rewriteOwnEdit(request.userId, id, {
        updatedAt: updated.updatedAt,
        values: { title, startsAt, endsAt },
        previous: { title: event.title, startsAt: event.startsAt, endsAt: event.endsAt },
      })) ?? updated;
    }
    announce(request.userId);
    afterMutation(request.userId);
    return updated;
  });

  app.delete('/calendar/events/:id', guard, async (request, reply) => {
    const { id } = idParamSchema.parse(request.params);
    const event = await deps.repos.calendarEvents.findById(request.userId, id);
    if (!event) throw new NotFoundError(`Event ${id} not found`);
    // Best-effort Google removal for events previously written back to the primary calendar.
    // The local delete still proceeds on failure; the event is then recorded as a pending delete
    // AFTER the row delete committed (pending-deletes.ts): reconcile's drain removes it, and the
    // inbound sync does not import it back meanwhile.
    const gone = await removeMirroredEvent(app, deps, request.userId, event, {
      fields: { eventId: id }, message: 'google write-back failed: event not removed remotely',
    });
    await deps.repos.calendarEvents.delete(request.userId, id);
    if (!gone) {
      await recordPendingDeletes(app, deps, request.userId, [{ calendarId: event.googleCalendarId!, eventId: event.googleEventId! }], deps.now());
    }
    announce(request.userId);
    afterMutation(request.userId);
    return reply.code(204).send();
  });
}
