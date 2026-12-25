export { SettingsRequiredError } from './errors.js';
export { MAX_HORIZON_DAYS, MS_PER_DAY, QUARTER_HOUR_MS, horizonEndMs, isValidTimezone, planningHorizonDays, round15 } from './time-windows.js';
export type { SchedulingRepositories } from './assemble.js';
export {
  MAX_TITLE_LENGTH, MAX_CATEGORY_NAME_LENGTH, MAX_TASK_DURATION_MS, MAX_CHUNK_MS, MAX_TASK_PIECES, MIN_DEFAULT_CHUNK_MS,
  MAX_HABIT_PER_PERIOD, MIN_HABIT_CHUNK_MS, MAX_HABIT_CHUNK_MS, MIN_PRIORITY, MAX_PRIORITY,
  MAX_WEEKLY_WINDOWS, MAX_ELIGIBLE_DAYS,
  exceedsMaxPieces, planningChunks, planningPerPeriod,
} from './limits.js';
export { computeDesiredSchedule } from './compute.js';
export type { ComputeHooks } from './compute.js';
export { applyDesiredSchedule, planLocally, isRowScopedDbError, MirrorEventGone, emptyOutcome, sameEventTimes } from './apply.js';
export { planAndApply, planDeferred, MAX_ONLINE_PASSES } from './plan-and-apply.js';
export type { PlanAndApplyArgs, PlanAndApplyResult } from './plan-and-apply.js';
export { isHeldMirrored, isHeldRow, holdingRepos } from './hold.js';
export type { HoldPredicate } from './hold.js';
export type {
  ScheduleMirror, BlocksRepo, ReplanCounts, MirrorSnapshot, MirrorEventState, Exclusive, RowFailure, ApplyOutcome, ApplyCounts,
} from './apply.js';
export { computeSpentMs, coversTaskTime, isDiscardableUnstarted, isFrozenTaskRow, isPinnedRow, wholeSecondsLeft } from './spent.js';
export type { TrackingMode } from './spent.js';
export { exactStartMs, isShortStarted, isStoppable, resumesStopped, shortStartMs, startBlockPatch, stopBlockEndMs, stopPauseFor, stopPauseUntilMs, STOP_PAUSE_LEAD_MS, STOP_PAUSE_MS } from './block-timer.js';
