import type { FastifyInstance } from 'fastify';
import type { PendingDeleteRef } from '@notreclaim/db';
import { eventIdFor, recordPendingDeletes as recordInStore, type OnPendingDropped } from '@notreclaim/google';
import type { AppDeps } from './app.js';
import { isGoogleConnected } from './auth/google-connection.js';
import { prefetchAccessToken } from './google-writeback.js';
import { deleteEventsBestEffort } from './google-delete-loop.js';

/**
 * Durable pending Google deletes, the server side (google pending-deletes.ts; spec
 * 2026-11-30-pending-google-deletes-design.md). Every route that removes a row whose Google event
 * was not confirmed removed records it HERE, AFTER its own row delete committed — never before: a
 * crash in between must not leave a pending delete for a live row's event (only an orphan event,
 * as before). Reconcile's healthy cycles drain the list.
 */

type Deps = { repos: Pick<AppDeps['repos'], 'users' | 'pendingGoogleDeletes'> };

/** The one log line when pending deletes are dropped unconfirmed (ids only). Also used by reconcile. */
export function logPendingDropped(log: { warn: (fields: Record<string, unknown>, message: string) => void }, userId: string): OnPendingDropped {
  return ({ reason, events }) => {
    try {
      log.warn({ userId, reason, dropped: events.length, events }, 'google: pending event deletes dropped unconfirmed');
    } catch {
      // logging is best effort
    }
  };
}

/**
 * Record refs whose Google delete is not confirmed. Call it only after the rows' delete committed.
 * A user who is not Google-connected records nothing (nothing could ever drain it); a broken
 * grant still records (drained after reconnecting). Never throws: a failure is one warn line
 * listing the ids, and those events are then left as before this list existed.
 */
export async function recordPendingDeletes(
  app: FastifyInstance, deps: Deps, userId: string, refs: readonly PendingDeleteRef[], now: number,
): Promise<void> {
  if (refs.length === 0) return;
  try {
    if (!isGoogleConnected(await deps.repos.users.findById(userId))) return;
    await recordInStore(deps.repos.pendingGoogleDeletes, userId, refs, now, logPendingDropped(app.log, userId));
  } catch (err) {
    try {
      app.log.warn({ err, userId, events: refs.map((r) => `${r.calendarId}/${r.eventId}`) }, 'google: pending event deletes not recorded');
    } catch {
      // logging is best effort
    }
  }
}

/**
 * A replan made without Google (core planDeferred) removed rows that held no event id: record the
 * event an insert under each one's derived id may have left, as speculative, on the user's
 * NotReclaim calendar (none yet → nothing can have been inserted). planDeferred calls this after
 * its lock is released, i.e. after the delete committed. Never throws.
 */
export async function recordRemovedUnsentRows(
  app: FastifyInstance, deps: Deps, userId: string, rowIds: readonly string[], now: number,
): Promise<void> {
  if (rowIds.length === 0) return;
  let calendarId: string | null | undefined;
  try {
    calendarId = (await deps.repos.users.findById(userId))?.autoScheduledCalendarId;
  } catch (err) {
    try { app.log.warn({ err, userId, rows: rowIds.length }, 'google: pending event deletes not recorded'); } catch { /* best effort */ }
    return;
  }
  if (!calendarId) return;
  await recordPendingDeletes(app, deps, userId, rowIds.map((id) => ({ calendarId, eventId: eventIdFor('block', id), speculative: true })), now);
}

/**
 * The immediate attempt for refs just recorded (call it detached, after the lock): the ones Google
 * confirms gone (404/410 included) are forgotten; the rest wait for reconcile's drain. No call at
 * all for a user who is not connected or whose grant is broken, or when no token can be had.
 */
export async function deleteRecordedEvents(
  deps: Deps & Pick<AppDeps, 'google' | 'now'>, userId: string, refs: readonly PendingDeleteRef[],
): Promise<void> {
  if (refs.length === 0) return;
  const user = await deps.repos.users.findById(userId);
  if (!isGoogleConnected(user) || user?.googleAuthBrokenAt != null) return;
  const token = await prefetchAccessToken(deps, userId);
  if ('error' in token) return;
  const done = await deleteEventsBestEffort(deps, token.accessToken, refs);
  const byCalendar = new Map<string, string[]>();
  for (const r of done) byCalendar.set(r.calendarId, [...(byCalendar.get(r.calendarId) ?? []), r.eventId]);
  for (const [calendarId, eventIds] of byCalendar) await deps.repos.pendingGoogleDeletes.removeEvents(userId, calendarId, eventIds);
}
