/**
 * `move_task_on_board`: the Priorities-board drag as a tool. The move is planned on the board as
 * the web renders it (`planBoardMove`, board.ts) and written through the `PATCH /tasks/:id`
 * service — so a move to the backlog ends a running piece under the lock, as the route does — and
 * a move that changes nothing writes nothing, since every PATCH replans.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import * as z from 'zod';
import { NotFoundError, type Settings, type Task, type TaskWithSubtasks } from '@notreclaim/db';
import { BadRequestError } from '../../errors.js';
import { updateTaskSchema } from '../../schemas.js';
import { updateTask, withSpent } from '../../services/tasks.js';
import {
  BOARD_COLUMNS, boardColumns, boardPosition, planBoardMove, type BoardColumn, type BoardMovePatch, type BoardTarget,
} from '../board.js';
import type { ToolContext } from '../context.js';
import { toTaskView, type BlockView, type TaskView } from '../views.js';
import { defineTool } from './define.js';
import { requireSettings, zoneOf } from './read.js';
import { awaitReplan, GOOGLE_NOTE_CLAUSE, googleHint, placementFor, type GoogleHint, type TaskWriteResult } from './tasks.js';

export interface MoveTaskOnBoardInput {
  taskId: string;
  column: BoardColumn;
  position?: number;
  before?: string;
  after?: string;
}

/** The task as the board shows it after a move, with the column it is in and that column's order. */
interface BoardMoveView {
  task: TaskView;
  column: BoardColumn | null;
  order: Array<{ id: string; title: string }>;
}

export type MoveTaskOnBoardResult =
  | (BoardMoveView & { moved: false })
  | (BoardMoveView & { moved: true; placement: TaskWriteResult['placement'] } & GoogleHint);

/**
 * The task's view, column and column order on the board built from `all` (every task of the
 * user). The column is where the board puts the task — recomputed, never the request echoed:
 * equal sortOrders fall back to due-date order, so a task can land past the slot asked for.
 */
async function boardView(
  ctx: ToolContext, settings: Settings, all: TaskWithSubtasks[], taskId: string, blocks: BlockView[],
): Promise<BoardMoveView> {
  const row = all.find((t) => t.id === taskId);
  if (!row) throw new NotFoundError(`Task ${taskId} not found`);
  const [[spent], categories] = await Promise.all([
    withSpent(ctx, ctx.userId, [row]),
    ctx.deps.repos.categories.listByUser(ctx.userId),
  ]);
  const board = boardColumns(all);
  const column = boardPosition(board, taskId)?.column ?? null;
  return {
    task: toTaskView(row, spent!.spentMs, zoneOf(settings), categories, board, blocks[0] ?? null, ctx.deps.now()),
    column,
    order: column === null ? [] : board[column].map((t) => ({ id: t.id, title: t.title })),
  };
}

/**
 * True when every field of `patch` already holds its value on `task`. Between two neighbours with
 * the same sortOrder the midpoint is that sortOrder, so a move among tied tasks can plan a PATCH
 * that changes nothing. Ties should no longer exist — migration 20261217000000 broke the legacy
 * ones (the column's DEFAULT 0) and the task repository keeps every column free of them — so this
 * only guards rows written some other way.
 */
function changesNothing(patch: BoardMovePatch, task: Pick<Task, 'sortOrder' | 'priority' | 'status'>): boolean {
  return patch.sortOrder === task.sortOrder
    && (patch.priority ?? task.priority) === task.priority
    && (patch.status ?? task.status) === task.status;
}

/**
 * Moves a task to `column` — at a 1-based `position` (clamped), or right `before`/`after` another
 * task there; none of them appends — exactly as the same drag on the web board would. A move
 * that would change nothing (the task is already there, or the planned PATCH equals the stored
 * row) writes nothing and never replans (`moved: false`).
 */
