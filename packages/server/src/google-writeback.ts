import type { FastifyInstance } from 'fastify';
import type { CalendarEvent } from '@notreclaim/db';
import {
  GoogleApiError, GoogleNotConnectedError, GoogleTimeoutError, PRIMARY_CALENDAR_ID, eventIdFor, insertOrAdopt,
} from '@notreclaim/google';
import type { AppDeps } from './app.js';

/**
 * Best-effort Google write-back: look up the user's access token and run one Google call with
 * it. Any failure — no Google account, or a Google error — is logged as a warning and swallowed,
 * because the local row is authoritative and the request must not fail on Google's account.
 * `quietWhenNotConnected` (a first insert only): a user with no Google account has nothing to
 * mirror to, which is not a failure — debug line, no warn. Writes for a row that already has
 * Google ids never pass it: there a missing account leaves the Google copy stale or orphaned.
 * Resolves true when the call succeeded.
 */
export async function bestEffortGoogleWrite(
  app: FastifyInstance,
  deps: Pick<AppDeps, 'google' | 'now'>,
  userId: string,
  onFailure: { fields: Record<string, unknown>; message: string; quietWhenNotConnected?: boolean },
  call: (accessToken: string) => Promise<unknown>,
): Promise<boolean> {
  try {
    const accessToken = await deps.google.tokens.getAccessToken(userId, deps.now());
    await call(accessToken);
    return true;
  } catch (err) {
    if (onFailure.quietWhenNotConnected && err instanceof GoogleNotConnectedError) {
      app.log.debug(onFailure.fields, 'google write-back skipped: no Google account');
      return false;
    }
    app.log.warn({ err, ...onFailure.fields }, onFailure.message);
    return false;
  }
}

/**
 * Best-effort mirror of a just-created app event to the user's primary Google calendar, under
 * the id derived from the row (eventIdFor 'appEvent'). Order (hazard 6.4): the token lookup, then
 * the ids are stored on the row, THEN the insert. A sync that lists the new event before this
 * returns therefore finds this row by its ids and updates it (it stays an editable app row)
 * instead of adding a read-only duplicate, and no DB write follows a successful insert. A repeat
 * of an insert that landed adopts it (insertOrAdopt, PATCH: the user may enrich it in Google).
 *
 * After a failed insert: a definite refusal (a Google 4xx answer) clears the ids again — the row
 * is unmirrored and its edits stay local, as before. Anything else (a timeout, a 5xx, a network
 * failure) KEEPS them: the insert may have landed, and a later edit or delete then targets the
 * right event (a 404 there is only logged). Returns the row as stored; failures are logged.
 */
export async function mirrorNewAppEvent(
  app: FastifyInstance,
  deps: Pick<AppDeps, 'google' | 'now'> & { repos: Pick<AppDeps['repos'], 'calendarEvents'> },
  userId: string,
  event: CalendarEvent,
  body: { title: string; startsAt: string; endsAt: string },
): Promise<CalendarEvent> {
  let mirrored = event;
  await bestEffortGoogleWrite(
    app, deps, userId,
    { fields: { eventId: event.id }, message: 'google write-back failed: event not mirrored', quietWhenNotConnected: true },
    async (accessToken) => {
      const id = eventIdFor('appEvent', event.id);
      mirrored = await deps.repos.calendarEvents.setGoogleIds(userId, event.id, PRIMARY_CALENDAR_ID, id);
      let googleEventId: string;
      try {
        googleEventId = await insertOrAdopt(deps.google.client, accessToken, PRIMARY_CALENDAR_ID, id, {
          summary: body.title, startDateTime: body.startsAt, endDateTime: body.endsAt,
        }, 'patch');
      } catch (err) {
        if (isDefiniteRefusal(err)) mirrored = await deps.repos.calendarEvents.clearGoogleIds(userId, event.id);
        throw err; // logged by bestEffortGoogleWrite
      }
      // Only after a 409 whose adopting PATCH found nothing to write: Google picked the id.
      if (googleEventId !== id) {
        mirrored = await deps.repos.calendarEvents.setGoogleIds(userId, event.id, PRIMARY_CALENDAR_ID, googleEventId);
      }
    },
  );
  return mirrored;
}

/** Google answered and refused the write (4xx): it was not applied. A timeout or 5xx may have been. */
function isDefiniteRefusal(err: unknown): boolean {
  return err instanceof GoogleApiError && !(err instanceof GoogleTimeoutError) && err.status >= 400 && err.status < 500;
}

/**
 * Best-effort write-back of an edit to an event previously mirrored to Google (`before` carries
 * the ids; a row without both is skipped without a token lookup). PATCH (merge), not PUT — the
 * user may have added a description/location/attendees on the Google side. A failure leaves the
 * Google copy stale, so it must be visible in the log. Resolves true only when Google took the patch.
 */
