import { describe, it, expect } from 'vitest';
import type { Task } from '@notreclaim/db';
import { BadRequestError } from '../../src/errors.js';
import { boardColumns, boardPosition, insertionSortOrder, planBoardMove, sortBucket, taskMovePatch } from '../../src/mcp/board.js';

const task = (over: Partial<Task> = {}): Task => ({
  id: 't1', userId: 'u1', title: 'T', priority: 2, sortOrder: 0, durationMs: 1,
  dueBy: null, notBefore: null, pausedUntil: null, minChunkMs: 1, maxChunkMs: 1, categoryId: null, status: 'pending',
  completedAt: null, createdAt: new Date(0), updatedAt: new Date(0), ...over,
});

// Copied verbatim from packages/web/src/app/priorities/boardDnd.test.ts, minus the completed-column
// case (completed is not a column here).
describe('taskMovePatch', () => {
  const neighbours = [{ id: 'x', sortOrder: 1 }, { id: 'y', sortOrder: 3 }];

  it('within the same bucket patches only sortOrder', () => {
    const patch = taskMovePatch({ taskId: 't1', task: task({ priority: 2 }), to: 'high', index: 1, columnTasks: neighbours });
    expect(patch).toEqual({ sortOrder: 2 });
  });

  it('across buckets patches the priority too', () => {
    const patch = taskMovePatch({ taskId: 't1', task: task({ priority: 2 }), to: 'critical', index: 1, columnTasks: neighbours });
    expect(patch).toEqual({ priority: 1, sortOrder: 2 });
  });

  it('into the backlog patches status without touching priority', () => {
    const patch = taskMovePatch({ taskId: 't1', task: task({ priority: 4 }), to: 'backlog', index: 0, columnTasks: [] });
    expect(patch).toEqual({ status: 'backlog', sortOrder: 0 });
    expect(patch).not.toHaveProperty('priority');
  });

  it('out of the backlog reactivates the task', () => {
    const patch = taskMovePatch({ taskId: 'b1', task: task({ priority: 4, status: 'backlog' }), to: 'critical', index: 0, columnTasks: [] });
    expect(patch).toEqual({ status: 'pending', priority: 1, sortOrder: 0 });
  });
});

// The same board as boardDnd.test.ts's "board drop → PATCH" block.
describe('planBoardMove (the web board drop → PATCH fixtures)', () => {
  const tasks = [
    task({ id: 'c1', priority: 1, sortOrder: 0 }),
    task({ id: 'a', priority: 2, sortOrder: 1 }), task({ id: 'b', priority: 2, sortOrder: 2 }), task({ id: 'c', priority: 2, sortOrder: 3 }),
    task({ id: 'l1', priority: 4, sortOrder: 0 }), task({ id: 'lonely', priority: 4, sortOrder: 7 }),
    task({ id: 'd1', priority: 4, status: 'completed' }),
    task({ id: 'z1', priority: 2, status: 'archived' }),
  ];
  const columns = boardColumns(tasks);
  const byId = (id: string) => tasks.find((t) => t.id === id)!;

  it('l1 → critical {position:2} reprioritizes at the bottom', () => {
    expect(planBoardMove(columns, byId('l1'), 'critical', { position: 2 })).toEqual({ priority: 1, sortOrder: 1 });
  });

  it('c before a reorders upward (midpoint, same priority)', () => {
    expect(planBoardMove(columns, byId('c'), 'high', { before: 'a' })).toEqual({ sortOrder: 0 });
  });

  it('a after c moves the first task down past the last one', () => {
    expect(planBoardMove(columns, byId('a'), 'high', { after: 'c' })).toEqual({ sortOrder: 4 });
  });

  it('a → low {position:99} clamps to the end of the column', () => {
    expect(planBoardMove(columns, byId('a'), 'low', { position: 99 })).toEqual({ priority: 4, sortOrder: 8 });
  });

  it('l1 → backlog {position:1} sets status without priority', () => {
    const patch = planBoardMove(columns, byId('l1'), 'backlog', { position: 1 });
    expect(patch).toEqual({ status: 'backlog', sortOrder: 0 });
    expect(patch).not.toHaveProperty('priority');
  });

  it('a → high {position:1} is a no-op', () => {
    expect(planBoardMove(columns, byId('a'), 'high', { position: 1 })).toBeNull();
    expect(planBoardMove(columns, byId('a'), 'high', { before: 'b' })).toBeNull();
    expect(planBoardMove(columns, byId('c'), 'high', { position: 3 })).toBeNull();
  });

  it('position below 1 clamps to the top', () => {
    expect(planBoardMove(columns, byId('c'), 'high', { position: 0 })).toEqual({ sortOrder: 0 });
  });

  it('before itself → BadRequestError', () => {
    expect(() => planBoardMove(columns, byId('a'), 'high', { before: 'a' })).toThrow(BadRequestError);
    expect(() => planBoardMove(columns, byId('a'), 'high', { after: 'a' })).toThrow(BadRequestError);
  });

  it('before/after a task outside the target column → BadRequestError', () => {
    expect(() => planBoardMove(columns, byId('a'), 'critical', { before: 'b' })).toThrow(BadRequestError);
    expect(() => planBoardMove(columns, byId('a'), 'critical', { after: 'nope' })).toThrow(BadRequestError);
  });

  it('completed task → critical reactivates', () => {
    expect(planBoardMove(columns, byId('d1'), 'critical', { position: 1 })).toEqual({ status: 'pending', priority: 1, sortOrder: -1 });
  });

  it('an archived task → BadRequestError', () => {
    expect(() => planBoardMove(columns, byId('z1'), 'high', { position: 1 })).toThrow(BadRequestError);
  });
});

