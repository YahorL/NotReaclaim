import { describe, it, expect, vi } from 'vitest';
import type { ScheduledBlock, Settings, Task } from '@notreclaim/db';
import { buildTestApp, toolContext } from '../fakes.js';
import { lockProbe } from '../helpers/lock-probe.js';
import { moveTaskOnBoardTool } from '../../src/mcp/tools/board.js';
import { buildOAuthTestApp, issueTokens } from './oauth-flow.js';
import { callMcp, callTool } from './mcp-client.js';

// Fri 27 Nov 2026, 10:00 in New York (EST, UTC-5).
const NOW = Date.parse('2026-11-27T15:00:00.000Z');
const ZONE = 'America/New_York';
const MIN = 60_000;
const HOUR = 60 * MIN;
const ny = (date: string, hm: string) => new Date(`${date}T${hm}:00.000-05:00`);

const taskRow = (id: string, over: Partial<Task> = {}): Task => ({
  id, userId: 'u1', title: `Task ${id}`, priority: 4, sortOrder: 0, durationMs: 2 * HOUR, dueBy: null, notBefore: null,
  minChunkMs: 30 * MIN, maxChunkMs: HOUR, categoryId: null, status: 'pending', completedAt: null,
  createdAt: new Date(0), updatedAt: new Date(0), ...over,
}) as Task;
const blockRow = (id: string, over: Partial<ScheduledBlock> = {}): ScheduledBlock => ({
  id, userId: 'u1', taskId: 't1', habitId: null, title: 't1', startsAt: ny('2026-11-28', '09:00'), endsAt: ny('2026-11-28', '10:00'),
  pinned: false, googleEventId: null, googleCalendarId: null, engineKey: null, startedAt: null, stoppedAt: null,
  createdAt: new Date(0), updatedAt: new Date(0), ...over,
});
const settingsRow = (over: Partial<Settings> = {}): Settings => ({
  id: 's1', userId: 'u1', timezone: ZONE,
  workingHours: [1, 2, 3, 4, 5].map((weekday) => ({ weekday, startMinute: 540, endMinute: 1020 })) as never,
  horizonDays: 7, defaultMinChunkMs: 25 * MIN, defaultMaxChunkMs: 90 * MIN, meetingBufferMs: 0, taskBufferMs: 0,
  requireStartToTrack: false, requireStartSince: null, dayStartMinute: 0, fillShortGaps: false,
  createdAt: new Date(0), updatedAt: new Date(0), ...over,
}) as Settings;

/** A board with distinct sortOrders: critical [c1], high [a, b, c], low [l1, l2], backlog [k1]. */
const board = () => [
  taskRow('c1', { priority: 1, sortOrder: 0 }),
  taskRow('a', { priority: 2, sortOrder: 1 }), taskRow('b', { priority: 2, sortOrder: 2 }), taskRow('c', { priority: 2, sortOrder: 3 }),
  taskRow('l1', { priority: 4, sortOrder: 0 }), taskRow('l2', { priority: 4, sortOrder: 1 }),
  taskRow('k1', { priority: 3, sortOrder: 0, status: 'backlog' }),
];

const stored = (built: ReturnType<typeof buildTestApp>, id: string) => built.deps.repos.tasks.findById('u1', id);
const ids = (order: Array<{ id: string }>) => order.map((t) => t.id);

function resultOf(res: { status: number; body: any }): any {
  expect(res.status).toBe(200);
  expect(res.body.result.isError).toBeUndefined();
  return JSON.parse(res.body.result.content[0].text);
}

function errorOf(res: { status: number; body: any }): string {
  expect(res.status).toBe(200);
  expect(res.body.result.isError).toBe(true);
  return res.body.result.content[0].text as string;
}

