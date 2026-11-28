import type { FastifyInstance } from 'fastify';
import { NotFoundError } from '@notreclaim/db';
import type { AppDeps, AfterMutation } from './app.js';
import { ZodError } from 'zod';
import {
  createHabitSchema, updateHabitSchema, idParamSchema, PREFERRED_ORDER, preferredWindowInOrder,
} from './schemas.js';
import { dataChanged } from './events.js';
import { deleteWithMirroredEvents } from './owner-delete.js';

export function registerHabitRoutes(app: FastifyInstance, deps: AppDeps, afterMutation: AfterMutation): void {
  const guard = { onRequest: [app.authenticate] };
  const announce = (userId: string) => deps.events.emit(dataChanged(userId, 'habits', 'schedule'));

  app.post('/habits', guard, async (request, reply) => {
    const body = createHabitSchema.parse(request.body);
    const habit = await deps.repos.habits.create(request.userId, body);
    announce(request.userId);
    afterMutation(request.userId);
    reply.code(201);
    return habit;
  });

  app.get('/habits', guard, async (request) => deps.repos.habits.listByUser(request.userId));

  app.get('/habits/:id', guard, async (request) => {
    const { id } = idParamSchema.parse(request.params);
    const habit = await deps.repos.habits.findById(request.userId, id);
    if (!habit) throw new NotFoundError(`Habit ${id} not found`);
    return habit;
  });

  app.patch('/habits/:id', guard, async (request) => {
    const { id } = idParamSchema.parse(request.params);
    const body = updateHabitSchema.parse(request.body);
    if (body.preferredStartMinute !== undefined || body.preferredEndMinute !== undefined) {
      const stored = await deps.repos.habits.findById(request.userId, id);
      if (!stored) throw new NotFoundError(`Habit ${id} not found`);
      const start = body.preferredStartMinute !== undefined ? body.preferredStartMinute : stored.preferredStartMinute;
      const end = body.preferredEndMinute !== undefined ? body.preferredEndMinute : stored.preferredEndMinute;
      if (!preferredWindowInOrder(start, end)) throw new ZodError([{ code: 'custom', ...PREFERRED_ORDER }]);
    }
    const habit = await deps.repos.habits.update(request.userId, id, body);
    announce(request.userId);
    afterMutation(request.userId);
    return habit;
  });

  app.delete('/habits/:id', guard, async (request, reply) => {
    const { id } = idParamSchema.parse(request.params);
    const { userId } = request;
    // Its upcoming and in-progress Google events go with it (owner-delete.ts).
    await deleteWithMirroredEvents(app, deps, userId, (b) => b.habitId === id, () => deps.repos.habits.delete(userId, id), { habitId: id });
    announce(request.userId);
    afterMutation(request.userId);
    return reply.code(204).send();
  });
}
