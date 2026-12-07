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
  let planned = input;
  let result = schedule(planned);
  let reserved = new Set<string>();
  if (input.edgeHeldBack) ({ input: planned, result, reserved } = withTightWeekReserve(input, result));
  if (planned.edgeUnclippedWindows) result = withDatedEdgeFallback(planned, result);
  if (planned.edgeHeldBack) result = withoutEdgeHeldMisses(planned, result, reserved);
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

/**
 * A habit whose occurrence on the partial last day is held back for it (assemble.ts
 * `edgeHeldBack`: the day closed, or open with its after-work time still partly outside the horizon)
 * is not reported missed for one occurrence of that period: the day will offer it one once it opens — before the day was closed, that occurrence was simply placed there and
 * nothing was reported. Placement is untouched (the engine's misses are its LAST attempts, so
 * asking for one fewer would place exactly the same blocks); only the warning changes. When the
 * period's target already reserved that occurrence (tight-week reserve), nothing is dropped twice.
 * If the day opens and cannot take it, it is reported then.
 */
function withoutEdgeHeldMisses(input: AssembledScheduleInput, result: ScheduleResult, reserved: Set<string>): ScheduleResult {
  const held = input.edgeHeldBack!;
  const pinnedIds = new Set(input.pinnedBlocks.map((b) => b.id));
  let changed = false;
  const unscheduled = result.unscheduled.flatMap((u) => {
    const h = held[u.sourceId];
    if (u.sourceType !== 'habit' || !h || reserved.has(u.sourceId)) return [u];
    const habit = input.habits.find((x) => x.id === u.sourceId);
    const period = habit?.periods[h.periodIndex];
    const target = habit?.periodTargets?.[h.periodIndex];
    if (!habit || !period || target === undefined) return [u];
    const placed = result.blocks.filter((b) => b.sourceType === 'habit' && b.sourceId === habit.id && !pinnedIds.has(b.id)
      && b.start >= period.start && b.start < period.end).length;
    if (target - placed < 1) return [u];
    // An OPEN last day (its allowed window is still the habit's, clipped at the horizon end) that
    // already holds the occurrence: the miss is elsewhere, and real.
    const edgeDay = habit.allowedWindows?.find((w) => w.end === input.horizon?.end);
    if (edgeDay && result.blocks.some((b) => b.sourceType === 'habit' && b.sourceId === habit.id
      && b.start >= edgeDay.start && b.start < edgeDay.end)) return [u];
    changed = true;
    const remainingMs = u.remainingMs - habit.chunkMs;
    return remainingMs > 0 ? [{ ...u, remainingMs }] : [];
  });
  return changed ? { ...result, unscheduled } : result;
}

/**
 * Tight-week reserve (habit-polish §1). A habit held back for the closed partial last day
 * (assemble.ts `edgeHeldBack`) whose week needs exactly the days it has left before that day
 * (`tight`) gets an occurrence on every one of them — and when one of those lands in a WORSE slot
 * than its own (outside its preferred window, or outside the schedulable hours for a habit
 * without one: today's afternoon, say), it would take time from other work for a slot the closed
 * day could give it properly. So that habit asks its period for one fewer: the engine places
 * occurrences best slot first, so the one dropped is the worst one; the day gets it once it
 * opens. Only when the plan has such a worse slot that is not on the calendar already; otherwise
 * nothing changes (no extra run).
 */
function withTightWeekReserve(
  input: AssembledScheduleInput,
  result: ScheduleResult,
): { input: AssembledScheduleInput; result: ScheduleResult; reserved: Set<string> } {
  const held = input.edgeHeldBack!;
  const pinnedIds = new Set(input.pinnedBlocks.map((b) => b.id));
  const inside = (b: { start: number; end: number }, ws: { start: number; end: number }[]) => ws.some((w) => b.start >= w.start && b.end <= w.end);
  const reserved = new Set<string>();
  for (const habit of input.habits) {
    const h = held[habit.id];
    if (!h?.tight) continue;
    const period = habit.periods[h.periodIndex];
    if (!period) continue;
    // A preferred window too short for the occurrence can never hold it (the engine falls back to
    // the working hours on every day alike), so it is no yardstick: such a habit is judged like one
    // without a preference.
    const fittable = (habit.preferredWindows ?? []).filter((w) => w.end - w.start >= habit.chunkMs);
    const good = fittable.length > 0 ? fittable : input.workingWindows;
    // An occurrence already on the calendar there (one of its existing slots) is left alone:
    // reserving now would delete it, only to create one on the closed day later. So is one re-placed
    // on the day of one of its rows (stay on its day): the engine settles a row's day before any
    // fresh occurrence, so a lower target would drop a fresh one — maybe a good one — not this one.
    const dayOf = (time: number) => habit.allowedWindows?.find((w) => time >= w.start && time < w.end);
    const rowDays = new Set((habit.existingSlots ?? []).map((x) => dayOf(x.start)));
    rowDays.delete(undefined);
    const onCalendar = (b: { start: number; end: number }) => (habit.existingSlots ?? []).some((x) => x.start === b.start && x.end === b.end)
      || rowDays.has(dayOf(b.start));
    const worse = result.blocks.some((b) => b.sourceType === 'habit' && b.sourceId === habit.id && !pinnedIds.has(b.id)
      && b.start >= period.start && b.start < period.end && !inside(b, good) && !onCalendar(b));
    if (worse) reserved.add(habit.id);
  }
  if (reserved.size === 0) return { input, result, reserved };
  const habits = input.habits.map((habit) => {
    if (!reserved.has(habit.id)) return habit;
    const i = held[habit.id]!.periodIndex;
    return { ...habit, periodTargets: habit.periodTargets!.map((t, k) => (k === i ? Math.max(0, t - 1) : t)) };
  });
  const reserveInput = { ...input, habits };
  return { input: reserveInput, result: schedule(reserveInput), reserved };
}
