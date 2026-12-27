import type { RowFailure } from '@notreclaim/core';
import { isGoogleUnusable, type ReconcileResult } from '@notreclaim/google';
import { serialisePerUser } from './replan-queue.js';
import type { GoogleReachability } from './google-reachability.js';

/** One replan path; `report` is told about every row the apply skipped (see makeReplan). */
export type ReplanPath = (userId: string, now: number, report: (failure: RowFailure) => void) => Promise<ReconcileResult>;

export interface ReplanRouterDeps {
  reconcile: ReplanPath;
  planLocally: ReplanPath;
  isConnected: (userId: string) => Promise<boolean>;
  /**
   * A connected user's replan made WITHOUT Google (core planDeferred: rows Google shows are held
   * in place). Used while `reachability` backs the user off; absent → reconcile is always tried.
   */
  planDeferred?: ReplanPath;
  /** Google's usability per user (google-reachability.ts): read for the back-off, updated by each result. */
  reachability?: GoogleReachability;
  /** Clock read when a queued replan starts (see serialisePerUser). Defaults to Date.now. */
  clock?: () => number;
  /** Where a replan that skipped rows is reported (server.ts: the app's warn log). */
  warn?: (fields: Record<string, unknown>, message: string) => void;
}

/** The counts that say a replan skipped rows (each retried next cycle). */
const FAILED_COUNTS = ['createFailed', 'updateFailed', 'deleteFailed', 'attachFailed', 'pinnedFailed'] as const;
/** Blocks not kept this pass because a refused row still holds their range (apply.ts); logged with the failures. */
const DEFERRED_COUNTS = ['createDeferred', 'updateDeferred'] as const;
const MAX_MESSAGE = 300;

/**
 * One log-friendly line: a Prisma known-request error (code `P####`) keeps only its last
 * non-empty line — the rest is an invocation header and a code frame — and all whitespace
 * runs collapse to one space before the cap.
 */
function logMessage(message: unknown, code: unknown): string {
  const full = toText(message);
  const lines = full.split('\n').filter((line) => line.trim() !== '');
  const text = typeof code === 'string' && /^P\d{4}$/.test(code) && lines.length > 1 ? lines[lines.length - 1]! : full;
  const oneLine = text.replace(/\s+/g, ' ').trim();
  return oneLine.length > MAX_MESSAGE ? `${oneLine.slice(0, MAX_MESSAGE)}…` : oneLine;
}

/** Any value as text, never throwing (a null-prototype object has no toString). */
function toText(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return String(value);
  } catch {
    return '[unprintable]';
  }
}

/** The codes Node and its fetch give a connection that failed: DNS, a refused or lost connection, TLS, an answer that is not HTTP. */
const NETWORK_CODE = /^(E(CONN(RESET|REFUSED|ABORTED)|PIPE|TIMEDOUT|NOTFOUND|AI_AGAIN|HOSTUNREACH|NETUNREACH|NETDOWN|PROTO)|(UND_ERR|HPE|ERR_SSL|ERR_TLS|CERT|UNABLE_TO|DEPTH_ZERO|SELF_SIGNED)_[A-Z0-9_]{1,50})$/;

/** The network code in an error's causes (fetch keeps it there, under "fetch failed"): only a known one, never their text. */
function networkCodeOf(error: Error): string | undefined {
  let cause: unknown = error.cause;
  for (let depth = 0; depth < 3 && cause instanceof Error; depth++, cause = cause.cause) {
    const { code } = cause as { code?: unknown };
    if (typeof code === 'string' && NETWORK_CODE.test(code)) return code;
  }
  return undefined;
}

/**
 * What is safe to log of an error: its name, a capped message, and an HTTP status / DB code / network code.
 * No tokens, no bodies beyond that. Total: any thrown value, whatever its shape, is described.
 */
export function describeError(error: unknown): Record<string, unknown> {
  if (!(error instanceof Error)) return { message: logMessage(error, undefined) };
  const { status, code: ownCode } = error as { status?: unknown; code?: unknown };
  const code = typeof ownCode === 'string' ? ownCode : networkCodeOf(error);
  return {
    name: toText(error.name),
    message: logMessage(error.message, code),
    ...(typeof status === 'number' ? { status } : {}),
    ...(code !== undefined ? { code } : {}),
  };
}

