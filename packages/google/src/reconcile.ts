import type { ScheduledBlockRepository, UserRepository } from '@notreclaim/db';
import {
  planAndApply,
  horizonEndMs,
  planningHorizonDays,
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
import { GoogleApiError, GoogleGrantRevokedError, GoogleTimeoutError, SyncTokenExpiredError, isGoogleNoAnswer, isGoogleUnusable, isGoogleUsageLimit } from './errors.js';
import { eventIdFor } from './event-ids.js';
import { insertOrAdopt } from './insert-or-adopt.js';
import { drainPendingDeletes, recordPendingDeletes, type OnPendingDropped, type PendingDeleteStore } from './pending-deletes.js';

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
 * - A timeout or a network failure (GoogleNetworkError: the client wraps `fetch failed`) is no
 *   answer at all: it opens apply's circuit at once (isGoogleNoAnswer, ApplyScheduleOptions.
 *   isUnreachable) — Google is not called again row after row while the user's lock is held —
 *   and the rest of the replan is planned without Google (planAndApply).
 * - Any auth error and anything unknown still abort the apply.
 */
function isRowScopedGoogleError(err: unknown): boolean {
  return err instanceof GoogleApiError && !isGoogleNoAnswer(err) && err.status !== 401;
}

/**
 * A row-scoped Google answer that may say Google itself is struggling: 429, 5xx, or a 403 usage
 * limit. Each takes up to the client's 15 s timeout and a 5xx write may even have been applied,
 * so apply stops calling Google after three in a row (any successful call resets the run).
 */
function isTransientGoogleError(err: unknown): boolean {
  return err instanceof GoogleApiError && (err.status === 429 || err.status >= 500 || isGoogleUsageLimit(err));
}

export interface ReconcileDeps {
  client: GoogleClient;
  tokens: AccessTokenProvider;
  users: Pick<UserRepository, 'findById' | 'update'>;
  scheduledBlocks: BlocksRepo & Pick<ScheduledBlockRepository, 'clearGoogleIdsForCalendar'>;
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
  /** Told once per recovery when the NotReclaim calendar was found deleted in Google (the server warns). */
  onCalendarLost?: (info: { lostCalendarId: string; clearedRows: number }) => void;
  /**
   * The calendars this process created, per user, with when (the reconcile clock). One is never
   * declared lost within CALENDAR_SETTLE_MS of its creation: a brand-new calendar may briefly
   * answer 404, and recovering then would create another and another. In memory (server.ts
   * passes one map); absent → no guard.
   */
  createdCalendars?: Map<string, { calendarId: string; at: number }>;
  /**
   * Rows whose move or removal Google REFUSED with a definite answer (e.g. a 403 about that one
   * event), per user, each with the time until which it is held in place (STUCK_HOLD_MS): a
   * later replan plans around it from its first pass instead of moving its neighbours onto its
   * range and back on every cycle. In memory (server.ts passes one map); absent → no memory.
   */
  stuckRows?: Map<string, Map<string, number>>;
  /**
   * The durable pending Google deletes (pending-deletes.ts): drained on every healthy cycle
   * (outside the lock), and given the derived ids of rows with no event id that a replan removed
   * while Google could not be called. Absent → neither.
   */
  pendingDeletes?: PendingDeleteStore;
  /** Told when pending deletes are dropped unconfirmed (age, bound or a definite refusal), ids only. */
  onPendingDropped?: OnPendingDropped;
  /**
   * Told when the pending-delete store itself failed (a database error): the drain or the
   * recording is skipped for this cycle, the replan goes on (the plan may already be applied).
   */
  onPendingStoreError?: (err: unknown) => void;
  /**
   * Told when Google could not be used for this replan (see isGoogleUnusable) and the plan was
   * made without it, with the cause. Never for a broken connection (revoked grant): that result
   * carries `googleBroken` instead.
   */
  onUnusable?: (cause: unknown) => void;
}

