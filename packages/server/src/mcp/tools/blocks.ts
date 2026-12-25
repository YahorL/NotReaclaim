/**
 * The block tools: how an agent moves a task in time. Each runs the matching `/schedule` route's
 * locked section through the shared block service (services/blocks.ts) — pin is `POST /schedule`,
 * move is a drag commit `PATCH /schedule/:id {startsAt, endsAt, pinned: true}`, unpin is
 * `PATCH /schedule/:id {pinned: false}` with its Unpin fix — but checks more strictly than the
 * routes, on the rows as read under the lock: task blocks only, nothing ending in the past, start
 * before end, no pinning a finished task. Only after the service has returned (the lock released)
 * does a tool wait, bounded, for the replan and read the task's placement back.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import * as z from 'zod';
import { computeSpentMs, coversTaskTime, horizonEndMs, planningHorizonDays, wholeSecondsLeft } from '@notreclaim/core';
import { NotFoundError, type ScheduledBlock, type Settings, type Task } from '@notreclaim/db';
import { BadRequestError } from '../../errors.js';
import { createPinnedBlock, updateBlock, type BlockPatch, type UpdateBlockResult } from '../../services/blocks.js';
import { LEAVES_PLAN } from '../../services/tasks.js';
import type { ToolContext } from '../context.js';
import { formatTime, parseUserTime } from '../time.js';
import { toBlockView, type BlockView } from '../views.js';
import { defineTool } from './define.js';
import { requireSettings, zoneOf } from './read.js';
import { GOOGLE_NOTE_CLAUSE, googleHint, MAX_DURATION_MINUTES, placementAfter, type GoogleHint, type Placement } from './tasks.js';

const MINUTE_MS = 60_000;
/** The shortest block `pin_task` places by default, however little of the task is left. */
const MIN_DEFAULT_PIN_MS = 15 * MINUTE_MS;
/** Every row from the epoch on: Started blocks dragged beyond the horizon still cover time (as in assemble). */
const END_OF_TIME = new Date('9999-12-31T23:59:59.999Z');

/** The block's tool-facing 404: the id an agent holds may be stale after a replan. */
function blockGone(id: string): NotFoundError {
  return new NotFoundError(
    `Block ${id} not found — a replan may have moved or replaced it; call get_calendar for the current blocks`,
  );
}

/** `updateBlock`, with a missing (or another user's) block reported as `blockGone`. */
async function updateBlockById(
  ctx: ToolContext, id: string, patch: (row: ScheduledBlock, now: number) => BlockPatch,
): Promise<{ result: UpdateBlockResult; replan: Promise<void> }> {
  try {
    return await updateBlock(ctx, ctx.userId, id, patch);
  } catch (err) {
    if (err instanceof NotFoundError) throw blockGone(id);
    throw err;
  }
}

/** A backlog, completed or archived task is off the plan (LEAVES_PLAN): nothing is pinned for it. */
function assertPinnable(task: Pick<Task, 'id' | 'status'>): void {
  if (LEAVES_PLAN.has(task.status)) {
    throw new BadRequestError(
      `Task ${task.id} is ${task.status}; only an active task can be pinned — ` +
        'reactivate it first (move_task_on_board to a priority column, or update_task with status pending)',
    );
  }
}

/** A Started block (its timer was pressed) is tracked work: the tools never move or unpin it. */
function startedRefusal(row: ScheduledBlock): BadRequestError {
  return new BadRequestError(`Block ${row.id} was started; a started block is tracked work and stays where it is`);
}

const pastStart = (startMs: number, zone: string, what: string) =>
  new BadRequestError(`start ${formatTime(startMs, zone).iso} is in the past; ${what} at a time from now on`);

export interface PinTaskInput {
  taskId: string;
  start: string;
  durationMinutes?: number;
}

/**
 * `pin_task`'s default length: what planning would still place for the task, counted as core's
 * assemble counts it — the duration, minus spent (computeSpentMs: finished blocks, only Started ones
 * with manual tracking), minus the FULL length of every block of the task that covers its time
 * (coversTaskTime: not ended, and Started, placed by hand, or a running auto piece; beyond the
 * horizon only Started ones). A running Started block is not spent until it ends, so its whole
 * length is subtracted (its elapsed part as well as the part still to come), and a Started block
 * ahead holds the task the same way (assemble's held task): pinning more on top would double-book
 * that time. In whole seconds (wholeSecondsLeft). At least 15 minutes and at most MAX_DURATION_MINUTES (one week); nothing left is a
 * BadRequestError that says why.
 */
