import type { ScheduledBlock, Settings } from '@notreclaim/db';
import {
  applyDesiredSchedule, emptyOutcome, type ApplyCounts, type ApplyOutcome, type ApplyScheduleOptions, type BlocksRepo,
  type Exclusive, type ReplanCounts, type RowFailure,
} from './apply.js';
import { SettingsRequiredError } from './errors.js';
import { computeDesiredSchedule, type ComputeHooks } from './compute.js';
import type { SchedulingRepositories } from './assemble.js';
import { isHeldMirrored, type HoldPredicate } from './hold.js';
import { horizonEndMs, planningHorizonDays } from './time-windows.js';

/**
 * Online passes per replan at most: the first plan, then a re-plan around each new set of rows
 * Google refused to move or remove. Refusals only grow from pass to pass, so this only bounds the
 * Google writes one replan may make while Google keeps refusing new rows.
 */
export const MAX_ONLINE_PASSES = 3;

export interface PlanAndApplyArgs {
  repos: SchedulingRepositories;
  scheduledBlocks: BlocksRepo;
  userId: string;
  now: number;
  /** The settings read inside the caller's locked section (shared by compute and apply). */
  settings: Settings;
  /**
   * The apply's external options (mirror, snapshot, error predicates, reporting). Absent `mirror`:
   * a local plan — one pass, nothing held.
   */
  apply: Pick<ApplyScheduleOptions, 'mirror' | 'mirrorSnapshot' | 'isRowScoped' | 'isTransient' | 'isUnreachable' | 'onRowFailure'>;
  onTimezoneFallback?: ComputeHooks['onTimezoneFallback'];
  /** Google cannot be used this cycle: one DB-only pass holding every row Google shows (deferred). */
  deferred?: boolean;
  /** Rows to hold from the first pass on (remembered refusals; see ReconcileDeps.stuckRows). */
  holdFirst?: ReadonlySet<string>;
}

export interface PlanAndApplyResult {
  counts: ApplyCounts;
  /** Google could not be used for part of this replan: what it skipped waits for a later cycle. */
  googleDeferred: boolean;
  /** Mirrored rows Google refused to move or remove with a definite (not transient) answer. */
  refusedDefinitely: Set<string>;
  /** Rows with no event id removed while Google could not be called (ApplyOutcome.unadoptedLeft). */
  unadoptedLeft: string[];
}

/** Upper bound for "every row": a plain ISO year the database stores as is. */
const END_OF_TIME = new Date('9999-12-31T23:59:59.999Z');

/** Whether any row that has not ended overlaps one of `refused` (as stored now). */
async function overlapsRefused(scheduledBlocks: BlocksRepo, userId: string, now: number, refused: ReadonlySet<string>): Promise<boolean> {
  const live = (await scheduledBlocks.listByUserInRange(userId, new Date(now), END_OF_TIME)).filter((b) => b.endsAt.getTime() > now);
  const stuckRows = live.filter((b) => refused.has(b.id));
  return live.some((b) => !refused.has(b.id) && stuckRows.some((r) => b.startsAt < r.endsAt && r.startsAt < b.endsAt));
}

/** Add one later pass's counts; `failures` false keeps the failure counts of the earlier passes only. */
function addCounts(total: ApplyCounts, next: ApplyCounts, failures: boolean): ApplyCounts {
  const sum = (k: keyof ApplyCounts) => ((total[k] ?? 0) + (next[k] ?? 0)) || undefined;
  const out: ApplyCounts = {
    ...total,
    created: total.created + next.created,
    updated: total.updated + next.updated,
    deleted: total.deleted + next.deleted,
    pinnedSynced: total.pinnedSynced + next.pinnedSynced,
    attached: (total.attached ?? 0) + (next.attached ?? 0),
  };
  // A database refusal is always counted; the external ones only for a pass that called out.
  const db = sum('createFailed');
  if (db) out.createFailed = db;
  if (failures) {
    out.pinnedFailed = total.pinnedFailed + next.pinnedFailed;
    out.attachFailed = (total.attachFailed ?? 0) + (next.attachFailed ?? 0);
    for (const k of ['updateFailed', 'deleteFailed', 'createDeferred', 'updateDeferred'] as const) {
      const v = sum(k);
      if (v) out[k] = v;
    }
  }
  return out;
}

/**
 * Compute the desired schedule and apply it — re-planning, in the SAME locked section, around
 * every block Google still shows where the plan could not move or remove it.
 *
 * - **Deferred** (Google cannot be used this cycle): one pass with no external call at all; every
 *   row Google shows (isHeldMirrored) is held where it is and planned around, so the stored plan
 *   never overlaps one and the next drift finds them exactly as Google shows them (a row moved
 *   in the database alone would be pinned back at its old time). Rows not yet sent are created,
 *   moved and removed in the database.
 * - **Online:** the first pass applies the plan as before (holding `holdFirst`). If Google REFUSED
 *   some rows' moves or removals, they still hold their old ranges and the plan around them is
 *   stale — a block whose move Google accepted may now sit on one ("an accepted move onto a held
 *   range"). The plan is computed again holding them (and every row refused before), and applied
 *   again, with Google: the blocks that landed on a stuck row are moved off it. Up to
 *   MAX_ONLINE_PASSES online passes; past that, or as soon as the circuit opened (Google stopped
 *   answering, or three transient answers in a row), one last DB-only deferred pass.
 *
 * Within one pass the interim rule of applyDesiredSchedule (no new block, and no never-mirrored
 * move, onto a range a refused row holds) still applies: it saves the Google writes of creating a
 * block there only for the next pass to move it.
 */
