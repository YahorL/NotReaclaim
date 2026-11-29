import { GoogleGrantRevokedError, isGoogleUnusable } from '@notreclaim/google';
import type { ServerEvent } from './events.js';
import { describeError } from './replan-router.js';

/**
 * Whether each user's Google Calendar can be used right now, in memory (one server process).
 *
 * When a replan finds Google unusable (owner decision 2026-11-28: plan without it, catch up when
 * it is back) the user is BACKED OFF for `backoffMs`: edits and the block-end wake-up then plan
 * without Google at once, instead of each waiting up to a token refresh and a listing timeout
 * (15 s each). The poller ignores the back-off — its inbound sync is the probe: a sync that works
 * only LIFTS it (allowRetry), so that poll's replan tries Google again. "Reachable again" is declared
 * only by a replan that actually used Google (markUsable): a sync that works while the NotReclaim
 * calendar still fails must not flip the state on every poll (Review B, 2026-11-29).
 *
 * `onChange` is called on transitions only (unreachable → reachable and back), never per cycle:
 * one log line and one status event each way. A broken connection (revoked grant) is not an
 * outage: it is never marked here (forget drops any earlier state silently).
 */
export interface GoogleReachability {
  /** Within the back-off window: plan without Google, do not try it. */
  isBackedOff(userId: string, now: number): boolean;
  /** Google could not be used for this user (now): start (or extend) the back-off. */
  markUnusable(userId: string, now: number, cause?: unknown): void;
  /** Google was used successfully for this user: reachable again (a transition, if it was not). */
  markUsable(userId: string): void;
  /** Lift the back-off (the next replan tries Google) without declaring Google reachable. Silent. */
  allowRetry(userId: string): void;
  /** Drop the user's state without a transition (e.g. the connection turned out to be broken). */
  forget(userId: string): void;
  /** Since when Google has been unusable for this user (ms), or null when it is usable. */
  unreachableSince(userId: string): number | null;
}

/** The default back-off: about two minutes. */
export const GOOGLE_BACKOFF_MS = 2 * 60_000;

/** While Google stays unusable for a user, it is reported again at most this often (onStill). */
export const STILL_UNUSABLE_REPORT_MS = 60 * 60_000;

export function createGoogleReachability(opts: {
  backoffMs?: number;
  onChange?: (userId: string, unreachable: boolean, cause: unknown) => void;
  /**
   * Google is STILL unusable for the user (no transition), reported at most once per
   * STILL_UNUSABLE_REPORT_MS while the state lasts — so a lasting failure that is not a passing
   * outage (a rejected client, a persistent 401) stays visible in the log (Review A, 2026-11-29).
   */
  onStill?: (userId: string, cause: unknown, since: number) => void;
} = {}): GoogleReachability {
  const backoffMs = opts.backoffMs ?? GOOGLE_BACKOFF_MS;
  const state = new Map<string, { since: number; until: number; reported: number }>();
  const notify = (userId: string, unreachable: boolean, cause: unknown) => {
    try {
      opts.onChange?.(userId, unreachable, cause);
    } catch {
      // reporting is best effort
    }
  };
  return {
    isBackedOff: (userId, now) => (state.get(userId)?.until ?? -Infinity) > now,
    markUnusable(userId, now, cause) {
      const current = state.get(userId);
      if (!current) {
        state.set(userId, { since: now, until: now + backoffMs, reported: now });
        notify(userId, true, cause);
        return;
      }
      current.until = now + backoffMs;
      if (now - current.reported >= STILL_UNUSABLE_REPORT_MS) {
        current.reported = now;
        try {
          opts.onStill?.(userId, cause, current.since);
        } catch {
          // reporting is best effort
        }
      }
    },
    markUsable(userId) {
      if (state.delete(userId)) notify(userId, false, undefined);
    },
    allowRetry(userId) {
      const current = state.get(userId);
      if (current) current.until = 0;
    },
    forget(userId) {
      state.delete(userId);
    },
    unreachableSince: (userId) => state.get(userId)?.since ?? null,
  };
}

/** The log surface the wiring writes to (the app's logger). */
export interface ReachabilityLog {
  warn: (fields: Record<string, unknown>, message: string) => void;
  info: (fields: Record<string, unknown>, message: string) => void;
  error: (err: unknown) => void;
}

/**
 * The server's reachability wiring (server.ts), separate so it is tested: one reachability whose
 * transitions log once each way and announce `google.status { unreachable }`, plus the poll's sync
 * hooks and reconcile's onUnusable.
 * - onSyncOk: the sync worked — lift the back-off so this poll's replan tries Google (no transition).
 * - onSyncFailed: Google unusable → start the back-off; a revoked grant → nothing (the token service
 *   already flagged the connection broken); anything else → logged as an error.
 */
export function createReachabilityWiring(deps: {
  log: ReachabilityLog;
  emit: (event: ServerEvent) => void;
  /**
   * The event bus's subscribe: a `google.status { broken }` event — the grant broke (token
   * service) or a re-link healed it (link callback) — drops the user's state silently, so a broken
   * user (no longer polled) keeps no stale "unreachable since" for the quiet note, and the next
   * replan after a re-link does not log a misleading "answers again" (re-review, 2026-11-29).
   */
  subscribe?: (listener: (event: ServerEvent) => void) => unknown;
  backoffMs?: number;
}) {
  const reachability = createGoogleReachability({
    backoffMs: deps.backoffMs,
    onChange: (userId, unreachable, cause) => {
      if (unreachable) {
        deps.log.warn({ userId, ...(cause != null ? { cause: describeError(cause) } : {}) },
          'Google Calendar cannot be used: planning without it; changes will sync when it answers again');
      } else {
        deps.log.info({ userId }, 'Google Calendar answers again: changes made meanwhile are being sent');
      }
      deps.emit({ type: 'google.status', userId, unreachable });
    },
    onStill: (userId, cause, since) => deps.log.warn(
      { userId, since: new Date(since).toISOString(), ...(cause != null ? { cause: describeError(cause) } : {}) },
      'Google Calendar still cannot be used: still planning without it',
    ),
  });
  deps.subscribe?.((event) => {
    if (event.type === 'google.status' && 'broken' in event) reachability.forget(event.userId);
  });
  return {
    reachability,
    onSyncOk: (userId: string) => reachability.allowRetry(userId),
    onSyncFailed: (userId: string, err: unknown, now: number) => {
      if (err instanceof GoogleGrantRevokedError) return;
      if (isGoogleUnusable(err)) reachability.markUnusable(userId, now, err);
      else deps.log.error(err);
    },
    onUnusable: (userId: string, now: number, cause: unknown) => reachability.markUnusable(userId, now, cause),
  };
}
