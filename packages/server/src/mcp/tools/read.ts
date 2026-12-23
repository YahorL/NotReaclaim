/**
 * The read tools: how an agent sees the user's tasks and calendar. Reads only — no purge (GET
 * /tasks deletes old completed tasks), no manual-mode discard sweep (GET /schedule deletes
 * un-started past blocks; here they are filtered out instead), no lock, no replan, no events.
 */
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { DateTime } from 'luxon';
import * as z from 'zod';
import { computeDesiredSchedule, horizonEndMs, isDiscardableUnstarted, isValidTimezone, planningHorizonDays, SettingsRequiredError } from '@notreclaim/core';
import { NotFoundError, type CalendarEvent, type ScheduledBlock, type Settings } from '@notreclaim/db';
import { BadRequestError } from '../../errors.js';
import { withSpent } from '../../services/tasks.js';
import { BOARD_COLUMNS, boardColumns } from '../board.js';
import type { ToolContext } from '../context.js';
import { formatTime, parseUserTime, type TimeView } from '../time.js';
import { toBlockView, toTaskView, type BlockView, type TaskView } from '../views.js';
import { defineTool } from './define.js';

/** The most tasks `list_tasks` returns (spec list caps: well under ~150k chars). */
export const TASK_CAP = 200;
/** The most items `get_calendar` returns; a busy 31-day range can hold more. */
export const CALENDAR_ITEM_CAP = 400;
/**
 * The most characters a list's items may serialize to. A count alone cannot bound the size (a
 * task's subtasks are unbounded; 200 tasks with one subtask and a next block measured ~186k), so
 * a list also stops before this budget, well under the spec's ~150k.
 */
export const LIST_CHAR_BUDGET = 100_000;
const DEFAULT_RANGE_DAYS = 7;
const MAX_RANGE_DAYS = 31;
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;

export type TaskListStatus = 'active' | 'backlog' | 'completed' | 'all';

/** A calendar event or blocked time, as `get_calendar` lists it next to the blocks. */
export interface EventView {
  kind: 'event' | 'blocked';
  id: string;
  title: string;
  start: TimeView;
  end: TimeView;
  source: CalendarEvent['source'];
}

export interface UnscheduledView {
  taskId?: string;
  habitId?: string;
  title: string;
  missingMinutes: number;
}

/** The user's settings, or `SettingsRequiredError`: every read tool needs the zone, so it checks this first. */
export async function requireSettings(ctx: ToolContext): Promise<Settings> {
  const settings = await ctx.deps.repos.settings.getByUserId(ctx.userId);
  if (!settings) throw new SettingsRequiredError(ctx.userId);
  return settings;
}

/** The zone times are read and shown in; an invalid stored zone (legacy rows) is UTC, as the planner does. */
export function zoneOf(settings: Settings): string {
  return isValidTimezone(settings.timezone) ? settings.timezone : 'UTC';
}

/** The leading items whose JSON fits LIST_CHAR_BUDGET — always at least one. */
function withinBudget<T>(items: T[]): T[] {
  let size = 0;
  for (let i = 0; i < items.length; i++) {
    size += JSON.stringify(items[i]).length + 1;
    if (size > LIST_CHAR_BUDGET && i > 0) return items.slice(0, i);
  }
  return items;
}

/** Every stored block still to come or running (it ends after `now`) and starting before the horizon end, by start. */
async function upcomingRows(ctx: ToolContext, settings: Settings, now: number): Promise<ScheduledBlock[]> {
  const rows = await ctx.deps.repos.scheduledBlocks.listByUserInRange(
    ctx.userId, new Date(now), new Date(horizonEndMs(now, planningHorizonDays(settings.horizonDays))),
  );
  return [...rows].sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
}

/**
 * The task's stored blocks from now to the planning horizon (a running one included), by start.
 * Pass `settings` when already loaded; otherwise they are read (and required) here.
 */
export async function upcomingBlocks(ctx: ToolContext, taskId: string, settings?: Settings): Promise<BlockView[]> {
  const s = settings ?? await requireSettings(ctx);
  const rows = await upcomingRows(ctx, s, ctx.deps.now());
  return rows.filter((b) => b.taskId === taskId).map((b) => toBlockView(b, zoneOf(s)));
}

const STATUS_FILTER: Record<TaskListStatus, (status: string) => boolean> = {
  active: (s) => s === 'pending' || s === 'scheduled',
  backlog: (s) => s === 'backlog',
  completed: (s) => s === 'completed',
  all: () => true,
};

/**
 * The user's tasks with `status` (default active = pending + scheduled; `all` includes archived),
 * in board order (column by column, top to bottom), then the tasks on no column. At most
 * `limit` (default and ceiling TASK_CAP) and LIST_CHAR_BUDGET; `truncated` says more matched.
 */
