/**
 * The task and subtask write tools. Each builds the body the web would send, runs it through the
 * HTTP route's zod schema (validation parity) and calls the shared service, so a tool write
 * behaves exactly like the matching web write: ownership checks, lock, replan and WS events.
 * A task write then waits, bounded, for its replan — only after the service has returned, so
 * never while holding the per-user lock (the replan takes it) — and answers with the task and
 * where it was placed.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import * as z from 'zod';
import { MAX_CHUNK_MS, MAX_TASK_DURATION_MS, MAX_TASK_PIECES, MAX_TITLE_LENGTH } from '@notreclaim/core';
import { NotFoundError, type Settings, type Subtask } from '@notreclaim/db';
import { BadRequestError } from '../../errors.js';
import { createSubtaskSchema, createTaskSchema, updateSubtaskSchema, updateTaskSchema } from '../../schemas.js';
import { createSubtask, deleteSubtask, updateSubtask } from '../../services/subtasks.js';
import { createTask, deleteTask, updateTask } from '../../services/tasks.js';
import type { ToolContext } from '../context.js';
import { labelToPriority, PRIORITY_LABELS, type PriorityLabel } from '../priority.js';
import { parseUserTime, type DateOnly } from '../time.js';
import type { BlockView, TaskView } from '../views.js';
import { defineTool } from './define.js';
import { getTask, requireSettings, upcomingBlocks, zoneOf } from './read.js';

const MINUTE_MS = 60_000;
/** The longest task (and chunk) a tool accepts: one week (10,080 minutes, core MAX_TASK_DURATION_MS). */
export const MAX_DURATION_MINUTES = MAX_TASK_DURATION_MS / MINUTE_MS;

/**
 * Where a task is scheduled after a write: `replanned` is true when the write's replan settled in
 * time, and `blocks` are the task's blocks from now to the planning horizon (false: still running).
 */
export interface Placement {
  replanned: boolean;
  blocks: BlockView[];
}

/** What a task write answers: the task as it is now, and its placement once the replan ran. */
export interface TaskWriteResult extends GoogleHint {
  task: TaskView;
  placement: Placement;
}

/**
 * Said by every tool that changes the schedule while the user's planning is deferred: Google
 * Calendar cannot be used, so the app plans without it and sends the changes once it answers again
 * (spec 2026-11-29-google-unreachable-design.md).
 */
export const GOOGLE_DEFERRED_NOTE =
  "Google Calendar can't be reached right now: this change is saved in NotReclaim and will reach Google Calendar when it's back.";

/** Said instead while the user's Google grant is broken (`googleAuthBrokenAt`): only a reconnect helps. */
export const GOOGLE_BROKEN_NOTE =
  "Google Calendar needs reconnecting in NotReclaim: this change is saved here but won't reach Google Calendar until then.";

/** A write's answer carries `googleNote` while Google lags behind the app; otherwise it has no such field. */
export interface GoogleHint {
  googleNote?: string;
}

/**
 * The hint, read AFTER the write's replan was awaited (that replan is what marks Google unusable,
 * or usable again). A broken grant (the app's red banner) comes first; otherwise the state of the
 * web's quiet note: GET /auth/google/status `unreachableSince` (google-reachability.ts), which a
 * broken grant never sets.
 */
export async function googleHint(ctx: ToolContext): Promise<GoogleHint> {
  const user = await ctx.deps.repos.users.findById(ctx.userId);
  if (user?.googleAuthBrokenAt != null) return { googleNote: GOOGLE_BROKEN_NOTE };
  return ctx.deps.googleReachability?.unreachableSince(ctx.userId) != null ? { googleNote: GOOGLE_DEFERRED_NOTE } : {};
}

export interface SubtaskView {
  id: string;
  taskId: string;
  title: string;
  done: boolean;
}

/**
 * Waits for a write's replan, at most `ms`: true if it settled in time. A replan that takes longer
 * keeps running (the write has succeeded either way). Call it only after the write's locked
 * section has returned: the replan takes the same non-re-entrant lock.
 */