async function defaultPinMs(ctx: ToolContext, task: Pick<Task, 'id' | 'durationMs'>, settings: Settings): Promise<number> {
  const now = ctx.deps.now();
  const rows = (await ctx.deps.repos.scheduledBlocks.listByUserInRange(ctx.userId, new Date(0), END_OF_TIME))
    .filter((b) => b.taskId === task.id);
  const spentMs = computeSpentMs(task.id, rows, settings.requireStartToTrack, now);
  const horizonEnd = horizonEndMs(now, planningHorizonDays(settings.horizonDays));
  const coveredMs = rows
    .filter((b) => coversTaskTime(b, now, settings, horizonEnd))
    .reduce((sum, b) => sum + (b.endsAt.getTime() - b.startsAt.getTime()), 0);
  const minutes = (ms: number) => Math.round(ms / MINUTE_MS);
  if (wholeSecondsLeft(task.durationMs - spentMs) <= 0) {
    throw new BadRequestError(
      `Task ${task.id} (${minutes(spentMs)} of ${minutes(task.durationMs)} minutes spent) ` +
        'has no time left — pass durationMinutes explicitly',
    );
  }
  const leftMs = wholeSecondsLeft(task.durationMs - spentMs - coveredMs);
  if (leftMs <= 0) {
    throw new BadRequestError(
      `Task ${task.id}: the ${minutes(task.durationMs - spentMs)} minutes it has left are already running or placed by hand ` +
        '(a started block running or still ahead, or a pinned block) — pass durationMinutes explicitly to add more',
    );
  }
  return Math.min(MAX_DURATION_MINUTES * MINUTE_MS, Math.max(MIN_DEFAULT_PIN_MS, leftMs));
}

/**
 * `POST /schedule`: a block for the task, placed by hand at `start` (a date and time of day).
 * Without `durationMinutes` the block is the rest of the task (defaultPinMs: what planning would
 * still place, at least 15 minutes, at most a week) — on purpose unlike the web drag, which uses the
 * full duration: an agent pinning "the task" means the rest of it. Rejected, on the task as read
 * under the lock: a task off the plan (backlog, completed, archived), and a start before the call
 * arrived.
 */
export async function pinTaskTool(
  ctx: ToolContext, input: PinTaskInput,
): Promise<{ block: BlockView; placement: Placement } & GoogleHint> {
  const settings = await requireSettings(ctx);
  const zone = zoneOf(settings);
  const startMs = parseUserTime(input.start, zone, 'reject');
  let durationMs: number;
  if (input.durationMinutes !== undefined) {
    durationMs = input.durationMinutes * MINUTE_MS;
  } else {
    // Read unlocked, as the web reads the task it shows: the default is the caller's estimate.
    const task = await ctx.deps.repos.tasks.findById(ctx.userId, input.taskId);
    if (!task) throw new NotFoundError(`Task ${input.taskId} not found`);
    assertPinnable(task); // before the time-left message, which would ask for a useless retry
    durationMs = await defaultPinMs(ctx, task, settings);
  }
  // The tool schema already demands ≥ 1 minute; this guards a direct call.
  if (!(durationMs > 0)) throw new BadRequestError('durationMinutes must be at least 1');
  const { block, replan } = await createPinnedBlock(
    ctx, ctx.userId,
    { taskId: input.taskId, startsAt: new Date(startMs), endsAt: new Date(startMs + durationMs) },
    (task, now) => {
      assertPinnable(task);
      if (startMs < now) throw pastStart(startMs, zone, 'pin the task');
    },
  );
  return { block: toBlockView(block, zone), placement: await placementAfter(ctx, input.taskId, replan, settings), ...await googleHint(ctx) };
}

export interface MoveBlockInput {
  blockId: string;
  start: string;
  end?: string;
}