/**
 * The derived event ids of rows with NO stored event id that a replan removed while Google could
 * not be called (ApplyOutcome.unadoptedLeft): an insert under that id may have landed (its answer
 * lost) before the outage, and nothing else would ever remove it. Recorded as speculative pending
 * deletes on the user's NotReclaim calendar — after apply returned, i.e. after the rows' delete
 * committed. No calendar → nothing can have been inserted.
 */
async function recordUnadopted(deps: ReconcileDeps, userId: string, rowIds: string[], calendarId: string | null | undefined, now: number) {
  if (!deps.pendingDeletes || !calendarId || rowIds.length === 0) return;
  await bestEffortStore(deps, () => recordPendingDeletes(
    deps.pendingDeletes!, userId,
    rowIds.map((id) => ({ calendarId, eventId: eventIdFor('block', id), speculative: true })),
    now, deps.onPendingDropped,
  ));
}

/** A pending-delete store call that must never fail the replan (see onPendingStoreError). */
async function bestEffortStore(deps: ReconcileDeps, work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } catch (err) {
    try {
      deps.onPendingStoreError?.(err);
    } catch {
      // reporting is best effort
    }
  }
}

/** How long a row whose move Google refused for good is held in place before it is tried again. */
export const STUCK_HOLD_MS = 30 * 60_000;

/** How long a calendar this process created is never declared lost (see ReconcileDeps.createdCalendars). */
export const CALENDAR_SETTLE_MS = 10 * 60_000;

/**
 * Whether drift's listing failed because the calendar ITSELF is gone. The listing's answer alone
 * cannot say so (a 404 or 410 there is not documented for a deleted calendar; 410 also reaches us
 * as SyncTokenExpiredError), so it is only a candidate, confirmed by a second, cheap, independent
 * call on the calendar resource — which a calendar the user merely hid still answers. Only a
 * confirming 404/410 counts; a timeout, 5xx, 429, 403 (from either call) never does. A revoked
 * grant fails at the token refresh, before any listing.
 */
async function isCalendarGone(deps: ReconcileDeps, accessToken: string, calendarId: string, listingError: unknown): Promise<boolean> {
  const candidate = listingError instanceof SyncTokenExpiredError
    || (listingError instanceof GoogleApiError && !(listingError instanceof GoogleTimeoutError) && listingError.status === 404);
  if (!candidate) return false;
  try {
    return !(await deps.client.calendarExists(accessToken, calendarId));
  } catch {
    return false; // no answer about the calendar: act on nothing (the listing error is thrown)
  }
}

/**
 * Under the user lock, and only while `lostCalendarId` is still the stored calendar (a recovery
 * that already ran is not repeated): clear the Google ids of every row on it — past rows too,
 * their events are gone with it — THEN forget it, so the ensure path creates a new one. In that
 * order: a crash in between leaves the lost id stored, and the next cycle recovers again, while
 * the reverse would leave rows pointing at a calendar drift no longer lists (it would delete
 * them). Rows without ids are skipped by drift and re-sent by apply's attach paths (upcoming
 * engine rows and pinned rows in the horizon); past rows and a running unpinned frozen piece are
 * not re-sent.
 */
async function forgetLostCalendar(deps: ReconcileDeps, exclusive: Exclusive, userId: string, lostCalendarId: string): Promise<void> {
  const clearedRows = await exclusive(async () => {
    const user = await deps.users.findById(userId);
    if (user?.autoScheduledCalendarId !== lostCalendarId) return null;
    const cleared = await deps.scheduledBlocks.clearGoogleIdsForCalendar(userId, lostCalendarId);
    await deps.users.update(userId, { autoScheduledCalendarId: null });
    return cleared;
  });
  if (clearedRows == null) return;
  try {
    deps.onCalendarLost?.({ lostCalendarId, clearedRows });
  } catch {
    // logging is best effort
  }
}

/** Same counts as a local replan; `pinned`/`removed` here are detectDrift's pulls from Google. */
export type ReconcileResult = ReplanCounts;

