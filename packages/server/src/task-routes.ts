import type { FastifyInstance } from 'fastify';
import { NotFoundError } from '@notreclaim/db';
import { deleteWithMirroredEvents } from './owner-delete.js';
import type { AppDeps, AfterMutation } from './app.js';
import { dataChanged } from './events.js';
import { createTaskSchema, updateTaskSchema, listTasksQuerySchema, idParamSchema } from './schemas.js';
import type { ServiceContext } from './services/context.js';
import { createTask, updateTask, deleteTask, withSpent } from './services/tasks.js';

export function registerTaskRoutes(app: FastifyInstance, deps: AppDeps, afterMutation: AfterMutation): void {
  const guard = { onRequest: [app.authenticate] };
  const ctx: ServiceContext = { app, deps, afterMutation };

  app.post('/tasks', guard, async (request, reply) => {
    const body = createTaskSchema.parse(request.body);
    const { task } = await createTask(ctx, request.userId, body);
    reply.code(201);
    return task;
  });

  app.get('/tasks', guard, async (request) => {
    const query = listTasksQuerySchema.parse(request.query);
    const { userId } = request;
    const cutoff = new Date(deps.now() - 30 * 24 * 60 * 60 * 1000);
    // Peek first, unlocked: the purge takes the user lock (to remove the purged tasks' upcoming
    // Google events with them, like DELETE /tasks/:id), and a plain list must not queue behind
    // a running replan to find nothing. The cutoff is fixed, so the purge can only remove a
    // subset of what the peek saw (a task completed meanwhile is far newer than the cutoff).
    const purgeable = new Set((await deps.repos.tasks.listByUser(userId, { status: 'completed' }))
      .filter((t) => t.completedAt != null && t.completedAt < cutoff).map((t) => t.id));
    // Announce only a purge that removed something, so the refetch it triggers can't loop.
    // Purged tasks cascade-delete their blocks, so the schedule changes too.
    if (purgeable.size > 0 && (await deleteWithMirroredEvents(
      app, deps, userId, (b) => b.taskId != null && purgeable.has(b.taskId),
      () => deps.repos.tasks.purgeCompletedBefore(userId, cutoff), { purgedTaskIds: [...purgeable] },
    )) > 0) {
      deps.events.emit(dataChanged(userId, 'tasks', 'schedule'));
    }
    const tasks = await deps.repos.tasks.listByUser(userId, query.status ? { status: query.status } : {});
    return withSpent(ctx, userId, tasks);
  });

  app.get('/tasks/:id', guard, async (request) => {
    const { id } = idParamSchema.parse(request.params);
    const task = await deps.repos.tasks.findById(request.userId, id);
    if (!task) throw new NotFoundError(`Task ${id} not found`);
    const [spent] = await withSpent(ctx, request.userId, [task]);
    return spent;
  });

  app.patch('/tasks/:id', guard, async (request) => {
    const { id } = idParamSchema.parse(request.params);
    const body = updateTaskSchema.parse(request.body);
    const { task } = await updateTask(ctx, request.userId, id, body);
    return task;
  });

  app.delete('/tasks/:id', guard, async (request, reply) => {
    const { id } = idParamSchema.parse(request.params);
    await deleteTask(ctx, request.userId, id);
    return reply.code(204).send();
  });
}