export async function listTasks(
  ctx: ToolContext, input: { status?: TaskListStatus; limit?: number },
): Promise<{ tasks: TaskView[]; truncated: boolean }> {
  const settings = await requireSettings(ctx);
  const { deps, userId } = ctx;
  const now = deps.now();
  const all = await deps.repos.tasks.listByUser(userId);
  // The board is built from every task, so positions match the Priorities page whatever is listed.
  const board = boardColumns(all);
  const rank = new Map<string, number>();
  for (const column of BOARD_COLUMNS) for (const t of board[column]) rank.set(t.id, rank.size);
  const keep = STATUS_FILTER[input.status ?? 'active'];
  const listed = all.filter((t) => keep(t.status));
  const matching = [
    ...listed.filter((t) => rank.has(t.id)).sort((a, b) => rank.get(a.id)! - rank.get(b.id)!),
    ...listed.filter((t) => !rank.has(t.id)),
  ];
  const limit = Math.min(Math.max(1, input.limit ?? TASK_CAP), TASK_CAP);
  const page = matching.slice(0, limit);

  const [spent, categories, upcoming] = await Promise.all([
    withSpent(ctx, userId, page),
    deps.repos.categories.listByUser(userId),
    upcomingRows(ctx, settings, now),
  ]);
  const next = new Map<string, ScheduledBlock>();
  for (const b of upcoming) if (b.taskId != null && !next.has(b.taskId)) next.set(b.taskId, b);
  const zone = zoneOf(settings);
  const tasks = withinBudget(spent.map((t) => {
    const block = next.get(t.id);
    return toTaskView(t, t.spentMs, zone, categories, board, block ? toBlockView(block, zone) : null, now);
  }));
  return { tasks, truncated: matching.length > tasks.length };
}

/** One of the user's tasks with its upcoming blocks; `NotFoundError` for an unknown (or another user's) task. */
export async function getTask(
  ctx: ToolContext, input: { taskId: string },
): Promise<{ task: TaskView; upcomingBlocks: BlockView[] }> {
  const settings = await requireSettings(ctx);
  const { deps, userId } = ctx;
  const task = await deps.repos.tasks.findById(userId, input.taskId);
  if (!task) throw new NotFoundError(`Task ${input.taskId} not found`);
  const [all, [spent], categories, blocks] = await Promise.all([
    deps.repos.tasks.listByUser(userId),
    withSpent(ctx, userId, [task]),
    deps.repos.categories.listByUser(userId),
    upcomingBlocks(ctx, task.id, settings),
  ]);
  const view = toTaskView(task, spent!.spentMs, zoneOf(settings), categories, boardColumns(all), blocks[0] ?? null, deps.now());
  return { task: view, upcomingBlocks: blocks };
}

/**
 * Resolves the `get_calendar` range in `zone`: a date-only `from` is that day's 00:00, a
 * date-only `to` includes that whole day (the next day's 00:00); `from` defaults to today's
 * 00:00, `to` to `from` + 7 days. Days are calendar days, so a range across a DST change keeps
 * its local times.
 */
function calendarRange(input: { from?: string; to?: string }, zone: string, now: number): { from: number; to: number } {
  const from = input.from === undefined
    ? DateTime.fromMillis(now, { zone }).startOf('day')
    : DateTime.fromMillis(parseUserTime(input.from, zone, 'startOfDay'), { zone });
  let to: DateTime;
  if (input.to === undefined) {
    to = from.plus({ days: DEFAULT_RANGE_DAYS });
  } else {
    to = DateTime.fromMillis(parseUserTime(input.to, zone, 'startOfDay'), { zone });
    if (DATE_ONLY.test(input.to)) to = to.plus({ days: 1 });
  }
  if (to <= from) {
    throw new BadRequestError(`"to" (${formatTime(to.toMillis(), zone).iso}) must be after "from" (${formatTime(from.toMillis(), zone).iso})`);
  }
  if (to > from.plus({ days: MAX_RANGE_DAYS })) {
    throw new BadRequestError(`The range is longer than ${MAX_RANGE_DAYS} days; ask for at most ${MAX_RANGE_DAYS} days at a time`);
  }
  return { from: from.toMillis(), to: to.toMillis() };
}

/**
 * The calendar between `from` and `to`: task and habit blocks, events and blocked time, by start
 * (the earliest, at most CALENDAR_ITEM_CAP and LIST_CHAR_BUDGET), plus the unscheduled warnings
 * `/schedule/preview` gives. In manual tracking, past un-started task blocks — the rows GET /schedule's sweep would
 * delete — are left out, and nothing is deleted.
 */
