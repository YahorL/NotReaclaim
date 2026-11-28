import { schedule } from '@notreclaim/scheduler';
import type { ScheduleResult } from '@notreclaim/scheduler';
import type { Settings } from '@notreclaim/db';
import { assembleScheduleInput, type SchedulingRepositories } from './assemble.js';

/** Optional observers of a compute; each is best effort (a hook that throws is ignored). */
export interface ComputeHooks {
  /**
   * Called when the stored `settings.timezone` is not a valid IANA zone and the plan was made in
   * UTC instead (see AssembledScheduleInput.timezoneFallbackFrom), with the stored value. Core
   * does not log; the server warns once per user and zone.
   */
  onTimezoneFallback?: (storedTimezone: string) => void;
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
  const input = await assembleScheduleInput(repos, userId, now, settings);
  if (input.timezoneFallbackFrom != null && hooks.onTimezoneFallback) {
    try {
      hooks.onTimezoneFallback(input.timezoneFallbackFrom);
    } catch {
      // logging is best effort: it must never fail a replan (this runs under the user lock)
    }
  }
  const result = schedule(input);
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
