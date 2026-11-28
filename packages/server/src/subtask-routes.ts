import type { FastifyInstance } from 'fastify';
import type { AppDeps, AfterMutation } from './app.js';
import { idParamSchema, createSubtaskSchema, updateSubtaskSchema } from './schemas.js';
import type { ServiceContext } from './services/context.js';
import { createSubtask, updateSubtask, deleteSubtask } from './services/subtasks.js';

/** Subtask changes never replan (see services/subtasks.ts); `afterMutation` only completes the context. */
export function registerSubtaskRoutes(app: FastifyInstance, deps: AppDeps, afterMutation: AfterMutation): void {
  const guard = { onRequest: [app.authenticate] };
  const ctx: ServiceContext = { app, deps, afterMutation };

  app.post('/subtasks', guard, async (request, reply) => {
    const body = createSubtaskSchema.parse(request.body);
    const subtask = await createSubtask(ctx, request.userId, body);
    reply.code(201);
    return subtask;
  });

  app.patch('/subtasks/:id', guard, async (request) => {
    const { id } = idParamSchema.parse(request.params);
    const body = updateSubtaskSchema.parse(request.body);
    return updateSubtask(ctx, request.userId, id, body);
  });

  app.delete('/subtasks/:id', guard, async (request, reply) => {
    const { id } = idParamSchema.parse(request.params);
    await deleteSubtask(ctx, request.userId, id);
    return reply.code(204).send();
  });
}