export async function getCalendar(
  ctx: ToolContext, input: { from?: string; to?: string },
): Promise<{
  from: TimeView;
  to: TimeView;
  items: Array<BlockView | EventView>;
  truncated: boolean;
  hint?: string;
  unscheduled: UnscheduledView[];
}> {
  const settings = await requireSettings(ctx);
  const { deps, userId } = ctx;
  const now = deps.now();
  const zone = zoneOf(settings);
  const range = calendarRange(input, zone, now);
  const start = new Date(range.from);
  const end = new Date(range.to);

  const [blocks, events, desired] = await Promise.all([
    deps.repos.scheduledBlocks.listByUserInRange(userId, start, end),
    deps.repos.calendarEvents.listByUserInRange(userId, start, end),
    computeDesiredSchedule(deps.repos, userId, now, settings),
  ]);
  const shown = settings.requireStartToTrack
    ? blocks.filter((b) => !isDiscardableUnstarted(b, now, settings.requireStartSince))
    : blocks;
  type Timed = { startsAt: Date; endsAt: Date };
  const byStart = (a: Timed, b: Timed) =>
    a.startsAt.getTime() - b.startsAt.getTime() || a.endsAt.getTime() - b.endsAt.getTime();
  const rows: Array<{ row: Timed; view: () => BlockView | EventView }> = [
    ...shown.map((b) => ({ row: b, view: () => toBlockView(b, zone) })),
    ...events.map((e) => ({ row: e, view: (): EventView => ({
      kind: e.kind, id: e.id, title: e.title,
      start: formatTime(e.startsAt.getTime(), zone), end: formatTime(e.endsAt.getTime(), zone), source: e.source,
    }) })),
  ].sort((a, b) => byStart(a.row, b.row));
  const items = withinBudget(rows.slice(0, CALENDAR_ITEM_CAP).map((r) => r.view()));
  const truncated = rows.length > items.length;

  return {
    from: formatTime(range.from, zone),
    to: formatTime(range.to, zone),
    items,
    truncated,
    ...(truncated
      ? { hint: `Only the first ${items.length} of ${rows.length} items are listed; narrow the range (from/to) to see the rest.` }
      : {}),
    unscheduled: desired.unscheduled.map((u) => ({
      ...(u.sourceType === 'task' ? { taskId: u.sourceId } : { habitId: u.sourceId }),
      title: u.title,
      missingMinutes: Math.round(u.remainingMs / 60_000),
    })),
  };
}

const READ_ONLY = { readOnlyHint: true, openWorldHint: false } as const;

export function registerReadTools(server: McpServer, ctx: ToolContext): void {
  defineTool(server, ctx, 'list_tasks', {
    title: 'List tasks',
    description:
      "List the user's tasks: priority (critical, high, medium, low), status, duration, time spent and time left in minutes, " +
      'due date, earliest start (notBefore), category, subtasks, position on the Priorities board and the next scheduled block. ' +
      'pausedUntil is set when the user pressed Stop on the task: the rest of it is not scheduled before then (Start in the app resumes it). ' +
      'status: active (pending + scheduled; the default), backlog, completed or all. ' +
      `In board order, at most ${TASK_CAP} tasks (fewer when they are long); truncated: true means more matched — narrow with status or get_task. ` +
      "Times are in the user's timezone. NotReclaim decides when tasks run; call get_calendar to see the schedule.",
    inputSchema: {
      status: z.enum(['active', 'backlog', 'completed', 'all']).optional()
        .describe('Which tasks: active (pending + scheduled, default), backlog, completed or all'),
      limit: z.number().int().min(1).max(TASK_CAP).optional().describe(`At most this many tasks (1–${TASK_CAP}, default ${TASK_CAP})`),
    },
    annotations: READ_ONLY,
  }, (input) => listTasks(ctx, input));

  defineTool(server, ctx, 'get_task', {
    title: 'Get a task',
    description:
      'One task, with the same fields as list_tasks, plus its upcoming scheduled blocks from now to the end of the planning horizon. ' +
      "Times are in the user's timezone.",
    inputSchema: { taskId: z.string().min(1).describe('The task id (from list_tasks)') },
    annotations: READ_ONLY,
  }, (input) => getTask(ctx, input));

  defineTool(server, ctx, 'get_calendar', {
    title: 'Get the calendar',
    description:
      "The user's schedule between from and to, sorted by start: task blocks (pinned = placed by hand, started = its timer was " +
      'started, stopped: true = it was ended early and is no longer being worked on, even if its end is a few minutes ahead), habit blocks, calendar events (Google or app) and blocked time. ' +
      'unscheduled lists work NotReclaim could not fit (missingMinutes). ' +
      "from/to are ISO 8601 (YYYY-MM-DD or YYYY-MM-DDTHH:MM); without an offset they are wall time in the user's timezone. " +
      'A date-only from starts at 00:00 that day; a date-only to includes that whole day. ' +
      `Default: today 00:00 to ${DEFAULT_RANGE_DAYS} days later. At most ${MAX_RANGE_DAYS} days and ${CALENDAR_ITEM_CAP} items ` +
      '(fewer when they are long; truncated: true means narrow the range). ' +
      "Times are in the user's timezone. After a write, the schedule replans within seconds: call this again to see the new placements.",
    inputSchema: {
      from: z.string().optional().describe("Start of the range (default: today 00:00 in the user's timezone)"),
      to: z.string().optional().describe('End of the range (default: from + 7 days); a date-only value includes that day'),
    },
    annotations: READ_ONLY,
  }, (input) => getCalendar(ctx, input));
}
