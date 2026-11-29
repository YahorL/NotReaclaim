/**
 * Whether each user's Google Calendar can be used right now, in memory (one server process).
 *
 * When a replan finds Google unusable (owner decision 2026-11-28: plan without it, catch up when
 * it is back) the user is BACKED OFF for `backoffMs`: edits and the block-end wake-up then plan
 * without Google at once, instead of each waiting up to a token refresh and a listing timeout
 * (15 s each). The poller ignores the back-off — its inbound sync is the probe: a sync that works
 * clears it, so that poll's replan uses Google again. Any replan that used Google clears it too.
 *
 * `onChange` is called on transitions only (unreachable → reachable and back), never per cycle:
 * one log line and one status event each way.
 */
export interface GoogleReachability {
  /** Within the back-off window: plan without Google, do not try it. */
  isBackedOff(userId: string, now: number): boolean;
  /** Google could not be used for this user (now): start (or extend) the back-off. */
  markUnusable(userId: string, now: number, cause?: unknown): void;
  /** Google was used successfully for this user. */
  markUsable(userId: string): void;
  /** Since when Google has been unusable for this user (ms), or null when it is usable. */
  unreachableSince(userId: string): number | null;
}

/** The default back-off: about two minutes. */
export const GOOGLE_BACKOFF_MS = 2 * 60_000;

export function createGoogleReachability(opts: {
  backoffMs?: number;
  onChange?: (userId: string, unreachable: boolean, cause: unknown) => void;
} = {}): GoogleReachability {
  const backoffMs = opts.backoffMs ?? GOOGLE_BACKOFF_MS;
  const state = new Map<string, { since: number; until: number }>();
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
      state.set(userId, { since: current?.since ?? now, until: now + backoffMs });
      if (!current) notify(userId, true, cause);
    },
    markUsable(userId) {
      if (state.delete(userId)) notify(userId, false, undefined);
    },
    unreachableSince: (userId) => state.get(userId)?.since ?? null,
  };
}