export async function moveTaskOnBoardTool(ctx: ToolContext, input: MoveTaskOnBoardInput): Promise<MoveTaskOnBoardResult> {
  const given = [input.position, input.before, input.after].filter((v) => v !== undefined).length;
  if (given > 1) throw new BadRequestError('Give at most one of position, before or after');

  const settings = await requireSettings(ctx);
  const { deps, userId } = ctx;
  const all = await deps.repos.tasks.listByUser(userId);
  const task = all.find((t) => t.id === input.taskId);
  if (!task) throw new NotFoundError(`Task ${input.taskId} not found`);
  const columns = boardColumns(all);
  const target: BoardTarget =
    input.before !== undefined ? { before: input.before }
      : input.after !== undefined ? { after: input.after }
        : { position: input.position ?? columns[input.column].length + 1 };

  const patch = planBoardMove(columns, task, input.column, target);
  if (patch === null || changesNothing(patch, task)) {
    const blocks = await placementFor(ctx, task.id, settings);
    return { ...await boardView(ctx, settings, all, task.id, blocks), moved: false };
  }

  const { replan } = await updateTask(ctx, userId, task.id, updateTaskSchema.parse(patch));
  // Only now, with the write's locked section returned: the replan takes the same lock.
  const replanned = await awaitReplan(replan, ctx.replanWaitMs);
  const [after, blocks] = await Promise.all([deps.repos.tasks.listByUser(userId), placementFor(ctx, task.id, settings)]);
  return { ...await boardView(ctx, settings, after, task.id, blocks), moved: true, placement: { replanned, blocks }, ...await googleHint(ctx) };
}

/**
 * Any integer, as zod 3's `.int()` took it: zod 4's `.int()` refuses one beyond ±2^53, but the
 * position is clamped to the column, so a huge one has always meant "the bottom" (or the top).
 * Still typed `integer` in the tool's JSON schema. A non-integer gets zod's own issue for one, with
 * no message of its own, so the wording is zod's (or a wording policy's, see errors.ts).
 */
const anyInteger = z.number()
  .check((ctx) => {
    if (!Number.isInteger(ctx.value)) ctx.issues.push({ code: 'invalid_type', expected: 'int', input: ctx.value });
  })
  .meta({ type: 'integer' });

export function registerBoardTools(server: McpServer, ctx: ToolContext): void {
  defineTool(server, ctx, 'move_task_on_board', {
    title: 'Move a task on the Priorities board',
    description:
      'Move a task on the Priorities board, as dragging it there does: to another priority column (critical, high, medium, ' +
      'low — its priority changes to match), within its column (higher in the column is scheduled first among tasks of the ' +
      'same priority), or to backlog (parked, not scheduled; a piece of it running now ends now). Moving a backlog task to a ' +
      'priority column makes it active again; moving a completed task to a column marks it not done. Give at most one of ' +
      'position (1-based slot in the column; out-of-range values are clamped), before or after (another task in that column); ' +
      'none appends at the bottom. Answers with the task (task.board is where it landed), the column and its order top to ' +
      'bottom, and moved: false when the move would change nothing — task.board shows where it is. ' +
      'After a move, placement: replanned is true when the schedule replanned in time and blocks are ' +
      `where the task is now scheduled; false means the replan is still running — call get_calendar shortly. ${GOOGLE_NOTE_CLAUSE}`,
    inputSchema: {
      taskId: z.string().min(1).describe('The task id (from list_tasks)'),
      column: z.enum(BOARD_COLUMNS as [BoardColumn, ...BoardColumn[]]).describe('critical, high, medium, low or backlog'),
      position: anyInteger.optional().describe('1-based slot in the column after the move (clamped to the column)'),
      before: z.string().min(1).optional().describe('Put the task right above this task (an id in the column)'),
      after: z.string().min(1).optional().describe('Put the task right below this task (an id in the column)'),
    },
    annotations: { destructiveHint: false, idempotentHint: true, openWorldHint: false },
  }, (input) => moveTaskOnBoardTool(ctx, input));
}
