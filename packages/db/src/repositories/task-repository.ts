import type { Prisma, PrismaClient, Task, TaskStatus } from '@prisma/client';
import { deleteOwned, updateOwned } from './owned.js';

const SUBTASK_ORDER_BY: Prisma.SubtaskOrderByWithRelationInput[] = [
  { sortOrder: 'asc' },
  { createdAt: 'asc' },
];

const subtaskInclude = {
  include: {
    subtasks: { orderBy: SUBTASK_ORDER_BY },
  },
} as const satisfies { include: Prisma.TaskInclude };

export type TaskWithSubtasks = Prisma.TaskGetPayload<typeof subtaskInclude>;

export interface CreateTaskInput {
  title: string;
  priority: number;
  durationMs: number;
  dueBy?: Date | null;
  minChunkMs: number;
  maxChunkMs: number;
  notBefore?: Date | null;
  categoryId?: string | null;
  sortOrder?: number;
}

export type UpdateTaskInput = Partial<CreateTaskInput> & {
  status?: TaskStatus;
  completedAt?: Date | null;
  /** Pause after Stop: set by the Stop route, cleared (null) by Start or Resume. */
  pausedUntil?: Date | null;
};

export function createTaskRepository(prisma: PrismaClient) {
  return {
    /**
     * With no `sortOrder` the task goes to the bottom of the board: the user's max + 1. Read and
     * insert run under a per-user transaction lock, so concurrent creates (an MCP client creating
     * tasks in parallel) cannot read the same max and tie — a board move into a tie cannot land.
     */
    async create(userId: string, data: CreateTaskInput): Promise<Task> {
      if (data.sortOrder !== undefined) return prisma.task.create({ data: { userId, ...data, sortOrder: data.sortOrder } });
      return prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`Task.sortOrder:${userId}`}, 0))`;
        const agg = await tx.task.aggregate({ where: { userId }, _max: { sortOrder: true } });
        return tx.task.create({ data: { userId, ...data, sortOrder: (agg._max.sortOrder ?? 0) + 1 } });
      });
    },

    findById(userId: string, id: string): Promise<TaskWithSubtasks | null> {
      return prisma.task.findFirst({
        where: { id, userId },
        ...subtaskInclude,
      });
    },

    listByUser(userId: string, opts: { status?: TaskStatus } = {}): Promise<TaskWithSubtasks[]> {
      return prisma.task.findMany({
        where: { userId, ...(opts.status ? { status: opts.status } : {}) },
        orderBy: [{ priority: 'asc' }, { sortOrder: 'asc' }, { dueBy: 'asc' }],
        ...subtaskInclude,
      });
    },

    update(userId: string, id: string, data: UpdateTaskInput): Promise<Task> {
      return updateOwned(
        `Task ${id} not found for user`,
        () => prisma.task.updateMany({ where: { id, userId }, data }),
        () => prisma.task.findFirstOrThrow({ where: { id, userId } }),
      );
    },

    delete(userId: string, id: string): Promise<void> {
      return deleteOwned(`Task ${id} not found for user`, () => prisma.task.deleteMany({ where: { id, userId } }));
    },

    /** Ids of the user's tasks completed before `cutoff` (what purgeCompletedBefore would delete): ids only. */
    async listCompletedIdsBefore(userId: string, cutoff: Date): Promise<string[]> {
      const rows = await prisma.task.findMany({
        where: { userId, status: 'completed', completedAt: { not: null, lt: cutoff } },
        select: { id: true },
      });
      return rows.map((r) => r.id);
    },

    async purgeCompletedBefore(userId: string, cutoff: Date): Promise<number> {
      const result = await prisma.task.deleteMany({
        where: {
          userId,
          status: 'completed',
          completedAt: { not: null, lt: cutoff },
        },
      });
      return result.count;
    },
  };
}

export type TaskRepository = ReturnType<typeof createTaskRepository>;
