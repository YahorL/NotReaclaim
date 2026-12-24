import type { FastifyInstance } from 'fastify';
import * as z from 'zod';
import { computeSpentMs, exceedsMaxPieces, isFrozenTaskRow, isPinnedRow } from '@notreclaim/core';
import { NotFoundError, type CategoryRepository, type ScheduledBlock, type Settings, type Task } from '@notreclaim/db';
import { prefetchAccessToken, type PrefetchedToken } from '../google-writeback.js';
import { endRunningPiecesUnderLock } from '../running-pieces.js';
import { deleteWithMirroredEvents } from '../owner-delete.js';
import { removeUnadoptedEventsDetached } from '../unadopted-events.js';
import type { AppDeps } from '../app.js';
import { dataChanged } from '../events.js';
import { CHUNK_ORDER, TOO_MANY_PIECES, type createTaskSchema, type updateTaskSchema } from '../schemas.js';
import type { ServiceContext } from './context.js';

export type CreateTaskBody = z.infer<typeof createTaskSchema>;
export type UpdateTaskBody = z.infer<typeof updateTaskSchema>;

/**
 * A client-supplied categoryId must name one of the caller's own categories: an unknown id
 * would otherwise hit the FK as an untranslated 500, and another user's id would be accepted.
 * null (clear) and undefined (absent) pass through.
 */
export async function assertOwnCategory(
  categories: Pick<CategoryRepository, 'listByUser'>, userId: string, categoryId: string | null | undefined,
): Promise<void> {
  if (categoryId == null) return;
  const owned = await categories.listByUser(userId);
  if (!owned.some((c) => c.id === categoryId)) throw new NotFoundError(`Category ${categoryId} not found for user`);
}

/** A task in one of these statuses has left the plan: nothing more is worked on it. */
export const LEAVES_PLAN: ReadonlySet<string> = new Set(['completed', 'backlog', 'archived']);

/**
 * A task that leaves the plan (completed, backlogged or archived) while one of its pieces is
 * running ends that piece now, so the rest of it is freed for other work instead of staying busy
 * until its planned end and counting as time spent on a task that is done. Which pieces: those
 * that count or hold their place — every running piece of the task in automatic tracking
 * (frozen or pinned), the pinned (Started, dragged) ones in manual tracking, where an un-started
 * piece is simply swept by the replan. A piece that ran SHORT_PIECE_MS or more gets Stop's write;
 * a shorter one is deleted with its Google event, unless the user had stopped it (running-pieces.ts). The tracking mode is read
 * under the lock, with the write; returns how many pieces changed.
 */
async function endTaskRunningPieces(
  app: FastifyInstance, deps: AppDeps, userId: string, taskId: string, now: number,
): Promise<number> {
  const targetFor = (settings: Settings | null) => (b: ScheduledBlock) =>
    // A Started block counts as pinned whatever its flag (decision 2026-11-30: legacy un-pinned rows).
    b.taskId === taskId && (isPinnedRow(b) || (settings != null && isFrozenTaskRow(b, now, settings)));
  const removed: ScheduledBlock[] = [];
  const attempt = (token: PrefetchedToken | null) => deps.withUserLock(userId, async () =>
    endRunningPiecesUnderLock(app, deps, userId, now, targetFor(await deps.repos.settings.getByUserId(userId)), token, removed));
  let changed = await attempt(null);
  // A piece to delete got a Google event while this waited: come back once with a token.
  if (changed === 'needs-token') changed = await attempt(await prefetchAccessToken(deps, userId));
  // A deleted piece with no id: the event a lost insert may have left (unadopted-events.ts).
  removeUnadoptedEventsDetached(app, deps, userId, removed, now);
  return changed === 'needs-token' ? 0 : changed; // unreachable: a token was passed
}

/** Each task with the time spent on it so far. A read only: it never purges. */
export async function withSpent<T extends { id: string }>(
  ctx: ServiceContext, userId: string, tasks: T[],
): Promise<Array<T & { spentMs: number }>> {
  const { deps } = ctx;
  const now = deps.now();
  const settings = await deps.repos.settings.getByUserId(userId);
  const requireStart = settings?.requireStartToTrack ?? false;
  const blocks = await deps.repos.scheduledBlocks.listByUserInRange(userId, new Date(0), new Date(now));
  return tasks.map((t) => ({ ...t, spentMs: computeSpentMs(t.id, blocks, requireStart, now) }));
}