/**
 * Detect drift, recompute the desired schedule, and apply a keyed diff to Google + DB.
 *
 * Google unusable (owner decision 2026-11-28: "blocks already in Google stay put and new work is
 * planned around them; everything reshuffles when Google is back"): when the connection is known
 * to be broken (no token refresh is even tried until the user reconnects), or the token refresh,
 * the calendar check or drift's listing fails because Google cannot be used (isGoogleUnusable),
 * the replan does not fail: it plans without Google (planAndApply, deferred) and says so
 * (`googleDeferred`). The first cycle Google answers again needs no stored state to catch up:
 * the held rows still match their events, so drift sees only what the user changed in Google,
 * and the normal diff sends the rest (row-derived ids make a lost insert adopted, not doubled).
 */
export async function reconcile(deps: ReconcileDeps, userId: string, now: number): Promise<ReconcileResult> {
  const exclusive = deps.exclusive ?? ((fn) => fn());
  // `cause` null: the connection is broken (revoked grant) — not an outage, so never reported
  // as one (onUnusable); flagged googleBroken instead.
  const deferred = async (cause: unknown, calendarId: string | null | undefined): Promise<ReconcileResult> => {
    if (cause != null) {
      try {
        deps.onUnusable?.(cause);
      } catch {
        // reporting is best effort
      }
    }
    const result = await exclusive(async () => {
      const settings = await deps.schedulingRepos.settings.getByUserId(userId);
      if (!settings) throw new SettingsRequiredError(userId);
      return planAndApply({
        repos: deps.schedulingRepos, scheduledBlocks: deps.scheduledBlocks, userId, now, settings,
        apply: { onRowFailure: deps.onRowFailure }, onTimezoneFallback: deps.onTimezoneFallback, deferred: true,
      });
    });
    await recordUnadopted(deps, userId, result.unadoptedLeft, calendarId, now);
    const counts = result.counts;
    return { ...counts, pinned: 0, removed: 0, googleDeferred: true, ...(cause == null ? { googleBroken: true as const } : {}) };
  };

  // A broken connection (revoked grant) waits for the user to reconnect: no refresh attempt.
  const user = await deps.users.findById(userId);
  if (user?.googleAuthBrokenAt != null) return deferred(null, user.autoScheduledCalendarId);

  let online: Awaited<ReturnType<typeof prepare>>;
  try {
    online = await prepare(deps, userId, now, exclusive);
  } catch (err) {
    if (!isGoogleUnusable(err)) throw err;
    // A revoked grant (the token service has just flagged the connection broken) is no outage.
    // The calendar as stored now (a recovery inside prepare may have cleared it: then nothing).
    const calendarId = (await deps.users.findById(userId))?.autoScheduledCalendarId;
    return deferred(err instanceof GoogleGrantRevokedError ? null : err, calendarId);
  }
  return applyOnline(deps, userId, now, exclusive, online);
}

/** Token, calendar and drift: everything before planning that needs Google. */
async function prepare(deps: ReconcileDeps, userId: string, now: number, exclusive: Exclusive) {
  const accessToken = await deps.tokens.getAccessToken(userId, now);
  const ensure = () => ensureAutoScheduledCalendar(
    { client: deps.client, users: deps.users }, userId, accessToken,
    (calendarId) => deps.createdCalendars?.set(userId, { calendarId, at: now }),
  );
  let calendarId = await ensure();

  // Read here only for drift's listing window; compute and apply use their own read below.
  const driftSettings = await deps.schedulingRepos.settings.getByUserId(userId);
  if (!driftSettings) throw new SettingsRequiredError(userId);

  const drift = () => detectDrift(
    { client: deps.client, scheduledBlocks: deps.scheduledBlocks },
    userId,
    calendarId,
    accessToken,
    now,
    horizonEndMs(now, planningHorizonDays(driftSettings.horizonDays)),
  );
  let driftResult: Awaited<ReturnType<typeof detectDrift>>;
  try {
    driftResult = await drift();
  } catch (err) {
    // The NotReclaim calendar itself may have been deleted in Google: recover once, then list
    // the (new) calendar again; any failure of that second listing is thrown as it is.
    const created = deps.createdCalendars?.get(userId);
    const settling = created?.calendarId === calendarId && now - created.at < CALENDAR_SETTLE_MS;
    if (settling || !(await isCalendarGone(deps, accessToken, calendarId, err))) throw err;
    await forgetLostCalendar(deps, exclusive, userId, calendarId);
    calendarId = await ensure();
    driftResult = await drift();
  }
  return { accessToken, calendarId, driftResult };
}