describe('boardColumns / boardPosition', () => {
  const due = (iso: string) => new Date(iso);
  const tasks = [
    task({ id: 'm-undated', priority: 3, sortOrder: 0, dueBy: null }),
    task({ id: 'm-late', priority: 3, sortOrder: 0, dueBy: due('2026-12-05T00:00:00Z') }),
    task({ id: 'm-early', priority: 3, sortOrder: 0, dueBy: due('2026-12-01T00:00:00Z') }),
    task({ id: 'm-first', priority: 3, sortOrder: -1, dueBy: due('2026-12-31T00:00:00Z') }),
    task({ id: 'crit0', priority: 0, status: 'scheduled' }),
    task({ id: 'low9', priority: 9 }),
    task({ id: 'bl', priority: 1, status: 'backlog' }),
    task({ id: 'done', status: 'completed' }),
    task({ id: 'gone', status: 'archived' }),
  ];
  const columns = boardColumns(tasks);
  const ids = (key: keyof typeof columns) => columns[key].map((t) => t.id);

  it('buckets active tasks by priority and backlog tasks by status; completed/archived are on no column', () => {
    expect(ids('critical')).toEqual(['crit0']);
    expect(ids('high')).toEqual([]);
    expect(ids('medium')).toEqual(['m-first', 'm-early', 'm-late', 'm-undated']);
    expect(ids('low')).toEqual(['low9']);
    expect(ids('backlog')).toEqual(['bl']);
  });

  it('boardPosition is 1-based in sortBucket order', () => {
    expect(boardPosition(columns, 'm-first')).toEqual({ column: 'medium', position: 1 });
    expect(boardPosition(columns, 'm-early')).toEqual({ column: 'medium', position: 2 });
    expect(boardPosition(columns, 'm-undated')).toEqual({ column: 'medium', position: 4 });
    expect(boardPosition(columns, 'bl')).toEqual({ column: 'backlog', position: 1 });
    expect(boardPosition(columns, 'done')).toBeNull();
    expect(boardPosition(columns, 'missing')).toBeNull();
  });

  it('sortBucket orders by sortOrder, then due date with undated last', () => {
    expect(sortBucket(tasks.filter((t) => t.priority === 3)).map((t) => t.id)).toEqual(['m-first', 'm-early', 'm-late', 'm-undated']);
  });
});

describe('insertionSortOrder (move_task_on_board)', () => {
  it('never returns a value already in a column without ties: every slot lands strictly between its neighbours', () => {
    // The task repository keeps a column free of ties (D2), so a move's value cannot create one; a
    // value that clashes anyway (a concurrent write) lands right after the clash in the repository.
    const column = [{ sortOrder: -3 }, { sortOrder: 0 }, { sortOrder: 0.5 }, { sortOrder: 0.75 }, { sortOrder: 9 }];
    for (let i = 0; i <= column.length; i++) {
      const v = insertionSortOrder(column, i);
      expect(column.map((t) => t.sortOrder)).not.toContain(v);
      if (i > 0) expect(v).toBeGreaterThan(column[i - 1]!.sortOrder);
      if (i < column.length) expect(v).toBeLessThan(column[i]!.sortOrder);
    }
  });
});