export async function createTask(
  ctx: ServiceContext, userId: string, body: CreateTaskBody,
): Promise<{ task: Task; replan: Promise<void> }> {
  const { deps } = ctx;
  // Here, not in the schema: the MCP tools build their body from minutes and settings defaults and
  // come through this service too, and a PATCH checks the same rule on the merged row (below).
  if (exceedsMaxPieces(body.durationMs, body.minChunkMs)) throw new z.ZodError([{ code: 'custom', ...TOO_MANY_PIECES }]);
  await assertOwnCategory(deps.repos.categories, userId, body.categoryId);
  const task = await deps.repos.tasks.create(userId, {
    ...body,
    dueBy: body.dueBy ? new Date(body.dueBy) : null,
    notBefore: body.notBefore ? new Date(body.notBefore) : null,
  });
  const replan = ctx.afterMutation(userId, { taskId: task.id, action: 'created' });
  return { task, replan };
}

/**
 * Applies a partial update. The chunk order (when min or max is sent) and the piece limit (when the
 * duration or min is sent) are checked against the merged values, so a row stored before either
 * rule stays editable in every other field; a status
 * change sets or clears `completedAt`; a status that leaves the plan clears the task's pause after
 * Stop and ends its running pieces under the lock. The replan starts only after that section has returned.
 */
export async function updateTask(
  ctx: ServiceContext, userId: string, id: string, body: UpdateTaskBody,
): Promise<{ task: Task; replan: Promise<void> }> {
  const { app, deps } = ctx;
  const now = deps.now();
  const { dueBy: dueByStr, notBefore: nbStr, ...rest } = body;
  await assertOwnCategory(deps.repos.categories, userId, rest.categoryId);
  const touchesOrder = rest.minChunkMs !== undefined || rest.maxChunkMs !== undefined;
  const touchesPieces = rest.durationMs !== undefined || rest.minChunkMs !== undefined;
  if (touchesOrder || touchesPieces) {
    const stored = await deps.repos.tasks.findById(userId, id);
    if (!stored) throw new NotFoundError(`Task ${id} not found`);
    if (touchesOrder && (rest.minChunkMs ?? stored.minChunkMs) > (rest.maxChunkMs ?? stored.maxChunkMs)) {
      throw new z.ZodError([{ code: 'custom', ...CHUNK_ORDER }]);
    }
    if (touchesPieces && exceedsMaxPieces(rest.durationMs ?? stored.durationMs, rest.minChunkMs ?? stored.minChunkMs)) {
      throw new z.ZodError([{ code: 'custom', ...TOO_MANY_PIECES }]);
    }
  }
  const data = {
    ...rest,
    ...(dueByStr !== undefined ? { dueBy: dueByStr === null ? null : new Date(dueByStr) } : {}),
    ...(nbStr !== undefined ? { notBefore: nbStr === null ? null : new Date(nbStr) } : {}),
    ...(rest.status !== undefined
      ? { completedAt: rest.status === 'completed' ? new Date(now) : null }
      : {}),
    // Leaving the plan ends a pause after Stop (decision D, 2026-12-06): a task reopened later is
    // planned straight away.
    ...(rest.status !== undefined && LEAVES_PLAN.has(rest.status) ? { pausedUntil: null } : {}),
  };
  const task = await deps.repos.tasks.update(userId, id, data);
  if (rest.status !== undefined && LEAVES_PLAN.has(rest.status)) {
    // A block write: it changes the schedule and the task's spentMs.
    if ((await endTaskRunningPieces(app, deps, userId, id, now)) > 0) {
      deps.events.emit(dataChanged(userId, 'schedule', 'tasks'));
    }
  }
  const replan = ctx.afterMutation(userId, { taskId: id, action: 'updated' });
  return { task, replan };
}

export async function deleteTask(ctx: ServiceContext, userId: string, id: string): Promise<{ replan: Promise<void> }> {
  // Its upcoming and in-progress Google events go with it (owner-delete.ts), for the route and
  // the MCP tool alike.
  await deleteWithMirroredEvents(ctx.app, ctx.deps, userId, (b) => b.taskId === id, () => ctx.deps.repos.tasks.delete(userId, id), { taskId: id });
  return { replan: ctx.afterMutation(userId, { taskId: id, action: 'deleted' }) };
}
