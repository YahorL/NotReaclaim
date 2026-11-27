/**
 * The Priorities board model for MCP tools. `sortBucket`, `insertionSortOrder` and `taskMovePatch`
 * are ported from the web — `packages/web/src/app/priorities/priorityBucket.ts` and
 * `packages/web/src/app/priorities/boardDnd.ts` — with `dueBy` as the db row's `Date | null` and no
 * Completed column. Keep the two in step: the tests carry the web `boardDnd.test.ts` fixtures, so
 * a tool's move lands exactly where the same drag on the board would.
 */
import type { Task } from '@notreclaim/db';
import { BadRequestError } from '../errors.js';
import { labelToPriority, priorityLabel, type PriorityLabel } from './priority.js';

export type BoardColumn = PriorityLabel | 'backlog';

/** Every board column, in display order. */
export const BOARD_COLUMNS: readonly BoardColumn[] = ['critical', 'high', 'medium', 'low', 'backlog'];

export type BoardColumns = Record<BoardColumn, Task[]>;

/** The PATCH a board move produces: `{sortOrder}`, plus `priority` and/or `status` when they change. */
export interface BoardMovePatch {
  sortOrder: number;
  priority?: number;
  status?: 'pending' | 'backlog';
}

/** Within-bucket display order: user sortOrder, then due date. */
// An undated task sorts last within its sortOrder: its due key is `Infinity`, which is
// greater than every real timestamp.
export function sortBucket<T extends { sortOrder: number; dueBy: Date | null }>(tasks: T[]): T[] {
  const due = (t: T) => (t.dueBy ? t.dueBy.getTime() : Infinity);
  return [...tasks].sort((a, b) => a.sortOrder - b.sortOrder || due(a) - due(b));
}

/** sortOrder for inserting at `index` into a sorted bucket (midpoint of neighbors). */
export function insertionSortOrder(sorted: Array<{ sortOrder: number }>, index: number): number {
  if (sorted.length === 0) return 0;
  const i = Math.max(0, Math.min(index, sorted.length));
  if (i === 0) return sorted[0]!.sortOrder - 1;
  if (i === sorted.length) return sorted[sorted.length - 1]!.sortOrder + 1;
  return (sorted[i - 1]!.sortOrder + sorted[i]!.sortOrder) / 2;
}

/**
 * The PATCH a board move produces. `index` is the insertion index **in the target column as
 * rendered** (still counting the moving task when the column is its own), as on the web.
 */
export function taskMovePatch({ taskId, task, to, index, columnTasks }: {
  taskId: string;
  task: Pick<Task, 'priority' | 'status'>;
  to: BoardColumn;
  index: number;
  columnTasks: Pick<Task, 'id' | 'sortOrder'>[];
}): BoardMovePatch {
  const sourceIndex = columnTasks.findIndex((x) => x.id === taskId);
  const adjustedIndex = sourceIndex !== -1 && sourceIndex < index ? index - 1 : index;
  const neighbors = columnTasks.filter((x) => x.id !== taskId);
  const sortOrder = insertionSortOrder(neighbors, adjustedIndex);

  if (to === 'backlog') return { status: 'backlog', sortOrder };

  const targetBucket = to;
  const patch: BoardMovePatch = { sortOrder };
  if (priorityLabel(task.priority) !== targetBucket) patch.priority = labelToPriority(targetBucket);
  if (task.status === 'backlog' || task.status === 'completed') patch.status = 'pending';
  return patch;
}

/** The board as the web shows it: active tasks by priority bucket, backlog tasks by status. */
export function boardColumns(tasks: Task[]): BoardColumns {
  const columns: BoardColumns = { critical: [], high: [], medium: [], low: [], backlog: [] };
  for (const t of tasks) {
    if (t.status === 'pending' || t.status === 'scheduled') columns[priorityLabel(t.priority)].push(t);
    else if (t.status === 'backlog') columns.backlog.push(t);
  }
  for (const key of BOARD_COLUMNS) columns[key] = sortBucket(columns[key]);
  return columns;
}

/** Where a task sits on the board (1-based position), or null when it is on no column. */
export function boardPosition(columns: BoardColumns, taskId: string): { column: BoardColumn; position: number } | null {
  for (const column of BOARD_COLUMNS) {
    const i = columns[column].findIndex((t) => t.id === taskId);
    if (i !== -1) return { column, position: i + 1 };
  }
  return null;
}

/** Where in the target column a move lands: a 1-based slot, or next to another task there. */
export type BoardTarget = { position: number } | { before: string } | { after: string };

/**
 * The PATCH that moves `task` to `target` in column `to`, or null when it already sits there.
 * `position` is the 1-based slot after the move, clamped to `[1, n+1]` where `n` counts the
 * column without the moving task; `before`/`after` must name another task in `to`. An archived
 * task cannot move; a completed one is on no column and is reactivated like a backlog task.
 */
export function planBoardMove(columns: BoardColumns, task: Task, to: BoardColumn, target: BoardTarget): BoardMovePatch | null {
  if (task.status === 'archived') throw new BadRequestError(`Task ${task.id} is archived and cannot be moved on the board`);

  const columnTasks = columns[to];
  const neighbors = columnTasks.filter((t) => t.id !== task.id);
  let slot: number;
  if ('position' in target) {
    slot = Math.max(1, Math.min(target.position, neighbors.length + 1)) - 1;
  } else {
    const anchor = 'before' in target ? target.before : target.after;
    const i = neighbors.findIndex((t) => t.id === anchor);
    if (i === -1) throw new BadRequestError(`"${anchor}" is not another task in the ${to} column`);
    slot = 'before' in target ? i : i + 1;
  }

  const sourceIndex = columnTasks.findIndex((t) => t.id === task.id);
  if (sourceIndex === slot) return null;
  // taskMovePatch takes the index in the column as rendered, i.e. still counting the mover.
  const index = sourceIndex !== -1 && slot > sourceIndex ? slot + 1 : slot;
  return taskMovePatch({ taskId: task.id, task, to, index, columnTasks });
}