export async function awaitReplan(replan: Promise<void>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), ms); });
  try {
    // afterMutation's promise never rejects; a rejection would still mean "settled".
    return await Promise.race([replan.then(() => true, () => true), timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** The task's blocks from now to the planning horizon — the same query `get_task` lists. */
export function placementFor(ctx: ToolContext, taskId: string, settings?: Settings): Promise<BlockView[]> {
  return upcomingBlocks(ctx, taskId, settings);
}

/**
 * After a write that does not answer with the task: wait (bounded) for its replan, then read the
 * task's placement. Only after the write's locked section has returned (see awaitReplan).
 */
export async function placementAfter(
  ctx: ToolContext, taskId: string, replan: Promise<void>, settings?: Settings,
): Promise<Placement> {
  const replanned = await awaitReplan(replan, ctx.replanWaitMs);
  return { replanned, blocks: await placementFor(ctx, taskId, settings) };
}

/** After the write: wait (bounded) for its replan, then read the task and its placement back. */
async function writeResult(ctx: ToolContext, taskId: string, replan: Promise<void>): Promise<TaskWriteResult> {
  const replanned = await awaitReplan(replan, ctx.replanWaitMs);
  const { task, upcomingBlocks: blocks } = await getTask(ctx, { taskId });
  return { task, placement: { replanned, blocks }, ...await googleHint(ctx) };
}

const minutesToMs = (m: number) => m * MINUTE_MS;

/** An agent time → the `Z` ISO string the route schemas take (`.datetime()` rejects offsets). */
const toIso = (input: string, zone: string, dateOnly: DateOnly) => new Date(parseUserTime(input, zone, dateOnly)).toISOString();

/**
 * A category named by id, or by name (any case), among the caller's own categories; an exact-case
 * name wins over others differing only in case. Unknown → `NotFoundError`.
 */
async function resolveCategory(ctx: ToolContext, ref: string): Promise<string> {
  const categories = await ctx.deps.repos.categories.listByUser(ctx.userId);
  const name = ref.trim();
  const exact = categories.find((c) => c.id === ref) ?? categories.find((c) => c.name === name);
  if (exact) return exact.id;
  const named = categories.filter((c) => c.name.toLowerCase() === name.toLowerCase());
  if (named.length === 1) return named[0]!.id;
  if (named.length > 1) {
    throw new BadRequestError(`Several categories are named "${ref}" (${named.map((c) => c.id).join(', ')}); pass the id`);
  }
  throw new NotFoundError(`Category "${ref}" not found; pass a category name or id the user has`);
}

export interface CreateTaskInput {
  title: string;
  durationMinutes: number;
  priority?: PriorityLabel;
  dueBy?: string;
  notBefore?: string;
  category?: string;
  split?: boolean;
  minChunkMinutes?: number;
  maxChunkMinutes?: number;
}

/**
 * `POST /tasks`, as the new-task modal fills it: priority low unless given, no deadline unless
 * `dueBy`, chunks from the settings defaults unless overridden, and `split: false` stores the task
 * as one chunk the size of the task (min = max = duration; chunk minutes are then ignored).
 */
export async function createTaskTool(ctx: ToolContext, input: CreateTaskInput): Promise<TaskWriteResult> {
  const settings = await requireSettings(ctx);
  const zone = zoneOf(settings);
  const durationMs = minutesToMs(input.durationMinutes);
  const chunks = input.split === false
    ? { minChunkMs: durationMs, maxChunkMs: durationMs }
    : {
      // A default stored above MAX_CHUNK_MS (before the limit) is used as the limit, as the web seeds it.
      minChunkMs: input.minChunkMinutes !== undefined ? minutesToMs(input.minChunkMinutes) : Math.min(settings.defaultMinChunkMs, MAX_CHUNK_MS),
      maxChunkMs: input.maxChunkMinutes !== undefined ? minutesToMs(input.maxChunkMinutes) : Math.min(settings.defaultMaxChunkMs, MAX_CHUNK_MS),
    };
  const body = createTaskSchema.parse({
    title: input.title,
    priority: labelToPriority(input.priority ?? 'low'),
    durationMs,
    ...chunks,
    dueBy: input.dueBy !== undefined ? toIso(input.dueBy, zone, 'endOfDay') : null,
    notBefore: input.notBefore !== undefined ? toIso(input.notBefore, zone, 'startOfDay') : null,
    categoryId: input.category !== undefined ? await resolveCategory(ctx, input.category) : null,
  });
  const { task, replan } = await createTask(ctx, ctx.userId, body);
  return writeResult(ctx, task.id, replan);
}

export interface UpdateTaskInput {
  taskId: string;
  title?: string;
  durationMinutes?: number;
  priority?: PriorityLabel;
  dueBy?: string | null;
  notBefore?: string | null;
  category?: string | null;
  minChunkMinutes?: number;
  maxChunkMinutes?: number;
  status?: 'pending' | 'backlog' | 'completed';
}

/**
 * `PATCH /tasks/:id` with only the fields given (null clears dueBy, notBefore and category). As in
 * the web drawer (`withDuration`, taskForm.ts), a new duration on an unsplit task (min = max =
 * duration) moves both chunks with it, unless the call also sets a chunk size.
 */
export async function updateTaskTool(ctx: ToolContext, input: UpdateTaskInput): Promise<TaskWriteResult> {
  const settings = await requireSettings(ctx);
  const zone = zoneOf(settings);
  const time = (v: string | null, dateOnly: DateOnly) => (v === null ? null : toIso(v, zone, dateOnly));
  let chunks: { minChunkMs?: number; maxChunkMs?: number } = {
    ...(input.minChunkMinutes !== undefined ? { minChunkMs: minutesToMs(input.minChunkMinutes) } : {}),
    ...(input.maxChunkMinutes !== undefined ? { maxChunkMs: minutesToMs(input.maxChunkMinutes) } : {}),
  };
  if (input.durationMinutes !== undefined && input.minChunkMinutes === undefined && input.maxChunkMinutes === undefined) {
    // Read unlocked, as the web drawer does with the row it loaded.
    const stored = await ctx.deps.repos.tasks.findById(ctx.userId, input.taskId);
    if (!stored) throw new NotFoundError(`Task ${input.taskId} not found`);
    if (stored.minChunkMs === stored.durationMs && stored.maxChunkMs === stored.durationMs) {
      const durationMs = minutesToMs(input.durationMinutes);
      chunks = { minChunkMs: durationMs, maxChunkMs: durationMs };
    }
  }
  const body = updateTaskSchema.parse({
    ...(input.title !== undefined ? { title: input.title } : {}),
    ...(input.durationMinutes !== undefined ? { durationMs: minutesToMs(input.durationMinutes) } : {}),
    ...(input.priority !== undefined ? { priority: labelToPriority(input.priority) } : {}),
    ...(input.dueBy !== undefined ? { dueBy: time(input.dueBy, 'endOfDay') } : {}),
    ...(input.notBefore !== undefined ? { notBefore: time(input.notBefore, 'startOfDay') } : {}),
    ...(input.category !== undefined
      ? { categoryId: input.category === null ? null : await resolveCategory(ctx, input.category) }
      : {}),
    ...chunks,
    ...(input.status !== undefined ? { status: input.status } : {}),
  });
  const { replan } = await updateTask(ctx, ctx.userId, input.taskId, body);
  return writeResult(ctx, input.taskId, replan);
}

/** `PATCH /tasks/:id { status: 'completed' }`. */
export async function completeTaskTool(ctx: ToolContext, input: { taskId: string }): Promise<TaskWriteResult> {
  await requireSettings(ctx);
  const { replan } = await updateTask(ctx, ctx.userId, input.taskId, updateTaskSchema.parse({ status: 'completed' }));
  return writeResult(ctx, input.taskId, replan);
}

/** `DELETE /tasks/:id`: its upcoming and in-progress Google events go with it (services/tasks.ts → owner-delete.ts). */
export async function deleteTaskTool(ctx: ToolContext, input: { taskId: string }): Promise<{ deleted: true } & GoogleHint> {
  const { replan } = await deleteTask(ctx, ctx.userId, input.taskId);
  await awaitReplan(replan, ctx.replanWaitMs);
  return { deleted: true, ...await googleHint(ctx) };
}

const toSubtaskView = (s: Subtask): SubtaskView => ({ id: s.id, taskId: s.taskId, title: s.title, done: s.done });

/** `POST /subtasks`: a checklist item; never replans. */
export async function addSubtaskTool(ctx: ToolContext, input: { taskId: string; title: string }): Promise<SubtaskView> {
  return toSubtaskView(await createSubtask(ctx, ctx.userId, createSubtaskSchema.parse(input)));
}

/** `PATCH /subtasks/:id` with a title, done, or both; never replans. */
export async function updateSubtaskTool(
  ctx: ToolContext, input: { subtaskId: string; title?: string; done?: boolean },
): Promise<SubtaskView> {
  if (input.title === undefined && input.done === undefined) throw new BadRequestError('Give a title, done, or both');
  const body = updateSubtaskSchema.parse({
    ...(input.title !== undefined ? { title: input.title } : {}),
    ...(input.done !== undefined ? { done: input.done } : {}),
  });
  return toSubtaskView(await updateSubtask(ctx, ctx.userId, input.subtaskId, body));
}

/** `DELETE /subtasks/:id`; never replans. */
export async function deleteSubtaskTool(ctx: ToolContext, input: { subtaskId: string }): Promise<{ deleted: true }> {
  await deleteSubtask(ctx, ctx.userId, input.subtaskId);
  return { deleted: true };
}

const ADDS = { destructiveHint: false, openWorldHint: false } as const;
const IDEMPOTENT = { destructiveHint: false, idempotentHint: true, openWorldHint: false } as const;
const DESTRUCTIVE = { destructiveHint: true, openWorldHint: false } as const;

/** The one clause each schedule-changing tool's description gives `googleNote`. */
export const GOOGLE_NOTE_CLAUSE = 'googleNote, when present, says why Google Calendar is behind.';
const PLACEMENT_NOTE =
  'Answers with the task and placement: replanned is true when the schedule replanned in time and blocks are where the task ' +
  'is now scheduled (from now to the planning horizon); false means the replan is still running — call get_calendar shortly. ' +
  GOOGLE_NOTE_CLAUSE;
const TIME_NOTE =
  "Times are ISO 8601 (YYYY-MM-DD or YYYY-MM-DDTHH:MM); without an offset they are wall time in the user's timezone.";

// The routes' title limit (core MAX_TITLE_LENGTH), counted after trimming.
const title = z.string().trim().min(1).max(MAX_TITLE_LENGTH, { message: `must be at most ${MAX_TITLE_LENGTH} characters` });
const minutes = (what: string) =>
  z.number().int().min(1).max(MAX_DURATION_MINUTES).describe(`${what} in minutes (1–${MAX_DURATION_MINUTES})`);
const priority = z.enum(PRIORITY_LABELS);
const taskId = z.string().min(1).describe('The task id (from list_tasks)');
const subtaskId = z.string().min(1).describe('The subtask id (from list_tasks or get_task)');

export function registerTaskTools(server: McpServer, ctx: ToolContext): void {
  defineTool(server, ctx, 'create_task', {
    title: 'Create a task',
    description:
      'Add a task; NotReclaim then schedules it into free time. ' +
      'priority defaults to low. No dueBy means no deadline; a date-only dueBy is 23:59 that day, a date-only notBefore 00:00. ' +
      "category is a category name or id. split (default true) lets NotReclaim cut the task into chunks of the user's default sizes " +
      '(or minChunkMinutes–maxChunkMinutes); split: false schedules it in one piece. ' +
      `A split task is cut into at most ${MAX_TASK_PIECES} pieces: durationMinutes divided by the smallest chunk ` +
      "(minChunkMinutes, else the user's default) must be at most " + `${MAX_TASK_PIECES}. ` +
      `${TIME_NOTE} ${PLACEMENT_NOTE}`,
    inputSchema: {
      title: title.describe('What the task is'),
      durationMinutes: minutes('How long the task takes'),
      priority: priority.optional().describe('critical, high, medium or low (default low)'),
      dueBy: z.string().optional().describe('Deadline (omit for none); a date-only value is 23:59 that day'),
      notBefore: z.string().optional().describe('Earliest start; a date-only value is 00:00 that day'),
      category: z.string().optional().describe('A category name or id'),
      split: z.boolean().optional().describe('Allow splitting into chunks (default true); false = one piece'),
      minChunkMinutes: minutes('Smallest chunk').optional(),
      maxChunkMinutes: minutes('Largest chunk').optional(),
    },
    annotations: ADDS,
  }, (input) => createTaskTool(ctx, input));

  defineTool(server, ctx, 'update_task', {
    title: 'Update a task',
    description:
      'Change any of a task\'s fields; only the fields given change, and null clears dueBy, notBefore or category. ' +
      'A new duration on a task scheduled in one piece keeps it in one piece unless a chunk size is also given. ' +
      `A new duration or minChunkMinutes must keep the duration divided by the smallest chunk at most ${MAX_TASK_PIECES}. ` +
      'status: pending (active), backlog (parked, not scheduled) or completed. ' +
      `${TIME_NOTE} ${PLACEMENT_NOTE}`,
    inputSchema: {
      taskId,
      title: title.optional().describe('New title'),
      durationMinutes: minutes('New duration').optional(),
      priority: priority.optional().describe('critical, high, medium or low'),
      dueBy: z.string().nullable().optional().describe('New deadline, or null for none; a date-only value is 23:59 that day'),
      notBefore: z.string().nullable().optional().describe('New earliest start, or null for none; a date-only value is 00:00'),
      category: z.string().nullable().optional().describe('A category name or id, or null for none'),
      minChunkMinutes: minutes('Smallest chunk').optional(),
      maxChunkMinutes: minutes('Largest chunk').optional(),
      status: z.enum(['pending', 'backlog', 'completed']).optional().describe('pending, backlog or completed'),
    },
    annotations: IDEMPOTENT,
  }, (input) => updateTaskTool(ctx, input));

  defineTool(server, ctx, 'complete_task', {
    title: 'Complete a task',
    description: `Mark a task completed; a piece of it running now ends now and the rest of its time is freed. ${PLACEMENT_NOTE}`,
    inputSchema: { taskId },
    annotations: IDEMPOTENT,
  }, (input) => completeTaskTool(ctx, input));

  defineTool(server, ctx, 'delete_task', {
    title: 'Delete a task',
    description: `Delete a task with its subtasks and scheduled blocks. This cannot be undone; to finish a task use complete_task. ${GOOGLE_NOTE_CLAUSE}`,
    inputSchema: { taskId },
    annotations: DESTRUCTIVE,
  }, (input) => deleteTaskTool(ctx, input));

  defineTool(server, ctx, 'add_subtask', {
    title: 'Add a subtask',
    description: "Add a checklist item to a task. Subtasks don't change the schedule.",
    inputSchema: { taskId, title: title.describe('The checklist item') },
    annotations: ADDS,
  }, (input) => addSubtaskTool(ctx, input));

  defineTool(server, ctx, 'update_subtask', {
    title: 'Update a subtask',
    description: 'Rename a checklist item or tick it off (done: true) or back on (done: false); give title, done or both.',
    inputSchema: {
      subtaskId,
      title: title.optional().describe('New text'),
      done: z.boolean().optional().describe('Whether it is done'),
    },
    annotations: IDEMPOTENT,
  }, (input) => updateSubtaskTool(ctx, input));

  defineTool(server, ctx, 'delete_subtask', {
    title: 'Delete a subtask',
    description: 'Delete a checklist item. This cannot be undone.',
    inputSchema: { subtaskId },
    annotations: DESTRUCTIVE,
  }, (input) => deleteSubtaskTool(ctx, input));
}
