import type * as z from 'zod';
import type { Subtask } from '@notreclaim/db';
import type { updateSubtaskSchema } from '../schemas.js';
import type { ServiceContext } from './context.js';

export type UpdateSubtaskBody = z.infer<typeof updateSubtaskSchema>;

/**
 * Subtasks don't feed scheduling (core reads only Task columns), so a checklist change never
 * replans. It only tells other clients the parent task changed: `task.changed` is what the
 * web client already maps to a refetch of the tasks query, which carries each task's subtasks.
 */
const announce = (ctx: ServiceContext, userId: string, taskId: string) =>
  ctx.deps.events.emit({ type: 'task.changed', userId, taskId, action: 'updated' });

export async function createSubtask(
  ctx: ServiceContext, userId: string, body: { taskId: string; title: string },
): Promise<Subtask> {
  const subtask = await ctx.deps.repos.subtasks.create(userId, body.taskId, { title: body.title });
  announce(ctx, userId, subtask.taskId);
  return subtask;
}

export async function updateSubtask(
  ctx: ServiceContext, userId: string, id: string, body: UpdateSubtaskBody,
): Promise<Subtask> {
  const subtask = await ctx.deps.repos.subtasks.update(userId, id, body);
  announce(ctx, userId, subtask.taskId);
  return subtask;
}

export async function deleteSubtask(ctx: ServiceContext, userId: string, id: string): Promise<void> {
  // The repo's delete doesn't return the row, so find the parent first (owner-scoped: the
  // caller's tasks, each with its subtasks). A miss means the delete below 404s anyway.
  const parent = (await ctx.deps.repos.tasks.listByUser(userId)).find((t) => t.subtasks.some((s) => s.id === id));
  await ctx.deps.repos.subtasks.delete(userId, id);
  if (parent) announce(ctx, userId, parent.id);
}