describe('move_task_on_board', () => {
  it('reorders within a column with before/after and writes only sortOrder', async () => {
    const built = buildTestApp({ now: () => NOW, settings: settingsRow(), tasks: board() });
    const update = vi.spyOn(built.deps.repos.tasks, 'update');
    const ctx = toolContext(built);

    const up = await moveTaskOnBoardTool(ctx, { taskId: 'c', column: 'high', before: 'a' });
    expect(update).toHaveBeenLastCalledWith('u1', 'c', { sortOrder: 0 });
    expect(up).toMatchObject({ column: 'high', moved: true, placement: { replanned: true, blocks: [] } });
    expect(up.order).toEqual([{ id: 'c', title: 'Task c' }, { id: 'a', title: 'Task a' }, { id: 'b', title: 'Task b' }]);
    expect(up.task).toMatchObject({ id: 'c', priority: 'high', status: 'pending', board: { column: 'high', position: 1 } });

    const down = await moveTaskOnBoardTool(ctx, { taskId: 'a', column: 'high', after: 'b' });
    expect(update).toHaveBeenLastCalledWith('u1', 'a', { sortOrder: 3 });
    expect(ids(down.order)).toEqual(['c', 'b', 'a']);
    expect(down.task.board).toEqual({ column: 'high', position: 3 });

    expect(await stored(built, 'a')).toMatchObject({ priority: 2, status: 'pending', sortOrder: 3 });
    expect(update).toHaveBeenCalledTimes(2);
    expect(built.reconcileCalls).toHaveLength(2);
  });

  it('moving to another column sets the priority label\'s number', async () => {
    const built = buildTestApp({ now: () => NOW, settings: settingsRow(), tasks: board() });
    const update = vi.spyOn(built.deps.repos.tasks, 'update');
    const ctx = toolContext(built);

    const out = await moveTaskOnBoardTool(ctx, { taskId: 'l1', column: 'critical', position: 2 });
    expect(update).toHaveBeenCalledWith('u1', 'l1', { priority: 1, sortOrder: 1 });
    expect(await stored(built, 'l1')).toMatchObject({ priority: 1, sortOrder: 1, status: 'pending' });
    expect(out).toMatchObject({ column: 'critical', moved: true });
    expect(ids(out.order)).toEqual(['c1', 'l1']);
    expect(out.task).toMatchObject({ priority: 'critical', board: { column: 'critical', position: 2 } });

    // Out of the backlog: the task is reactivated with the column's priority; no position = append.
    const back = await moveTaskOnBoardTool(ctx, { taskId: 'k1', column: 'medium' });
    expect(await stored(built, 'k1')).toMatchObject({ priority: 3, status: 'pending', completedAt: null });
    expect(back).toMatchObject({ column: 'medium', moved: true, task: { status: 'pending', board: { column: 'medium', position: 1 } } });
  });

  it('to backlog sets status backlog and ends a running piece under the lock; the replan runs outside it', async () => {
    const probe = lockProbe();
    const nowMs = Date.parse('2026-11-27T15:07:00.000Z'); // a running piece 14:30–15:30 UTC; round15 → 15:00
    const built = buildTestApp({
      now: () => nowMs, settings: settingsRow(),
      tasks: [taskRow('t1', { priority: 2 }), taskRow('k1', { status: 'backlog', sortOrder: 5 })],
      blocks: [blockRow('running', { engineKey: 'task:t1:0', startsAt: new Date('2026-11-27T14:30:00Z'), endsAt: new Date('2026-11-27T15:30:00Z') })],
      withUserLock: probe.withUserLock, replan: probe.replan,
    });
    const blocks = built.deps.repos.scheduledBlocks;
    const heldAtWrite: number[] = [];
    const update = blocks.update.bind(blocks);
    vi.spyOn(blocks, 'update').mockImplementation(async (...args) => {
      heldAtWrite.push(probe.withUserLock.held());
      return update(...args);
    });

    const out = await moveTaskOnBoardTool(toolContext(built), { taskId: 't1', column: 'backlog', position: 1 });

    expect(await stored(built, 't1')).toMatchObject({ status: 'backlog', priority: 2, sortOrder: 4, completedAt: null });
    expect(await blocks.findById('u1', 'running')).toMatchObject({
      startsAt: new Date('2026-11-27T14:30:00Z'), endsAt: new Date('2026-11-27T15:00:00Z'), pinned: true,
    });
    expect(heldAtWrite).toEqual([1]); // the piece's write ran inside the lock
    expect(probe.heldAtReplan).toEqual([0]); // the replan ran, and only after the lock was released
    expect(out).toMatchObject({ column: 'backlog', moved: true, placement: { replanned: true } });
    expect(ids(out.order)).toEqual(['t1', 'k1']);
    expect(out.task).toMatchObject({ status: 'backlog', priority: 'high', board: { column: 'backlog', position: 1 } });
  });

  it('a no-op move writes nothing and never replans', async () => {
    const built = buildTestApp({ now: () => NOW, settings: settingsRow(), tasks: board() });
    const update = vi.spyOn(built.deps.repos.tasks, 'update');
    const ctx = toolContext(built);

    const moves = [
      { taskId: 'c1', column: 'critical' as const, position: 1 },
      { taskId: 'b', column: 'high' as const, after: 'a' },
      { taskId: 'b', column: 'high' as const, before: 'c' },
      { taskId: 'c', column: 'high' as const }, // append: already last
      { taskId: 'k1', column: 'backlog' as const, position: 9 },
    ];
    for (const move of moves) {
      const out = await moveTaskOnBoardTool(ctx, move);
      expect(out, JSON.stringify(move)).not.toHaveProperty('placement');
      expect(out.moved).toBe(false);
      expect(out.column).toBe(move.column);
      expect(out.task.board?.column).toBe(move.column);
    }
    const same = await moveTaskOnBoardTool(ctx, { taskId: 'b', column: 'high', after: 'a' });
    expect(ids(same.order)).toEqual(['a', 'b', 'c']);
    expect(same.task.board).toEqual({ column: 'high', position: 2 });

    expect(update).not.toHaveBeenCalled();
    expect(built.reconcileCalls).toEqual([]);
    expect(built.emitted).toEqual([]);
  });

  it('position is clamped', async () => {
    const built = buildTestApp({ now: () => NOW, settings: settingsRow(), tasks: board() });
    const ctx = toolContext(built);

    const bottom = await moveTaskOnBoardTool(ctx, { taskId: 'l1', column: 'high', position: 99 });
    expect(await stored(built, 'l1')).toMatchObject({ priority: 2, sortOrder: 4 });
    expect(ids(bottom.order)).toEqual(['a', 'b', 'c', 'l1']);
    expect(bottom.task.board).toEqual({ column: 'high', position: 4 });

    const top = await moveTaskOnBoardTool(ctx, { taskId: 'l2', column: 'high', position: -3 });
    expect(await stored(built, 'l2')).toMatchObject({ priority: 2, sortOrder: 0 });
    expect(ids(top.order)).toEqual(['l2', 'a', 'b', 'c', 'l1']);

    // Within its own column the last slot is n + 1 with n not counting the mover: already there → no-op.
    const update = vi.spyOn(built.deps.repos.tasks, 'update');
    const stay = await moveTaskOnBoardTool(ctx, { taskId: 'l1', column: 'high', position: 6 });
    expect(stay).toMatchObject({ moved: false, task: { board: { column: 'high', position: 5 } } });
    expect(update).not.toHaveBeenCalled();
  });

  it('reports the position the task landed at, recomputed from the board, not the one asked for', async () => {
    // Equal sortOrders fall back to due-date order: an undated task inserted between two
    // sortOrder-0 tasks gets sortOrder 0 too and sorts after both.
    const built = buildTestApp({
      now: () => NOW, settings: settingsRow(),
      tasks: [
        taskRow('x', { priority: 2, dueBy: ny('2026-12-01', '17:00') }),
        taskRow('y', { priority: 2, dueBy: ny('2026-12-02', '17:00') }),
        taskRow('m', { priority: 4 }),
      ],
    });

    const out = await moveTaskOnBoardTool(toolContext(built), { taskId: 'm', column: 'high', position: 2 });

    expect(await stored(built, 'm')).toMatchObject({ priority: 2, sortOrder: 0 });
    expect(out.task.board).toEqual({ column: 'high', position: 3 });
    expect(ids(out.order)).toEqual(['x', 'y', 'm']);
  });

  it('a tie move whose patch equals the stored row is a no-op: no write, no replan, moved false', async () => {
    // x, y and m all sit at sortOrder 0 in high (the sortOrder migration's DEFAULT 0): m sorts
    // last (undated). Position 2 is the midpoint of x and y = 0, which m already has.
    const built = buildTestApp({
      now: () => NOW, settings: settingsRow(),
      tasks: [
        taskRow('x', { priority: 2, dueBy: ny('2026-12-01', '17:00') }),
        taskRow('y', { priority: 2, dueBy: ny('2026-12-02', '17:00') }),
        taskRow('m', { priority: 2 }),
      ],
    });
    const update = vi.spyOn(built.deps.repos.tasks, 'update');

    const out = await moveTaskOnBoardTool(toolContext(built), { taskId: 'm', column: 'high', position: 2 });

    expect(update).not.toHaveBeenCalled();
    expect(built.reconcileCalls).toEqual([]);
    expect(built.emitted).toEqual([]);
    expect(out).not.toHaveProperty('placement');
    expect(out).toMatchObject({ moved: false, column: 'high', task: { board: { column: 'high', position: 3 } } });
    expect(ids(out.order)).toEqual(['x', 'y', 'm']);
  });

  it('a completed task moved to a column is marked not done', async () => {
    const built = buildTestApp({
      now: () => NOW, settings: settingsRow(),
      tasks: [...board(), taskRow('d1', { priority: 2, sortOrder: 9, status: 'completed', completedAt: new Date(NOW - HOUR) })],
    });

    const out = await moveTaskOnBoardTool(toolContext(built), { taskId: 'd1', column: 'high' });

    expect(await stored(built, 'd1')).toMatchObject({ status: 'pending', completedAt: null, priority: 2, sortOrder: 4 });
    expect(out).toMatchObject({ moved: true, column: 'high', task: { status: 'pending', board: { column: 'high', position: 4 } } });
    expect(built.reconcileCalls).toHaveLength(1);
  });

  it('an archived task → bad_request; nothing written', async () => {
    const built = buildOAuthTestApp({
      now: () => NOW, settings: settingsRow(), tasks: [...board(), taskRow('z1', { priority: 2, status: 'archived' })],
    });
    const { accessToken } = await issueTokens(built);
    const update = vi.spyOn(built.deps.repos.tasks, 'update');

    const err = errorOf(await callTool(built, accessToken, 'move_task_on_board', { taskId: 'z1', column: 'high' }));

    expect(err).toMatch(/^bad_request: .*archived/);
    expect(update).not.toHaveBeenCalled();
    expect(built.reconcileCalls).toEqual([]);
  });

  it('unknown task → not_found; an anchor not in the column → bad_request; nothing written', async () => {
    const built = buildTestApp({ now: () => NOW, settings: settingsRow(), tasks: [...board(), taskRow('theirs', { userId: 'u2' })] });
    const update = vi.spyOn(built.deps.repos.tasks, 'update');
    const ctx = toolContext(built);

    await expect(moveTaskOnBoardTool(ctx, { taskId: 'nope', column: 'high' })).rejects.toMatchObject({ name: 'NotFoundError' });
    await expect(moveTaskOnBoardTool(ctx, { taskId: 'theirs', column: 'high' })).rejects.toMatchObject({ name: 'NotFoundError' });
    await expect(moveTaskOnBoardTool(ctx, { taskId: 'a', column: 'high', before: 'l1' })).rejects.toMatchObject({ name: 'BadRequestError' });
    await expect(moveTaskOnBoardTool(ctx, { taskId: 'a', column: 'high', after: 'a' })).rejects.toMatchObject({ name: 'BadRequestError' });
    expect(update).not.toHaveBeenCalled();
    expect(built.reconcileCalls).toEqual([]);
  });

  it('two of position, before and after → bad_request', async () => {
    const built = buildOAuthTestApp({ now: () => NOW, settings: settingsRow(), tasks: board() });
    const { accessToken } = await issueTokens(built);
    const update = vi.spyOn(built.deps.repos.tasks, 'update');
    const move = (args: object) => callTool(built, accessToken, 'move_task_on_board', { taskId: 'c', column: 'high', ...args });

    expect(errorOf(await move({ position: 1, before: 'a' }))).toMatch(/^bad_request: /);
    expect(errorOf(await move({ before: 'a', after: 'b' }))).toMatch(/^bad_request: /);
    expect(errorOf(await move({ position: 0, after: 'b' }))).toMatch(/^bad_request: /); // 0 is a position too
    expect(update).not.toHaveBeenCalled();

    // And through the transport a valid move works.
    expect(resultOf(await move({ position: 1 }))).toMatchObject({ column: 'high', moved: true, task: { board: { column: 'high', position: 1 } } });
  });

  it('a non-integer position is rejected by the input schema; nothing written', async () => {
    const built = buildOAuthTestApp({ now: () => NOW, settings: settingsRow(), tasks: board() });
    const { accessToken } = await issueTokens(built);
    const update = vi.spyOn(built.deps.repos.tasks, 'update');

    const err = errorOf(await callTool(built, accessToken, 'move_task_on_board', { taskId: 'c', column: 'high', position: 1.5 }));

    expect(err).toMatch(/position/);
    expect(update).not.toHaveBeenCalled();
  });

  it('a position beyond the safe-integer range is clamped like any other, and typed integer without bounds', async () => {
    const built = buildOAuthTestApp({ now: () => NOW, settings: settingsRow(), tasks: board() });
    const { accessToken } = await issueTokens(built);

    const bottom = resultOf(await callTool(built, accessToken, 'move_task_on_board', { taskId: 'a', column: 'high', position: 1e20 }));
    expect(bottom.task.board).toEqual({ column: 'high', position: 3 });
    const top = resultOf(await callTool(built, accessToken, 'move_task_on_board', { taskId: 'a', column: 'high', position: -1e20 }));
    expect(top.task.board).toEqual({ column: 'high', position: 1 });

    const list = await callMcp(built, accessToken, 'tools/list');
    const tool = (list.body.result.tools as Array<{ name: string; inputSchema: { properties: Record<string, object> } }>)
      .find((t) => t.name === 'move_task_on_board');
    expect(tool?.inputSchema.properties.position).toEqual({
      type: 'integer', description: '1-based slot in the column after the move (clamped to the column)',
    });
  });

  it('annotations: not destructive, idempotent, closed world', async () => {
    const built = buildOAuthTestApp();
    const { accessToken } = await issueTokens(built);

    const list = await callMcp(built, accessToken, 'tools/list');

    const tools = list.body.result.tools as Array<{ name: string; annotations: object }>;
    expect(tools.find((t) => t.name === 'move_task_on_board')?.annotations)
      .toEqual({ destructiveHint: false, idempotentHint: true, openWorldHint: false });
  });
});