export async function planAndApply(args: PlanAndApplyArgs): Promise<PlanAndApplyResult> {
  const { repos, scheduledBlocks, userId, now, settings } = args;
  const horizonEnd = horizonEndMs(now, planningHorizonDays(settings.horizonDays));
  const mode = { requireStartToTrack: settings.requireStartToTrack, requireStartSince: settings.requireStartSince };
  const heldMirrored: HoldPredicate = (row: ScheduledBlock) => isHeldMirrored(row, now, mode);

  const pass = async (hold: HoldPredicate | undefined, deferExternal: boolean): Promise<{ counts: ApplyCounts; outcome: ApplyOutcome }> => {
    const desired = await computeDesiredSchedule(repos, userId, now, settings, {
      onTimezoneFallback: args.onTimezoneFallback, ...(hold ? { hold } : {}),
    });
    const outcome = emptyOutcome();
    const counts = await applyDesiredSchedule(scheduledBlocks, userId, desired, {
      now, horizonEnd, ...mode, ...args.apply,
      ...(hold ? { hold } : {}),
      ...(deferExternal ? { deferExternal: true } : {}),
      outcome,
    });
    return { counts, outcome };
  };

  const unadoptedLeft: string[] = [];
  if (args.deferred) {
    const { counts, outcome } = await pass(heldMirrored, true);
    return { counts, googleDeferred: true, refusedDefinitely: new Set(), unadoptedLeft: outcome.unadoptedLeft };
  }

  const stuck = new Set<string>(args.holdFirst ?? []);
  const refusedDefinitely = new Set<string>();
  let { counts: total, outcome } = await pass(stuck.size > 0 ? (row) => stuck.has(row.id) : undefined, false);
  unadoptedLeft.push(...outcome.unadoptedLeft);
  let googleDeferred = false;
  for (let online = 1; args.apply.mirror; online += 1) {
    for (const [id, r] of outcome.refused) if (!r.transient) refusedDefinitely.add(id);
    if (outcome.circuitOpened) {
      // Google stopped answering (or kept failing): no more calls this replan. Hold everything it
      // shows and plan the rest in the database alone.
      const last = await pass(heldMirrored, true);
      total = addCounts(total, last.counts, false);
      unadoptedLeft.push(...last.outcome.unadoptedLeft);
      googleDeferred = true;
      break;
    }
    const fresh = [...outcome.refused.keys()].filter((id) => !stuck.has(id));
    if (fresh.length === 0) break;
    // Re-plan only when it changes something: a block now overlaps a refused row (an accepted
    // move, or a never-mirrored one, landed on its range), or the interim rule held a block back.
    // A refusal that left only an unused slot behind is tried again next cycle instead: no
    // re-plan, no extra Google writes for a one-off refusal.
    const heldBack = (total.createDeferred ?? 0) + (total.updateDeferred ?? 0) > 0;
    if (!heldBack && !(await overlapsRefused(scheduledBlocks, userId, now, new Set(outcome.refused.keys())))) break;
    for (const id of fresh) stuck.add(id);
    if (online >= MAX_ONLINE_PASSES) {
      const last = await pass((row) => stuck.has(row.id) || heldMirrored(row), true);
      total = addCounts(total, last.counts, false);
      unadoptedLeft.push(...last.outcome.unadoptedLeft);
      break;
    }
    const next = await pass((row) => stuck.has(row.id), false);
    total = addCounts(total, next.counts, true);
    outcome = next.outcome;
    unadoptedLeft.push(...outcome.unadoptedLeft);
  }
  return { counts: total, googleDeferred, refusedDefinitely, unadoptedLeft };
}

/**
 * A replan of a Google-connected user made WITHOUT Google (it cannot be used: unreachable, backed
 * off, or the connection is broken): settings read, compute and one deferred pass, all inside
 * `exclusive` (the per-user lock), exactly like planLocally — but every row Google already shows
 * is held where it is (planAndApply, deferred). No external call is made.
 */
export async function planDeferred(
  repos: SchedulingRepositories,
  scheduledBlocks: BlocksRepo,
  userId: string,
  now: number,
  exclusive: Exclusive = (fn) => fn(),
  onRowFailure?: (failure: RowFailure) => void,
  onTimezoneFallback?: ComputeHooks['onTimezoneFallback'],
  /**
   * Told the rows with no event id this plan removed (their derived events are looked for later),
   * after the lock is released — the rows' delete has committed by then. Awaited.
   */
  onUnadoptedLeft?: (rowIds: string[]) => void | Promise<void>,
): Promise<ReplanCounts> {
  const { counts, unadoptedLeft } = await exclusive(async () => {
    const settings = await repos.settings.getByUserId(userId);
    if (!settings) throw new SettingsRequiredError(userId);
    return planAndApply({
      repos, scheduledBlocks, userId, now, settings, apply: { onRowFailure }, onTimezoneFallback, deferred: true,
    });
  });
  if (unadoptedLeft.length > 0) await onUnadoptedLeft?.(unadoptedLeft);
  return { ...counts, pinned: 0, removed: 0, googleDeferred: true };
}
