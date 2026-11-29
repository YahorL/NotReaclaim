import { schedule } from '@notreclaim/scheduler';
import type { ScheduleResult } from '@notreclaim/scheduler';
import type { Settings } from '@notreclaim/db';
import { assembleScheduleInput, type SchedulingRepositories } from './assemble.js';
import { holdingRepos, type HoldPredicate } from './hold.js';
import type { AssembledScheduleInput } from './assemble.js';

/** Optional observers of a compute; each is best effort (a hook that throws is ignored). */
export interface ComputeHooks {
  /**
   * Called when the stored `settings.timezone` is not a valid IANA zone and the plan was made in
   * UTC instead (see AssembledScheduleInput.timezoneFallbackFrom), with the stored value. Core
   * does not log; the server warns once per user and zone.
   */
  onTimezoneFallback?: (storedTimezone: string) => void;
  /**
   * Rows to plan around as if pinned, without moving them (see hold.ts): set by a plan made
   * while Google cannot be told about a move (deferred), or around rows whose move Google refused.
   */
  hold?: HoldPredicate;
}

/**
 * Assemble inputs from the DB and run the engine to get the desired schedule. A replan passes the
 * `settings` it will also hand to apply (see assembleScheduleInput); otherwise they are read here.
 */
export async function computeDesiredSchedule(
  repos: SchedulingRepositories,
  userId: string,
  now: number,
  settings?: Settings,
  hooks: ComputeHooks = {},
): Promise<ScheduleResult> {
  const input = await assembleScheduleInput(hooks.hold ? holdingRepos(repos, hooks.hold) : repos, userId, now, settings);
  if (input.timezoneFallbackFrom != null && hooks.onTimezoneFallback) {
    try {
      hooks.onTimezoneFallback(input.timezoneFallbackFrom);
    } catch {
      // logging is best effort: it must never fail a replan (this runs under the user lock)
    }
  }
  let result = schedule(input);
  if (input.edgeUnclippedWindows) result = withDatedEdgeFallback(input, result);
  if (input.undatedTaskIds.length === 0) return result;
  // A task with no due date is never "late": there is no date it missed. It simply waits
  // for room, so it must not raise the amber banner or the at-risk ⚠ (both read this list).
  const undated = new Set(input.undatedTaskIds);
  return {
    ...result,
    unscheduled: result.unscheduled.filter(
      (u) => !(u.sourceType === 'task' && undated.has(u.sourceId)),
    ),
  };
}

/**
 * Tasks keep off the horizon's closed partial last day (assemble.ts) so that habits and tasks are
 * placed there together once it opens. That clip must never cost a DATED task time it would
 * otherwise get — on a short horizon the partial day can be the only working day left. So when the
 * clipped plan leaves a dated task short, the plan is made again with EVERY clipped task given the
 * day back (undated ones too), and used if it leaves less dated time unscheduled. Giving it back to
 * all of them lets priority decide exactly as without the clip: were only the dated tasks given
 * the day, a lower-priority dated task could borrow it while it is closed and lose it to a
 * higher-priority undated one the moment it opens (its pieces deleted). Pure and deterministic; a
 * task that ends up with a piece on the day keeps it at the next replans (assemble no longer clips
 * it), so the choice does not flip from poll to poll.
 */
function withDatedEdgeFallback(input: AssembledScheduleInput, clipped: ScheduleResult): ScheduleResult {
  const undated = new Set(input.undatedTaskIds);
  const datedShortMs = (r: ScheduleResult) => r.unscheduled
    .filter((u) => u.sourceType === 'task' && !undated.has(u.sourceId))
    .reduce((sum, u) => sum + u.remainingMs, 0);
  const short = datedShortMs(clipped);
  if (short === 0) return clipped;
  const unclipped = input.edgeUnclippedWindows!;
  const tasks = input.tasks.map((t) => (unclipped[t.id] ? { ...t, allowedWindows: unclipped[t.id] } : t));
  const alternative = schedule({ ...input, tasks });
  return datedShortMs(alternative) < short ? alternative : clipped;
}