export async function mirrorAppEventEdit(
  app: FastifyInstance,
  deps: Pick<AppDeps, 'google' | 'now'>,
  userId: string,
  before: CalendarEvent,
  merged: { title: string; startsAt: Date; endsAt: Date },
): Promise<boolean> {
  const { googleEventId, googleCalendarId } = before;
  if (!googleEventId || !googleCalendarId) return false;
  return bestEffortGoogleWrite(
    app, deps, userId,
    { fields: { eventId: before.id }, message: 'google write-back failed: event edit not mirrored' },
    (accessToken) => deps.google.client.patchEvent(accessToken, googleCalendarId, googleEventId, {
      summary: merged.title, startDateTime: merged.startsAt.toISOString(), endDateTime: merged.endsAt.toISOString(),
    }),
  );
}

/**
 * A delete the routes did not even try: Google is marked unreachable for the user
 * (google-reachability.ts, set by a replan that could not use it, cleared by one that could). The
 * event is recorded as a pending delete at once (pending-deletes.ts) instead of waiting up to a
 * token refresh and a 15 s timeout per delete during an outage (review 2026-11-30). Never logged.
 */
export class GoogleSkippedWhileUnreachable extends Error {
  constructor() {
    super('Google is marked unreachable for this user: the call was not made');
    this.name = 'GoogleSkippedWhileUnreachable';
  }
}

type MaybeReachability = Partial<Pick<AppDeps, 'googleReachability'>>;
function markedUnreachable(deps: MaybeReachability, userId: string): boolean {
  return deps.googleReachability?.unreachableSince(userId) != null;
}

/**
 * Best-effort removal of a row's mirrored Google event. A row without BOTH Google ids (or no
 * row at all) returns at once — it never even looks up an access token. Resolves true when there
 * is nothing left in Google for it (no ids, removed, or 404/410); false → the caller records a
 * pending delete once its row delete has committed (pending-deletes.ts).
 */
export async function removeMirroredEvent(
  app: FastifyInstance,
  deps: Pick<AppDeps, 'google' | 'now'> & MaybeReachability,
  userId: string,
  row: { googleEventId: string | null; googleCalendarId: string | null } | null | undefined,
  onFailure: { fields: Record<string, unknown>; message: string },
): Promise<boolean> {
  const googleEventId = row?.googleEventId;
  const googleCalendarId = row?.googleCalendarId;
  if (!googleEventId || !googleCalendarId) return true;
  if (markedUnreachable(deps, userId)) return false; // recorded by the caller, no call (see GoogleSkippedWhileUnreachable)
  return bestEffortGoogleWrite(
    app, deps, userId, onFailure,
    (accessToken) => deleteTolerantly(deps, accessToken, googleCalendarId, googleEventId),
  );
}

/** deleteEvent with 404/410 counted as done (as the real client does). */
async function deleteTolerantly(deps: Pick<AppDeps, 'google'>, accessToken: string, calendarId: string, eventId: string): Promise<void> {
  try {
    await deps.google.client.deleteEvent(accessToken, calendarId, eventId);
  } catch (err) {
    if (err instanceof GoogleApiError && (err.status === 404 || err.status === 410)) return;
    throw err;
  }
}

/**
 * An access token looked up BEFORE a section that holds the user lock, so a slow or hung token
 * refresh never holds it. A failed lookup is kept (not thrown): it is logged per row, exactly
 * as bestEffortGoogleWrite would have logged it, when a row actually needs Google.
 */
export type PrefetchedToken = { accessToken: string } | { error: unknown };

export async function prefetchAccessToken(
  deps: Pick<AppDeps, 'google' | 'now'> & MaybeReachability,
  userId: string,
): Promise<PrefetchedToken> {
  // Every caller removes events: while Google is marked unreachable none is tried (no token
  // lookup either); each one is recorded as a pending delete instead.
  if (markedUnreachable(deps, userId)) return { error: new GoogleSkippedWhileUnreachable() };
  try {
    return { accessToken: await deps.google.tokens.getAccessToken(userId, deps.now()) };
  } catch (error) {
    return { error };
  }
}

/** True when a row carries BOTH Google ids, i.e. removing it means a Google call. */
export function isMirrored(row: { googleEventId: string | null; googleCalendarId: string | null }): boolean {
  return Boolean(row.googleEventId && row.googleCalendarId);
}

/**
 * removeMirroredEvent with a token fetched beforehand (see PrefetchedToken): safe to call while
 * holding the user lock. Same contract otherwise — a row without both ids returns at once (true),
 * and any failure, including the earlier token lookup's, is logged as a warning and swallowed
 * (false: record a pending delete after the row delete).
 */
export async function removeMirroredEventWithToken(
  app: FastifyInstance,
  deps: Pick<AppDeps, 'google'>,
  token: PrefetchedToken,
  row: { googleEventId: string | null; googleCalendarId: string | null },
  onFailure: { fields: Record<string, unknown>; message: string },
): Promise<boolean> {
  const { googleEventId, googleCalendarId } = row;
  if (!googleEventId || !googleCalendarId) return true;
  try {
    if ('error' in token) throw token.error;
    await deleteTolerantly(deps, token.accessToken, googleCalendarId, googleEventId);
    return true;
  } catch (err) {
    if (!(err instanceof GoogleSkippedWhileUnreachable)) app.log.warn({ err, ...onFailure.fields }, onFailure.message);
    return false;
  }
}
