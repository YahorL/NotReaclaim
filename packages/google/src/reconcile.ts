import type { UserRepository } from '@notreclaim/db';
import {
  computeDesiredSchedule,
  applyDesiredSchedule,
  horizonEndMs,
  MirrorEventGone,
  SettingsRequiredError,
  type BlocksRepo,
  type Exclusive,
  type RowFailure,
  type ReplanCounts,
  type ScheduleMirror,
  type SchedulingRepositories,
} from '@notreclaim/core';
import type { GoogleClient } from './client.js';
import type { AccessTokenProvider } from './sync.js';
import { ensureAutoScheduledCalendar } from './ensure-calendar.js';
import { detectDrift } from './detect-drift.js';
import { toGoogleEventWrite } from './writeback.js';
import { GoogleApiError, GoogleTimeoutError } from './errors.js';
import { eventIdFor } from './event-ids.js';
import { insertOrAdopt } from './insert-or-adopt.js';

/**
 * A Google error that belongs to the one event being written, so apply may skip that row and
 * carry on (on top of the row-scoped DB errors core already knows): Google ANSWERED, about
 * this event — any 4xx/5xx GoogleApiError except a 401 and a timeout.
 * - 429, 5xx and 403 usage limits count as answers too: the row is retried next cycle either
 *   way, and isolating them is the long-standing rule for first inserts (a rate-limited insert must
 *   not abort a first link's mass attach). But they may be Google-wide, so they are also
 *   transient (isTransientGoogleError): three in a row open apply's circuit (no further
 *   Google call in that apply; it still finishes).
 * - A 401 says the access token itself was rejected, so every later call would fail too.
 * - A timeout, a network failure (`fetch failed` surfaces as a plain TypeError), any auth
 *   error and anything unknown are not answers at all: they abort the apply, so a Google that
 *   is unreachable is not called again row after row while the user's lock is held.
 */
function isRowScopedGoogleError(err: unknown): boolean {
  return err instanceof GoogleApiError && !(err instanceof GoogleTimeoutError) && err.status !== 401;
}

/**
 * A row-scoped Google answer that may say Google itself is struggling: 429, 5xx, or a 403 usage
 * limit. Each takes up to the client's 15 s timeout and a 5xx write may even have been applied,
 * so apply stops calling Google after three in a row (any successful call resets the run).
 */
function isTransientGoogleError(err: unknown): boolean {
  return err instanceof GoogleApiError && (err.status === 429 || err.status >= 500 || isUsageLimit(err));
}

/**
 * Google's documented 403 usage limits (domain "usageLimits"): the two rate limits ("use
 * exponential backoff") and `quotaExceeded`, an anti-abuse limit that can last longer — a later
 * cycle retries all three either way. A listed reason counts even without its domain. Every
 * other 403 (`forbiddenForNonOrganizer`, an unknown or unparsed reason) is a real refusal of
 * that one event: isolated, but not transient.
 */
const USAGE_LIMIT_REASONS: ReadonlySet<string> = new Set(['rateLimitExceeded', 'userRateLimitExceeded', 'quotaExceeded']);
function isUsageLimit(err: GoogleApiError): boolean {
  return err.status === 403 && (err.domain === 'usageLimits' || (err.reason != null && USAGE_LIMIT_REASONS.has(err.reason)));
}

export interface ReconcileDeps {
  client: GoogleClient;
  tokens: AccessTokenProvider;
  users: Pick<UserRepository, 'findById' | 'update'>;
  scheduledBlocks: BlocksRepo;
  schedulingRepos: SchedulingRepositories;
  /**
   * Runs the compute + apply phase as one critical section (the server passes its per-user
   * lock, shared with the block routes). Token refresh, the calendar check and drift
   * detection stay outside it. Default: no lock.
   */
  exclusive?: Exclusive;
  /** Told about every row apply skips (see ApplyScheduleOptions.onRowFailure), for logging. */
  onRowFailure?: (failure: RowFailure) => void;
  /** Told when the stored time zone is invalid and UTC was planned instead (see ComputeHooks). */
  onTimezoneFallback?: (storedTimezone: string) => void;
}

