/**
 * Input limits: the largest (and smallest) values a client may write. The server's request
 * schemas (packages/server/src/schemas.ts) and the task service refuse anything outside them
 * with a 400; the web forms mirror the ones they have a control for
 * (packages/web/src/app/lib/limits.ts, kept equal by a server test). Each one also keeps its
 * value inside the 32-bit Int column it is stored in, where a larger one was a Prisma 500.
 *
 * A row stored before a limit existed is never rewritten. Planning clamps the two that cost
 * planning time when they are large (`planningPerPeriod`, `planningChunks`); every other one
 * simply keeps working as stored and is refused only when a write sends it again.
 */

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

/** Longest title, in characters: tasks, habits, subtasks and calendar events (and blocks). */
export const MAX_TITLE_LENGTH = 500;
/** Longest category name, in characters. */
export const MAX_CATEGORY_NAME_LENGTH = 100;

/** Longest task: one week (the MCP tools' 10,080 minutes). */
export const MAX_TASK_DURATION_MS = 7 * DAY_MS;
/** Largest chunk size: task min/max chunks and the settings' default chunks. */
export const MAX_CHUNK_MS = 7 * DAY_MS;
/**
 * The most pieces a task may be cut into: `ceil(durationMs / minChunkMs)` at most this. It bounds
 * both cutting modes — the even split makes at most `ceil(duration / max)` pieces, filling short
 * gaps at most `floor(duration / min)` — and so the rows (and Google events) one task can make.
 */
export const MAX_TASK_PIECES = 200;
/** Smallest default min chunk a settings write accepts. */
export const MIN_DEFAULT_CHUNK_MS = 5 * MINUTE_MS;

/** Most occurrences of a habit per week: it is placed at most once a day. */
export const MAX_HABIT_PER_PERIOD = 7;
/** Shortest habit occurrence. */
export const MIN_HABIT_CHUNK_MS = 5 * MINUTE_MS;
/** Longest habit occurrence: one longer never fits a day. */
export const MAX_HABIT_CHUNK_MS = DAY_MS;
/** A habit's priority: 1 (critical) to 4 (low), the four levels tasks use. */
export const MIN_HABIT_PRIORITY = 1;
export const MAX_HABIT_PRIORITY = 4;
/** A task's priority: any value the 32-bit Int column holds (the board shows ≤ 1 as critical, ≥ 4 as low). */
export const MIN_TASK_PRIORITY = -2_147_483_648;
export const MAX_TASK_PRIORITY = 2_147_483_647;

/** Most weekly windows: working hours and a category's hours (four a day). */
export const MAX_WEEKLY_WINDOWS = 28;
/** Most entries in a habit's eligible days (each weekday at most once). */
export const MAX_ELIGIBLE_DAYS = 7;

/** Largest |sortOrder| a task or subtask write accepts. */
export const MAX_SORT_ORDER = 1e9;

/**
 * The weekly target planning uses for a stored `perPeriod`: at most MAX_HABIT_PER_PERIOD. A row
 * saved before the limit keeps its value (GET /habits shows it); planning never placed more than
 * one a day anyway, so this only stops it asking for occurrences that cannot exist.
 */
export function planningPerPeriod(storedPerPeriod: number): number {
  return Math.min(storedPerPeriod, MAX_HABIT_PER_PERIOD);
}

/** True when a task of `durationMs` cut at `minChunkMs` would make more than MAX_TASK_PIECES pieces. */
export function exceedsMaxPieces(durationMs: number, minChunkMs: number): boolean {
  return !(Math.ceil(durationMs / minChunkMs) <= MAX_TASK_PIECES);
}

/** Auto placements' 5-minute clock grid (the scheduler's placement.ts). */
const GRID_MS = 5 * MINUTE_MS;

/**
 * The chunk sizes planning uses for a stored task: as stored, unless they would cut it into more
 * than MAX_TASK_PIECES pieces (a row saved before the limit). Then the min chunk is raised to
 * `durationMs / MAX_TASK_PIECES`, rounded up to the 5-minute grid (unless that would exceed the
 * task, as for a task under 5 minutes), and the max chunk is raised to at least that, so min ≤ max
 * holds and the engine cuts at most MAX_TASK_PIECES pieces in either mode. Derived from the STORED
 * duration, not the time still left: the sizes stay the same as work is done, so pieces already
 * planned keep their keys. The row itself is not rewritten.
 */
export function planningChunks(
  durationMs: number, minChunkMs: number, maxChunkMs: number,
): { minChunkMs: number; maxChunkMs: number } {
  if (!exceedsMaxPieces(durationMs, minChunkMs)) return { minChunkMs, maxChunkMs };
  const floor = Math.ceil(durationMs / MAX_TASK_PIECES);
  const onGrid = Math.ceil(floor / GRID_MS) * GRID_MS;
  const min = onGrid <= durationMs ? onGrid : floor;
  return { minChunkMs: min, maxChunkMs: Math.max(maxChunkMs, min) };
}