/**
 * A drag commit, `PATCH /schedule/:id {startsAt, endsAt, pinned: true}`: both ends are always
 * sent, `end` defaulting to `start` plus the block's current length (as read under the lock).
 * Only a task block still to come is moved, and only to a time from now on: a block that has
 * begun or was Started is tracked time (moving it would erase, relocate or fabricate spent time),
 * and so is a new start before now (the arrival clock). Rejects end ≤ start too, and a block
 * longer than `pin_task`'s cap (MAX_DURATION_MINUTES, one week).
 */
export async function moveBlockTool(
  ctx: ToolContext, input: MoveBlockInput,
): Promise<{ block: BlockView; placement: Placement } & GoogleHint> {
  const settings = await requireSettings(ctx);
  const zone = zoneOf(settings);
  const startMs = parseUserTime(input.start, zone, 'reject');
  const endMs = input.end !== undefined ? parseUserTime(input.end, zone, 'reject') : undefined;
  // Pure: it runs on the unlocked peek and again, authoritatively, under the lock.
  const { result, replan } = await updateBlockById(ctx, input.blockId, (row, now) => {
    if (row.taskId == null) throw new BadRequestError('Only task blocks can be moved');
    if (row.startedAt != null) throw startedRefusal(row);
    if (row.startsAt.getTime() <= now) {
      throw new BadRequestError(
        `Block ${row.id} has already begun (${formatTime(row.startsAt.getTime(), zone).iso}); its time is tracked and cannot be moved`,
      );
    }
    if (startMs < now) throw pastStart(startMs, zone, 'move the block');
    const end = endMs ?? startMs + (row.endsAt.getTime() - row.startsAt.getTime());
    if (end <= startMs) {
      throw new BadRequestError(`end ${formatTime(end, zone).iso} must be after start ${formatTime(startMs, zone).iso}`);
    }
    if (end - startMs > MAX_DURATION_MINUTES * MINUTE_MS) {
      throw new BadRequestError(`a block can be at most ${MAX_DURATION_MINUTES} minutes (one week) long`);
    }
    // end > start ≥ now: the spec's "end ≤ now" refusal is implied by the past-start one above.
    return { startsAt: new Date(startMs), endsAt: new Date(end), pinned: true };
  });
  // A patch with pinned: true is never an unpin, so the row is always updated, never removed.
  if (result.kind !== 'updated' || result.block.taskId == null) throw new Error('unreachable: a move updates a task block');
  const placement = await placementAfter(ctx, result.block.taskId, replan, settings);
  return { block: toBlockView(result.block, zone), placement, ...await googleHint(ctx) };
}

/**
 * `PATCH /schedule/:id {pinned: false}`: hands the block back to auto-scheduling. A block placed by
 * hand that has not begun is removed (with its Google event) and the replan re-places its time
 * (`mode: 'removed'`) — but while a Started block of the same task runs or lies ahead the task is
 * held (core assemble.ts), so that time is placed only by the replan once that block ends
 * (block-end-wake.ts); any other is unpinned (`mode: 'unpinned'`), and the replan may move it or,
 * with manual tracking (`requireStartToTrack`), clear a begun one that was never Started. Task
 * blocks only; a Started block is rejected (it is the user's tracked work). Unlike the planner's ×
 * (`DELETE /schedule/:id`), no "not here" marker (NotHereSlot) is recorded (owner decision): the
 * planner chooses again and may pick the same slot.
 */
export async function unpinBlockTool(
  ctx: ToolContext, input: { blockId: string },
): Promise<{ mode: 'removed' | 'unpinned'; placement: Placement } & GoogleHint> {
  const settings = await requireSettings(ctx);
  // The row's task, as last evaluated — the locked evaluation runs last. A removed result carries
  // no taskId, so it is kept from the row here (a write of the same value on every evaluation).
  // (An object, not a `let`: TS does not see a callback's assignment and would narrow it to null.)
  const seen: { taskId?: string } = {};
  const { result, replan } = await updateBlockById(ctx, input.blockId, (row) => {
    if (row.taskId == null) throw new BadRequestError('Only task blocks can be unpinned');
    if (row.startedAt != null) throw startedRefusal(row);
    seen.taskId = row.taskId;
    return { pinned: false };
  });
  const { taskId } = seen;
  if (taskId === undefined) throw new Error('unreachable: the patch ran on a task block');
  return {
    mode: result.kind === 'removed' ? 'removed' : 'unpinned',
    placement: await placementAfter(ctx, taskId, replan, settings),
    ...await googleHint(ctx),
  };
}