/** Same counts as a local replan; `pinned`/`removed` here are detectDrift's pulls from Google. */
export type ReconcileResult = ReplanCounts;

/** Detect drift, recompute the desired schedule, and apply a keyed diff to Google + DB. */
export async function reconcile(deps: ReconcileDeps, userId: string, now: number): Promise<ReconcileResult> {
  const accessToken = await deps.tokens.getAccessToken(userId, now);
  const calendarId = await ensureAutoScheduledCalendar(
    { client: deps.client, users: deps.users },
    userId,
    accessToken,
  );

  // Read here only for drift's listing window; compute and apply use their own read below.
  const driftSettings = await deps.schedulingRepos.settings.getByUserId(userId);
  if (!driftSettings) throw new SettingsRequiredError(userId);

  const { pinned, removed, observed } = await detectDrift(
    { client: deps.client, scheduledBlocks: deps.scheduledBlocks },
    userId,
    calendarId,
    accessToken,
    now,
    horizonEndMs(now, driftSettings.horizonDays),
  );

  // Every insert carries the id derived from its row (eventIdFor; the row is always saved first):
  // repeating an insert whose reply or id write was lost adopts the event it made (409) instead
  // of adding a second one.
  const insert: ScheduleMirror['create'] = async (block, row) => {
    const googleEventId = await insertOrAdopt(deps.client, accessToken, calendarId, eventIdFor('block', row.id), toGoogleEventWrite(block), 'put');
    return { googleEventId, googleCalendarId: calendarId };
  };
  const mirror: ScheduleMirror = {
    create: insert,
    update: async (block, existing) => {
      // A block planned locally before Google was linked has no event yet: create it (apply
      // stores the returned ids) instead of PUTting to `events/null`, which Google 404s.
      if (existing.googleEventId == null) return insert(block, existing);
      try {
        await deps.client.updateEvent(accessToken, calendarId, existing.googleEventId, toGoogleEventWrite(block));
      } catch (err) {
        // The event is gone (the user deleted it, and drift did not see it: outside its window).
        // Only this PUT of an already-mirrored row says so; insertOrAdopt keeps its own 404 rule.
        if (err instanceof GoogleApiError && (err.status === 404 || err.status === 410)) throw new MirrorEventGone(existing.googleEventId, err);
        throw err;
      }
      return undefined;
    },
    delete: async (existing) => {
      if (existing.googleEventId) await deps.client.deleteEvent(accessToken, calendarId, existing.googleEventId);
    },
  };

  // Compute reads the blocks and apply writes from that read (with a Google call before most
  // writes), so both run inside `exclusive`: a block route's write can then never land
  // between them and be overwritten, swept, or pushed stale to Google. They also share ONE
  // settings read taken inside it: the tracking mode decides which rows are frozen, and a
  // PUT /settings landing during drift or the lock wait must not give them different modes.
  const exclusive = deps.exclusive ?? ((fn) => fn());
  const counts = await exclusive(async () => {
    const settings = await deps.schedulingRepos.settings.getByUserId(userId);
    if (!settings) throw new SettingsRequiredError(userId);
    const horizonEnd = horizonEndMs(now, settings.horizonDays);
    const desired = await computeDesiredSchedule(deps.schedulingRepos, userId, now, settings, { onTimezoneFallback: deps.onTimezoneFallback });
    // `observed` is Google's pre-apply state: it lets the pinned pass push exactly the blocks
    // the app moved, once, instead of re-writing every pinned event on every poll cycle.
    return applyDesiredSchedule(deps.scheduledBlocks, userId, desired, {
      now, horizonEnd, requireStartToTrack: settings.requireStartToTrack, requireStartSince: settings.requireStartSince, mirror, mirrorSnapshot: observed, isRowScoped: isRowScopedGoogleError, isTransient: isTransientGoogleError, onRowFailure: deps.onRowFailure,
    });
  });

  // Every apply count (including the per-row failure counts, present only when non-zero) plus
  // drift's pulls from Google.
  return { ...counts, pinned, removed };
}
