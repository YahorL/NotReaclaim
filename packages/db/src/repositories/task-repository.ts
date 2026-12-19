import type { Prisma, PrismaClient, Task, TaskStatus } from '@prisma/client';
import { deleteOwned, updateOwned } from './owned.js';
import { NotFoundError, translatePrismaError } from '../errors.js';
import { bucketPriority, priorityBucket } from '../priority.js';

type Tx = Prisma.TransactionClient;

/**
 * Serialises a user's sortOrder writes (create's max + 1, a column move's clash check) for the
 * rest of the transaction, so two concurrent writes cannot pick the same value. Exported for the
 * repository tests (not from the package index).
 */
export async function lockSortOrders(tx: Tx, userId: string): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`Task.sortOrder:${userId}`}, 0))`;
}

/**
 * Options for every transaction that takes lockSortOrders. The lock is waited for INSIDE the
 * transaction, so a write queued behind a burst of the same user's writes spends that wait from
 * `timeout` (Prisma's default 5 s); and each queued transaction holds a pool connection while it
 * waits, so later ones may wait for a connection (`maxWait`, default 2 s). Each locked section is
 * a few small queries, so these bounds only matter under contention; past them the write fails
 * (P2028) rather than hang. Trade-off: a waiting transaction holds its pool connection for up to
 * 15 s, so one user's burst larger than the pool can delay other users' queries; acceptable at
 * this app's scale (a handful of users, writes serialised per user in the server anyway).
 */
const SORT_ORDER_TX_OPTIONS = { maxWait: 10_000, timeout: 15_000 } as const;

/**
 * The Priorities board column a task sits in, as a filter: pending/scheduled tasks by priority
 * bucket (priority.ts: the first and last buckets are open-ended) and Backlog.
 * null for completed and archived tasks: Completed is ordered by completedAt, archived is hidden,
 * so their sortOrder orders nothing.
 */
function boardColumn(priority: number, status: TaskStatus): Prisma.TaskWhereInput | null {
  if (status === 'backlog') return { status: 'backlog' };
  if (status !== 'pending' && status !== 'scheduled') return null;
  const bucket = priorityBucket(priority);
  const value = bucketPriority(bucket);
  const filter = bucket === 'critical' ? { lte: value } : bucket === 'low' ? { gte: value } : { equals: value };
  return { status: { in: ['pending', 'scheduled'] }, priority: filter };
}

/**
 * The sortOrder a task writing `wanted` into `column` gets, so no two tasks of the column tie
 * (follow-up D2: a board move into a tie cannot land; equal values in different columns are fine).
 * A free value is kept — the task lands where its sortOrder puts it. A taken one becomes the
 * midpoint up to the column's next value, i.e. right after the task(s) holding it, or + 1 after the
 * column's last task (a new task's spacing). With no double left in between, the rest of the
 * column moves up by 1 first. Call it under lockSortOrders; `selfId` (the task being written) is
 * not a clash with itself.
 *
 * A negative value stays negative: habits sit at order 0 in the engine, so a task below 0 is
 * placed before them, and resolving a clash must not carry it to 0 or past. For `wanted < 0` the
 * next value is at most 0 (the midpoint toward it), and with no double left in between the values
 * at and below `wanted` move down by 1 instead, freeing `wanted` without moving anything toward 0.
 */
async function freeSortOrder(tx: Tx, userId: string, selfId: string | null, column: Prisma.TaskWhereInput, wanted: number): Promise<number> {
  const others: Prisma.TaskWhereInput = { userId, ...column, ...(selfId ? { id: { not: selfId } } : {}) };
  if ((await tx.task.count({ where: { ...others, sortOrder: wanted } })) === 0) return wanted;
  const above: Prisma.TaskWhereInput = { ...others, sortOrder: { gt: wanted } };
  const columnNext = (await tx.task.aggregate({ where: above, _min: { sortOrder: true } }))._min.sortOrder;
  const next = wanted < 0 ? Math.min(columnNext ?? 0, 0) : columnNext;
  if (next === null) return storable(wanted + 1);
  const mid = storable((wanted + next) / 2);
  if (mid > wanted && mid < next) return mid;
  if (wanted < 0) {
    await tx.task.updateMany({ where: { ...others, sortOrder: { lte: wanted } }, data: { sortOrder: { decrement: 1 } } });
    return wanted;
  }
  await tx.task.updateMany({ where: above, data: { sortOrder: { increment: 1 } } });
  return storable(wanted + 0.5);
}

/**
 * A value Prisma writes back exactly. Prisma 5 sends Float parameters with about 16 significant
 * digits (1 + Number.EPSILON is stored as 1), so a midpoint closer than that to a neighbour would
 * silently land ON it; computing candidates at 15 digits makes the clash checks above exact.
 */
function storable(n: number): number {
  return Number(n.toPrecision(15));
}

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
     * With no `sortOrder` the task goes to the bottom of the board: the user's max + 1. An explicit
     * one taken in the task's column lands right after the task holding it (freeSortOrder). Both
     * run under the per-user sortOrder lock, so concurrent creates (an MCP client creating tasks in
     * parallel) cannot tie.
     */
    async create(userId: string, data: CreateTaskInput): Promise<Task> {
      return prisma.$transaction(async (tx) => {
        await lockSortOrders(tx, userId);
        let sortOrder = data.sortOrder;
        if (sortOrder === undefined) {
          const agg = await tx.task.aggregate({ where: { userId }, _max: { sortOrder: true } });
          sortOrder = (agg._max.sortOrder ?? 0) + 1;
        } else {
          sortOrder = await freeSortOrder(tx, userId, null, boardColumn(data.priority, 'pending')!, sortOrder);
        }
        return tx.task.create({ data: { userId, ...data, sortOrder } });
      }, SORT_ORDER_TX_OPTIONS);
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

    /**
     * A write of priority, status or sortOrder — anything that can put the task in another board
     * column or at another place in one — runs under the per-user sortOrder lock and keeps the
     * task's column free of ties: a task changing column (priority edit, reopen, to or from
     * Backlog) keeps the place its sortOrder gives it there unless that value is taken, and so
     * does a board drag whose value is taken (a stale view); see freeSortOrder.
     */
    async update(userId: string, id: string, data: UpdateTaskInput): Promise<Task> {
      const notFound = `Task ${id} not found for user`;
      if (data.priority === undefined && data.status === undefined && data.sortOrder === undefined) {
        return updateOwned(
          notFound,
          () => prisma.task.updateMany({ where: { id, userId }, data }),
          () => prisma.task.findFirstOrThrow({ where: { id, userId } }),
        );
      }
      try {
        return await prisma.$transaction(async (tx) => {
          await lockSortOrders(tx, userId);
          const current = await tx.task.findFirst({ where: { id, userId }, select: { priority: true, status: true, sortOrder: true } });
          if (!current) throw new NotFoundError(notFound);
          const column = boardColumn(data.priority ?? current.priority, data.status ?? current.status);
          const wanted = data.sortOrder ?? current.sortOrder;
          const sortOrder = column ? await freeSortOrder(tx, userId, id, column, wanted) : wanted;
          // An unchanged value is not written back (it would only round through Prisma's Float parameter).
          const moved = data.sortOrder !== undefined || sortOrder !== current.sortOrder;
          return tx.task.update({ where: { id }, data: { ...data, ...(moved ? { sortOrder } : {}) } });
        }, SORT_ORDER_TX_OPTIONS);
      } catch (error) {
        translatePrismaError(error);
      }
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
