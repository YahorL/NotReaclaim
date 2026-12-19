/**
 * The server's input limits that a web form has a control for. The web cannot import core, so
 * these are copies of packages/core/src/limits.ts — literal numbers on purpose: a server test
 * (packages/server/test/horizon-cap.test.ts, "web mirrors of core limits") reads this file and
 * keeps every value equal to core's.
 *
 * A value stored before a limit existed is shown as stored: the forms leave it out of their save
 * while it is unchanged and hold it to the limit only once it is edited.
 */

/** Longest title (tasks, habits, subtasks, calendar events), in characters. */
export const MAX_TITLE_LENGTH = 500;
/** Longest category name, in characters. */
export const MAX_CATEGORY_NAME_LENGTH = 100;
/** Longest task: 7 days. */
export const MAX_TASK_DURATION_MS = 604800000;
/** Largest chunk (task min/max, settings defaults): 7 days. */
export const MAX_CHUNK_MS = 604800000;
/** Most pieces a task is cut into: ceil(duration / min chunk). */
export const MAX_TASK_PIECES = 200;
/** Smallest default min chunk in Settings: 5 minutes. */
export const MIN_DEFAULT_CHUNK_MS = 300000;
/** Most habit occurrences per week. */
export const MAX_HABIT_PER_PERIOD = 7;
/** Shortest habit occurrence: 5 minutes. */
export const MIN_HABIT_CHUNK_MS = 300000;
/** Longest habit occurrence: 24 hours. */
export const MAX_HABIT_CHUNK_MS = 86400000;
/** A habit's priority: 1 (critical) to 4 (low). */
export const MIN_HABIT_PRIORITY = 1;
export const MAX_HABIT_PRIORITY = 4;

/** True when a task of `durationMs` cut at `minChunkMs` would make more than MAX_TASK_PIECES pieces. */
export function exceedsMaxPieces(durationMs: number, minChunkMs: number): boolean {
  return !(Math.ceil(durationMs / minChunkMs) <= MAX_TASK_PIECES);
}

export const TITLE_TOO_LONG = `Title must be at most ${MAX_TITLE_LENGTH} characters`;
/** The hint under a title stored before the limit, while it is unchanged (it is not sent). */
export const TITLE_STORED_TOO_LONG = `Longer than ${MAX_TITLE_LENGTH} characters. Shorten it to save a new title.`;

/**
 * A title's length as the server counts it: code points, after trimming (zod 4's string max). The
 * inputs' `maxLength` counts UTF-16 units, so it is stricter for emoji, never looser.
 */
export function titleLength(title: string): number {
  return [...title.trim()].length;
}

/**
 * The error for a title as typed, against the one stored: a stored title over the limit is fine
 * while unchanged (the form leaves it out of its save), an edited one must fit.
 */
export function titleLimitError(title: string, storedTitle?: string): string | undefined {
  if (titleLength(title) <= MAX_TITLE_LENGTH) return undefined;
  return title === storedTitle ? undefined : TITLE_TOO_LONG;
}
