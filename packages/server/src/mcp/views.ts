/**
 * The shapes the MCP tools answer with: times as `TimeView` in the user's zone, durations in
 * whole minutes, priorities as labels. Pure: callers pass every row they need.
 */
import type { Category, ScheduledBlock, TaskWithSubtasks } from '@notreclaim/db';
import { boardPosition, type BoardColumn, type BoardColumns } from './board.js';
import { priorityLabel, type PriorityLabel } from './priority.js';
import { formatTime, type TimeView } from './time.js';

const MINUTE_MS = 60_000;

/**
 * A stored task or habit block. `started` = Started (its timer was pressed); `stopped` = ended early,
 * so not being worked on any more even while its end is still some minutes ahead. Present only when
 * true: calendar answers are cut by size (LIST_CHAR_BUDGET), and most blocks are not stopped.
 */
export interface BlockView {
  id: string;
  kind: 'task' | 'habit';
  taskId: string | null;
  habitId: string | null;
  title: string;
  start: TimeView;
  end: TimeView;
  pinned: boolean;
  started: boolean;
  stopped?: true;
}

export interface TaskView {
  id: string;
  title: string;
  priority: PriorityLabel;
  status: TaskWithSubtasks['status'];
  durationMinutes: number;
  spentMinutes: number;
  leftMinutes: number;
  dueBy: TimeView | null;
  notBefore: TimeView | null;
  /**
   * Pause after Stop: the user pressed Stop on this task, and the rest of it is not scheduled
   * before this time (they can resume it by starting it in the app). Null when not paused.
   */
  pausedUntil: TimeView | null;
  category: { id: string; name: string } | null;
  subtasks: Array<{ id: string; title: string; done: boolean }>;
  board: { column: BoardColumn; position: number } | null;
  nextBlock: BlockView | null;
}

const minutes = (ms: number) => Math.round(ms / MINUTE_MS);

export function toBlockView(b: ScheduledBlock, zone: string): BlockView {
  return {
    id: b.id,
    kind: b.taskId != null ? 'task' : 'habit',
    taskId: b.taskId,
    habitId: b.habitId,
    title: b.title,
    start: formatTime(b.startsAt.getTime(), zone),
    end: formatTime(b.endsAt.getTime(), zone),
    pinned: b.pinned,
    started: b.startedAt != null,
    ...(b.stoppedAt != null ? { stopped: true as const } : {}),
  };
}

/**
 * `board` is the user's whole board (`boardColumns` over ALL their tasks), so the position is the
 * one the Priorities page shows; a task on no column (completed, archived) gets `null`.
 */
export function toTaskView(
  task: TaskWithSubtasks,
  spentMs: number,
  zone: string,
  categories: ReadonlyArray<Pick<Category, 'id' | 'name'>>,
  board: BoardColumns,
  nextBlock: BlockView | null,
  now: number,
): TaskView {
  const category = task.categoryId == null ? undefined : categories.find((c) => c.id === task.categoryId);
  return {
    id: task.id,
    title: task.title,
    priority: priorityLabel(task.priority),
    status: task.status,
    durationMinutes: minutes(task.durationMs),
    spentMinutes: minutes(spentMs),
    leftMinutes: Math.max(0, minutes(task.durationMs - spentMs)),
    dueBy: task.dueBy ? formatTime(task.dueBy.getTime(), zone) : null,
    notBefore: task.notBefore ? formatTime(task.notBefore.getTime(), zone) : null,
    pausedUntil: task.pausedUntil && task.pausedUntil.getTime() > now ? formatTime(task.pausedUntil.getTime(), zone) : null,
    category: category ? { id: category.id, name: category.name } : null,
    subtasks: task.subtasks.map((s) => ({ id: s.id, title: s.title, done: s.done })),
    board: boardPosition(board, task.id),
    nextBlock,
  };
}
