import type { ScheduledBlock } from '@notreclaim/db';
import type { SchedulingRepositories } from './assemble.js';
import { isFrozenTaskRow, type TrackingMode } from './spent.js';

/**
 * HOLDING a row: the plan treats it exactly like a pinned block — busy time the engine plans
 * around, coverage for its task, its habit day consumed — and the apply never moves, sweeps,
 * re-keys or recreates it. Used when Google cannot be told about a change to a row that already
 * has a Google event (Google unreachable, or this row's write refused): the row must stay where
 * Google shows it, or the stored plan would overlap it, and a row moved in the database alone
 * would be pulled back by the next drift (un-pinned: Google always wins) and pinned at its old
 * time. Rows not yet sent need no holding: they move freely in the database.
 *
 * The held view is produced by wrapping the scheduling repositories (holdingRepos): a held row is
 * read as `pinned: true` and carries a private mark, which assemble checks in exactly one place
 * (a held row's `task:<id>:<i>` key index is reserved, like a Started row's, so the task's other
 * pieces never reissue it).
 */
const HELD = Symbol('notreclaim.held');

/** Whether this row object was produced by holdingRepos as a held row. */
export function isHeldRow(row: object): boolean {
  return (row as { [HELD]?: boolean })[HELD] === true;
}

/** Which rows a plan holds in place (see above). */
export type HoldPredicate = (row: ScheduledBlock) => boolean;

/**
 * The rows Google already shows that a plan made WITHOUT Google (deferred) must keep in place: a
 * Google event id, not pinned (pinned rows are held by the plan anyway), never Started (a Started
 * row keeps its own rules), not ended (history is never moved or swept), not a frozen task piece
 * (already held: automatic tracking, begun), not a habit occurrence that has begun (frozen in
 * place by its own rules: never moved, never swept), and belonging to a task or habit.
 */
export function isHeldMirrored(row: ScheduledBlock, now: number, mode: TrackingMode): boolean {
  if (row.googleEventId == null || row.pinned || row.startedAt != null || row.endsAt.getTime() <= now) return false;
  if (row.habitId != null) return row.startsAt.getTime() > now;
  return row.taskId != null && !isFrozenTaskRow(row, now, mode);
}

/** The scheduling repositories with every row `hold` picks read as a held (pinned-like) row. */
export function holdingRepos(repos: SchedulingRepositories, hold: HoldPredicate): SchedulingRepositories {
  return {
    ...repos,
    scheduledBlocks: {
      listByUserInRange: async (userId, start, end) =>
        (await repos.scheduledBlocks.listByUserInRange(userId, start, end))
          .map((row) => (hold(row) ? { ...row, pinned: true, [HELD]: true } : row)),
    },
  };
}