/**
 * Re-plan a user's schedule: Google reconcile when connected, else local persist.
 *
 * Serialised per user: every entry point (mutation routes, POST /schedule/replan, the poll)
 * shares this one function, so two replans for the same user never interleave their
 * read-diff-write cycles (duplicate rows / orphaned Google events). See replan-queue.ts.
 *
 * Also the one place every replan passes through, so it is where a replan that skipped rows
 * (isolated per-row failures) is logged: once per replan, with the failed counts and the
 * first error of each kind. The error objects stay here — the returned counts, which the
 * routes send to clients, never carry them.
 */
export function makeReplan(deps: ReplanRouterDeps): (userId: string, now: number) => Promise<ReconcileResult> {
  return serialisePerUser<ReconcileResult>(
    async (userId, now) => {
      const firstPerKind = new Map<RowFailure['kind'], RowFailure>();
      // The same, without the failures that are the outage itself (Google unusable: no answer, a
      // struggling Google, the circuit): a replan that turned deferred partway still reports the
      // real refusals it met before (Review B, 2026-11-29).
      const firstReal = new Map<RowFailure['kind'], RowFailure>();
      const report = (failure: RowFailure) => {
        if (!firstPerKind.has(failure.kind)) firstPerKind.set(failure.kind, failure);
        const outage = failure.kind === 'circuit-open' || isGoogleUnusable(failure.error);
        if (!outage && !firstReal.has(failure.kind)) firstReal.set(failure.kind, failure);
      };
      // Logging is best effort: it must never turn a replan's outcome into another one.
      const warnSkipped = (failed: unknown, deferred?: Record<string, unknown>, listed = firstPerKind) => {
        if (!deps.warn) return;
        try {
          deps.warn({
            userId,
            failed,
            ...(deferred && Object.keys(deferred).length > 0 ? { deferred } : {}),
            failures: [...listed.values()].map(({ kind, blockId, engineKey, error }) => ({
              kind, blockId, engineKey, error: describeError(error),
            })),
          }, 'replan skipped blocks that failed to save (retried next cycle)');
        } catch {
          // a failing logger is not the replan's failure
        }
      };
      let result: ReconcileResult;
      try {
        if (!(await deps.isConnected(userId))) {
          result = await deps.planLocally(userId, now, report);
        } else if (deps.planDeferred && deps.reachability?.isBackedOff(userId, now)) {
          // Google was found unusable a moment ago: do not wait for it again (see the back-off).
          result = await deps.planDeferred(userId, now, report);
        } else {
          result = await deps.reconcile(userId, now, report);
          // A replan that used Google declares it reachable again; one that could not starts the
          // back-off (once: reconcile's onUnusable may already have, with the cause). A broken
          // connection is no outage: any earlier "unreachable" is dropped silently.
          if (result.googleBroken) deps.reachability?.forget(userId);
          else if (result.googleDeferred) deps.reachability?.markUnusable(userId, now);
          else deps.reachability?.markUsable(userId);
        }
      } catch (err) {
        // Rows skipped before a fatal error would otherwise never be logged (the caller logs
        // only the fatal error). No counts exist for a failed run.
        if (firstPerKind.size > 0) warnSkipped('unavailable: the replan failed after skipping these rows');
        throw err;
      }
      const failed = Object.fromEntries(FAILED_COUNTS.flatMap((k) => (result[k] ? [[k, result[k]]] : [])));
      const counts = result as ReconcileResult & Partial<Record<(typeof DEFERRED_COUNTS)[number], number>>;
      const deferred = Object.fromEntries(DEFERRED_COUNTS.flatMap((k) => (counts[k] ? [[k, counts[k]]] : [])));
      if (!result.googleDeferred) {
        if (Object.keys(failed).length > 0) warnSkipped(failed, deferred);
      } else if (firstReal.size > 0) {
        // A plan made (partly) without Google skips its Google writes by design: those are the
        // changes waiting for Google, announced once by the reachability line. Warn only when a
        // real refusal (or a database refusal) was met too — listing those, with the counts.
        // The counts are not split by cause: only those of the kinds a real failure was met in.
        const KIND_COUNT: Partial<Record<RowFailure['kind'], (typeof FAILED_COUNTS)[number]>> = {
          create: 'createFailed', update: 'updateFailed', delete: 'deleteFailed', attach: 'attachFailed', pinned: 'pinnedFailed',
        };
        const realKinds = new Set([...firstReal.keys()].map((k) => KIND_COUNT[k]));
        warnSkipped(Object.fromEntries(Object.entries(failed).filter(([k]) => realKinds.has(k as never))), deferred, firstReal);
      }
      return result;
    },
    { clock: deps.clock },
  );
}