const ADDS = { destructiveHint: false, openWorldHint: false } as const;
const IDEMPOTENT = { destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;

const PLACEMENT_NOTE =
  'placement: replanned is true when the schedule replanned in time and blocks are where the task is now scheduled ' +
  `(from now to the planning horizon); false means the replan is still running — call get_calendar shortly. ${GOOGLE_NOTE_CLAUSE}`;
const TIME_NOTE =
  "Times are ISO 8601 date-times (YYYY-MM-DDTHH:MM); without an offset they are wall time in the user's timezone.";
const blockId = z.string().min(1).describe('The block id (from get_calendar or get_task)');

export function registerBlockTools(server: McpServer, ctx: ToolContext): void {
  defineTool(server, ctx, 'pin_task', {
    title: 'Pin a task at a time',
    description:
      'Place a block of a task at a fixed time, by hand: NotReclaim keeps a pinned block where it is and schedules the rest of ' +
      'the task around it. Without durationMinutes the block is the time the task has left that is not already running or placed ' +
      'by hand: its duration minus the time spent and minus its started blocks that are running or still ahead and its other ' +
      `pinned blocks (at least 15 minutes, at most ${MAX_DURATION_MINUTES} minutes); when nothing is left that way, pass an explicit ` +
      'durationMinutes. start must not be in the past. Only an active task can be pinned: reactivate ' +
      'a backlog, completed or archived task first (move_task_on_board or update_task). ' +
      `${TIME_NOTE} Answers with the new block and the task's ${PLACEMENT_NOTE}`,
    inputSchema: {
      taskId: z.string().min(1).describe('The task id (from list_tasks)'),
      start: z.string().describe('When the block starts: a date and time of day, e.g. 2026-11-28T14:00'),
      durationMinutes: z.number().int().min(1).max(MAX_DURATION_MINUTES).optional()
        .describe(`Block length in minutes (1–${MAX_DURATION_MINUTES}); default: the time the task has left beyond its spent, started and pinned blocks, at least 15`),
    },
    annotations: ADDS,
  }, (input) => pinTaskTool(ctx, input));

  defineTool(server, ctx, 'move_block', {
    title: 'Move a task block',
    description:
      'Move a scheduled task block to a new time, like dragging it on the planner: the block becomes pinned (placed by hand) and ' +
      'NotReclaim schedules around it. start must not be in the past; end defaults to keeping the block\'s length and must be ' +
      `after start, at most ${MAX_DURATION_MINUTES} minutes (one week) later. ` +
      'Only task blocks still to come can be moved: habit blocks, and blocks that have begun or were started ' +
      '(tracked time), cannot. ' +
      `${TIME_NOTE} Answers with the moved block and the task's ${PLACEMENT_NOTE}`,
    inputSchema: {
      blockId,
      start: z.string().describe('The new start: a date and time of day, e.g. 2026-11-28T14:00'),
      end: z.string().optional().describe('The new end (default: start plus the current length)'),
    },
    annotations: IDEMPOTENT,
  }, (input) => moveBlockTool(ctx, input));

  defineTool(server, ctx, 'unpin_block', {
    title: 'Unpin a task block',
    description:
      'Hand a pinned task block back to auto-scheduling. mode removed: the block was placed by hand and had not begun, so it is ' +
      'gone and NotReclaim schedules that time again (if another block of the task was started and has not ended yet, only once it ' +
      'ends); mode unpinned: the block is unpinned and NotReclaim may move it, or ' +
      '(when the user tracks time only for started blocks) clear it. ' +
      'Unpinning only lets the planner choose again: unlike removing a block with × in the app, it does not mark the slot as ' +
      'unwanted, so the planner may pick the same time again — do not promise the user that time will be avoided. ' +
      'Task blocks only; a started block cannot be unpinned: it is tracked work and stays where it is — to end it, use Stop in the app. ' +
      `Answers with the mode and the task's ${PLACEMENT_NOTE}`,
    inputSchema: { blockId },
    annotations: IDEMPOTENT,
  }, (input) => unpinBlockTool(ctx, input));
}