async function applyOnline(
  deps: ReconcileDeps, userId: string, now: number, exclusive: Exclusive,
  { accessToken, calendarId, driftResult }: Awaited<ReturnType<typeof prepare>>,
): Promise<ReconcileResult> {
  const { pinned, removed, observed } = driftResult;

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
    // A row with no stored id whose insert under its derived id may have landed (apply calls this
    // only before removing such a row). The client treats 404/410 as done: usually nothing is there.
    deleteUnmirrored: async (existing) => {
      await deps.client.deleteEvent(accessToken, calendarId, eventIdFor('block', existing.id));
    },
  };

  // Compute reads the blocks and apply writes from that read (with a Google call before most
  // writes), so both run inside `exclusive`: a block route's write can then never land
  // between them and be overwritten, swept, or pushed stale to Google. They also share ONE
  // settings read taken inside it: the tracking mode decides which rows are frozen, and a
  // PUT /settings landing during drift or the lock wait must not give them different modes.
  // Google answers now: delete the events whose rows were removed while it could not be called
  // (pending-deletes.ts; bounded per cycle, oldest first, Google unusable again → keep the rest).
  // Outside the lock: their rows are gone, and nothing else references those ids.
  if (deps.pendingDeletes) {
    const pendingDeletes = deps.pendingDeletes;
    await bestEffortStore(deps, () => drainPendingDeletes({ client: deps.client, pendingDeletes, onPendingDropped: deps.onPendingDropped }, userId, accessToken, now));
  }

  // Rows Google refused for good in an earlier replan, still held (see ReconcileDeps.stuckRows).
  const remembered = deps.stuckRows?.get(userId);
  if (remembered) for (const [id, until] of remembered) if (until <= now) remembered.delete(id);
  const result = await exclusive(async () => {
    const settings = await deps.schedulingRepos.settings.getByUserId(userId);
    if (!settings) throw new SettingsRequiredError(userId);
    // `observed` is Google's pre-apply state: it lets the pinned pass push exactly the blocks
    // the app moved, once, instead of re-writing every pinned event on every poll cycle.
    return planAndApply({
      repos: deps.schedulingRepos, scheduledBlocks: deps.scheduledBlocks, userId, now, settings,
      apply: {
        mirror, mirrorSnapshot: observed, isRowScoped: isRowScopedGoogleError, isTransient: isTransientGoogleError,
        isUnreachable: isGoogleNoAnswer, onRowFailure: deps.onRowFailure,
      },
      onTimezoneFallback: deps.onTimezoneFallback,
      ...(remembered && remembered.size > 0 ? { holdFirst: new Set(remembered.keys()) } : {}),
    });
  });
  await recordUnadopted(deps, userId, result.unadoptedLeft, calendarId, now);
  if (deps.stuckRows && result.refusedDefinitely.size > 0) {
    const memory = deps.stuckRows.get(userId) ?? new Map<string, number>();
    for (const id of result.refusedDefinitely) if (!memory.has(id)) memory.set(id, now + STUCK_HOLD_MS);
    deps.stuckRows.set(userId, memory);
  }

  // Every apply count (including the per-row failure counts, present only when non-zero) plus
  // drift's pulls from Google.
  return { ...result.counts, pinned, removed, ...(result.googleDeferred ? { googleDeferred: true as const } : {}) };
}
