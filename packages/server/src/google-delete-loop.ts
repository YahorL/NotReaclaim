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
 * Delete each event, best effort: 404/410 = done; an answer about that one event is noted and
 * the loop goes on; an answer that Google cannot take more stops it. One warn line at the end
 * when anything is left, listing every `calendarId/eventId` left behind (ids only — no token,
 * title or address) so the owner can remove them by hand. Never throws.
 */
export async function deleteEventsBestEffort(
  app: FastifyInstance,
  deps: Pick<AppDeps, 'google'>,
  accessToken: string,
  refs: readonly EventRef[],
  warn: { fields: Record<string, unknown>; message: string },
): Promise<void> {
  const left: string[] = [];
  let lastError: unknown;
  for (const [i, ref] of refs.entries()) {
    try {
      await deps.google.client.deleteEvent(accessToken, ref.calendarId, ref.eventId);
    } catch (err) {
      if (err instanceof GoogleApiError && (err.status === 404 || err.status === 410)) continue;
      lastError = err;
      if (stopsTheLoop(err)) {
        left.push(...refs.slice(i).map((r) => `${r.calendarId}/${r.eventId}`));
        break;
      }
      left.push(`${ref.calendarId}/${ref.eventId}`);
    }
  }
  if (left.length > 0) logLeft(app, lastError, left, warn);
}

/** The one warn line for events left behind (also used when no token could be had). */
export function logLeft(app: FastifyInstance, err: unknown, left: readonly string[], warn: { fields: Record<string, unknown>; message: string }): void {
  try {
    app.log.warn({ err, ...warn.fields, left: left.length, remaining: [...left] }, warn.message);
  } catch {
    // logging is best effort
  }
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
