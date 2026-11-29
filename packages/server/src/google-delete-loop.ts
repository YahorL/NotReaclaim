import type { FastifyInstance } from 'fastify';
import { GoogleApiError, GoogleTimeoutError, isGoogleUsageLimit } from '@notreclaim/google';
import type { AppDeps } from './app.js';

/** One Google event to remove: `calendarId/eventId` is all that is ever logged about it. */
export interface EventRef { calendarId: string; eventId: string }

/**
 * An answer that says Google (or the token) cannot take more calls now — a timeout, no answer at
 * all, 401, 429, a 403 usage limit, any 5xx — so the loop stops. Any other 4xx is about that one
 * event: the loop keeps going. (404/410 are "already gone" and never reach this.)
 */
function stopsTheLoop(err: unknown): boolean {
  if (!(err instanceof GoogleApiError) || err instanceof GoogleTimeoutError) return true;
  return err.status === 401 || err.status === 429 || err.status >= 500 || isGoogleUsageLimit(err);
}

/**
 * Delete each event, best effort: 404/410 = done; an answer about that one event is skipped and
 * the loop goes on; an answer that Google cannot take more stops it. Returns the refs confirmed
 * gone. Nothing is logged: every ref was recorded as a pending delete first (pending-deletes.ts),
 * so what is left is retried by reconcile's drain. Never throws.
 */
export async function deleteEventsBestEffort(
  deps: Pick<AppDeps, 'google'>,
  accessToken: string,
  refs: readonly EventRef[],
): Promise<EventRef[]> {
  const done: EventRef[] = [];
  for (const ref of refs) {
    try {
      await deps.google.client.deleteEvent(accessToken, ref.calendarId, ref.eventId);
      done.push(ref);
    } catch (err) {
      if (err instanceof GoogleApiError && (err.status === 404 || err.status === 410)) { done.push(ref); continue; }
      if (stopsTheLoop(err)) break;
    }
  }
  return done;
}

/**
 * Run a Google clean-up DETACHED from the request: the caller answers, announces and replans
 * without waiting (each Google call can take up to the 15 s timeout). Call it only after the
 * user lock is released and the database writes it follows have committed. Never rejects: an
 * error is caught and logged at warn; a process cut off mid-way (shutdown) leaves the rest, the
 * same as a failure.
 */
export function runDetached(app: FastifyInstance, onError: { fields: Record<string, unknown>; message: string }, work: () => Promise<void>): void {
  void (async () => {
    try {
      await work();
    } catch (err) {
      try { app.log.warn({ err, ...onError.fields }, onError.message); } catch { /* best effort */ }
    }
  })();
}
