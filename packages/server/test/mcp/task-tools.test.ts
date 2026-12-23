import { describe, it, expect, vi } from 'vitest';
import type { Category, ScheduledBlock, Settings, Subtask, Task } from '@notreclaim/db';
import { buildTestApp, toolContext, tokenFor } from '../fakes.js';
import { lockProbe } from '../helpers/lock-probe.js';
import {
  addSubtaskTool, awaitReplan, completeTaskTool, createTaskTool, deleteSubtaskTool, deleteTaskTool,
  updateSubtaskTool, updateTaskTool,
} from '../../src/mcp/tools/tasks.js';
import { buildOAuthTestApp, issueTokens } from './oauth-flow.js';
import { callMcp, callTool } from './mcp-client.js';

// Fri 27 Nov 2026, 10:00 in New York (EST, UTC-5).
const NOW = Date.parse('2026-11-27T15:00:00.000Z');
const ZONE = 'America/New_York';
const MIN = 60_000;
const HOUR = 60 * MIN;
/** A UTC instant from a New York wall time in late Nov / early Dec 2026 (EST). */
const ny = (date: string, hm: string) => new Date(`${date}T${hm}:00.000-05:00`);

const taskRow = (id: string, over: Partial<Task> & { subtasks?: Subtask[] } = {}): Task => ({
  id, userId: 'u1', title: id, priority: 4, sortOrder: 0, durationMs: 2 * HOUR, dueBy: null, notBefore: null,
  minChunkMs: 30 * MIN, maxChunkMs: HOUR, categoryId: null, status: 'pending', completedAt: null,
  createdAt: new Date(0), updatedAt: new Date(0), ...over,
}) as Task;
const blockRow = (id: string, over: Partial<ScheduledBlock> = {}): ScheduledBlock => ({
  id, userId: 'u1', taskId: 't1', habitId: null, title: 't1', startsAt: ny('2026-11-28', '09:00'), endsAt: ny('2026-11-28', '10:00'),
  pinned: false, googleEventId: null, googleCalendarId: null, engineKey: null, startedAt: null, stoppedAt: null,
  createdAt: new Date(0), updatedAt: new Date(0), ...over,
});
const subtaskRow = (id: string, taskId: string, over: Partial<Subtask> = {}): Subtask => ({
  id, taskId, title: id, done: false, sortOrder: 0, createdAt: new Date(0), updatedAt: new Date(0), ...over,
});
const category = (id: string, name: string, userId = 'u1'): Category => ({
  id, userId, name, windows: null, color: null, isDefault: false, createdAt: new Date(0), updatedAt: new Date(0),
}) as Category;
const settingsRow = (over: Partial<Settings> = {}): Settings => ({
  id: 's1', userId: 'u1', timezone: ZONE,
  workingHours: [1, 2, 3, 4, 5].map((weekday) => ({ weekday, startMinute: 540, endMinute: 1020 })) as never,
  horizonDays: 7, defaultMinChunkMs: 25 * MIN, defaultMaxChunkMs: 90 * MIN, meetingBufferMs: 0, taskBufferMs: 0,
  requireStartToTrack: false, requireStartSince: null, dayStartMinute: 0, fillShortGaps: false,
  createdAt: new Date(0), updatedAt: new Date(0), ...over,
}) as Settings;

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

/** The parsed JSON a successful tools/call returned. */
function resultOf(res: { status: number; body: any }): any {
  expect(res.status).toBe(200);
  expect(res.body.result.isError).toBeUndefined();
  return JSON.parse(res.body.result.content[0].text);
}

/** The `<code>: <message>` text an `isError` tools/call returned. */
function errorOf(res: { status: number; body: any }): string {
  expect(res.status).toBe(200);
  expect(res.body.result.isError).toBe(true);
  return res.body.result.content[0].text as string;
}

const stored = (built: ReturnType<typeof buildTestApp>, id: string) => built.deps.repos.tasks.findById('u1', id);

describe('create_task', () => {
  it('create_task maps minutes and defaults priority to 4; split true uses settings chunks; split false sets min = max = duration', async () => {
    const built = buildTestApp({ now: () => NOW, settings: settingsRow() });
    const ctx = toolContext(built);

    const plain = await createTaskTool(ctx, { title: 'Write report', durationMinutes: 150 });
    expect(await stored(built, plain.task.id)).toMatchObject({
      title: 'Write report', durationMs: 150 * MIN, priority: 4, minChunkMs: 25 * MIN, maxChunkMs: 90 * MIN,
      dueBy: null, notBefore: null, categoryId: null,
    });
    expect(plain.task).toMatchObject({ title: 'Write report', priority: 'low', durationMinutes: 150, status: 'pending' });

    const overridden = await createTaskTool(ctx, {
      title: 'Read', durationMinutes: 60, priority: 'high', split: true, minChunkMinutes: 15, maxChunkMinutes: 45,
    });
    expect(await stored(built, overridden.task.id)).toMatchObject({ priority: 2, minChunkMs: 15 * MIN, maxChunkMs: 45 * MIN });

    // split: false wins over chunk minutes, as on the web (the modal hides them when unsplit).
    const whole = await createTaskTool(ctx, {
      title: 'Call', durationMinutes: 40, priority: 'critical', split: false, minChunkMinutes: 15,
    });
    expect(await stored(built, whole.task.id)).toMatchObject({ priority: 1, durationMs: 40 * MIN, minChunkMs: 40 * MIN, maxChunkMs: 40 * MIN });
  });

  it('create_task runs createTaskSchema: min chunk above max → validation_error, nothing stored', async () => {
    const built = buildOAuthTestApp({ now: () => NOW, settings: settingsRow() });
    const { accessToken } = await issueTokens(built);
    const create = vi.spyOn(built.deps.repos.tasks, 'create');

    const err = errorOf(await callTool(built, accessToken, 'create_task', {
      title: 'Bad', durationMinutes: 60, minChunkMinutes: 50, maxChunkMinutes: 20,
    }));

    expect(err).toBe('validation_error: minChunkMs: must not exceed maxChunkMs');
    expect(create).not.toHaveBeenCalled();
  });

  it('create_task resolves a category by name or id; unknown → not_found', async () => {
    const built = buildOAuthTestApp({
      now: () => NOW, settings: settingsRow(),
      categories: [category('c1', 'Deep Work'), category('c2', 'Errands'), category('c9', 'Secret', 'u2')],
    });
    const { accessToken } = await issueTokens(built);
    const create = (category: string) => callTool(built, accessToken, 'create_task', { title: 'x', durationMinutes: 30, category });

    const byName = resultOf(await create('deep work'));
    expect(byName.task.category).toEqual({ id: 'c1', name: 'Deep Work' });
    expect((await stored(built, byName.task.id))!.categoryId).toBe('c1');
    const byId = resultOf(await create('c2'));
    expect(byId.task.category).toEqual({ id: 'c2', name: 'Errands' });

    expect(errorOf(await create('Gardening'))).toMatch(/^not_found: /);
    expect(errorOf(await create('c9'))).toMatch(/^not_found: /); // another user's category
    expect(errorOf(await create('secret'))).toMatch(/^not_found: /);
  });

  it('create_task: dueBy omitted → null; date-only → 23:59 local in settings.timezone', async () => {
    const built = buildTestApp({ now: () => NOW, settings: settingsRow() });
    const ctx = toolContext(built);

    const undated = await createTaskTool(ctx, { title: 'a', durationMinutes: 30 });
    expect(undated.task.dueBy).toBeNull();
    expect((await stored(built, undated.task.id))!.dueBy).toBeNull();

    const dated = await createTaskTool(ctx, { title: 'b', durationMinutes: 30, dueBy: '2026-12-01', notBefore: '2026-11-30' });
    expect((await stored(built, dated.task.id))!.dueBy).toEqual(ny('2026-12-01', '23:59'));
    expect((await stored(built, dated.task.id))!.notBefore).toEqual(ny('2026-11-30', '00:00'));
    expect(dated.task.dueBy).toEqual({ iso: '2026-12-01T23:59:00-05:00', label: 'Tue 1 Dec 23:59' });
    expect(dated.task.notBefore).toEqual({ iso: '2026-11-30T00:00:00-05:00', label: 'Mon 30 Nov 00:00' });

    // A wall time without an offset is local; one with an offset wins.
    const timed = await createTaskTool(ctx, { title: 'c', durationMinutes: 30, dueBy: '2026-12-01T14:00', notBefore: '2026-11-30T09:00Z' });
    expect((await stored(built, timed.task.id))!.dueBy).toEqual(ny('2026-12-01', '14:00'));
    expect((await stored(built, timed.task.id))!.notBefore).toEqual(new Date('2026-11-30T09:00:00.000Z'));

    await expect(createTaskTool(ctx, { title: 'd', durationMinutes: 30, dueBy: 'next friday' }))
      .rejects.toMatchObject({ name: 'BadRequestError' });
  });

  it('create_task without settings → settings_required, nothing stored', async () => {
    const built = buildTestApp({ now: () => NOW, settings: null });
    const create = vi.spyOn(built.deps.repos.tasks, 'create');
    await expect(createTaskTool(toolContext(built), { title: 'a', durationMinutes: 30 }))
      .rejects.toMatchObject({ name: 'SettingsRequiredError' });
    expect(create).not.toHaveBeenCalled();
  });
});

describe('update_task and complete_task', () => {
  it('update_task: null clears dueBy, notBefore and category', async () => {
    const built = buildTestApp({
      now: () => NOW, settings: settingsRow(), categories: [category('c1', 'Work')],
      tasks: [taskRow('t1', { dueBy: ny('2026-12-01', '17:00'), notBefore: ny('2026-11-28', '09:00'), categoryId: 'c1' })],
    });

    const out = await updateTaskTool(toolContext(built), { taskId: 't1', dueBy: null, notBefore: null, category: null });

    expect(await stored(built, 't1')).toMatchObject({ dueBy: null, notBefore: null, categoryId: null });
    expect(out.task).toMatchObject({ dueBy: null, notBefore: null, category: null });
  });

  it('update_task changes only the fields it is given', async () => {
    const dueBy = ny('2026-12-01', '17:00');
    const built = buildTestApp({
      now: () => NOW, settings: settingsRow(), categories: [category('c1', 'Work')],
      tasks: [taskRow('t1', { title: 'Keep', dueBy, notBefore: ny('2026-11-28', '09:00'), categoryId: 'c1' })],
    });
    const ctx = toolContext(built);

    await updateTaskTool(ctx, { taskId: 't1', priority: 'medium' });
    expect(await stored(built, 't1')).toMatchObject({
      title: 'Keep', priority: 3, durationMs: 2 * HOUR, minChunkMs: 30 * MIN, maxChunkMs: HOUR, dueBy, categoryId: 'c1', status: 'pending',
    });

    await updateTaskTool(ctx, { taskId: 't1', title: 'Renamed', dueBy: '2026-12-02', category: 'WORK', minChunkMinutes: 20 });
    expect(await stored(built, 't1')).toMatchObject({
      title: 'Renamed', dueBy: ny('2026-12-02', '23:59'), categoryId: 'c1', minChunkMs: 20 * MIN, maxChunkMs: HOUR,
    });
  });

  it('update_task runs the merged chunk-order check: min above the stored max → validation_error', async () => {
    const built = buildTestApp({ now: () => NOW, settings: settingsRow(), tasks: [taskRow('t1')] });
    await expect(updateTaskTool(toolContext(built), { taskId: 't1', minChunkMinutes: 90 }))
      .rejects.toMatchObject({ name: 'ZodError' });
    expect((await stored(built, 't1'))!.minChunkMs).toBe(30 * MIN);
  });

  it('update_task durationMinutes on an unsplit task moves both chunks with it; on a split task the chunks are kept', async () => {
    const built = buildTestApp({
      now: () => NOW, settings: settingsRow(),
      tasks: [
        taskRow('whole', { durationMs: HOUR, minChunkMs: HOUR, maxChunkMs: HOUR }),
        taskRow('split', { durationMs: 2 * HOUR, minChunkMs: 30 * MIN, maxChunkMs: HOUR }),
        taskRow('whole-override', { durationMs: HOUR, minChunkMs: HOUR, maxChunkMs: HOUR }),
      ],
    });
    const ctx = toolContext(built);

    await updateTaskTool(ctx, { taskId: 'whole', durationMinutes: 90 });
    expect(await stored(built, 'whole')).toMatchObject({ durationMs: 90 * MIN, minChunkMs: 90 * MIN, maxChunkMs: 90 * MIN });

    await updateTaskTool(ctx, { taskId: 'split', durationMinutes: 180 });
    expect(await stored(built, 'split')).toMatchObject({ durationMs: 180 * MIN, minChunkMs: 30 * MIN, maxChunkMs: HOUR });

    // A chunk override means the caller is splitting it: the chunks no longer follow.
    await updateTaskTool(ctx, { taskId: 'whole-override', durationMinutes: 120, maxChunkMinutes: 60 });
    expect(await stored(built, 'whole-override')).toMatchObject({ durationMs: 120 * MIN, minChunkMs: HOUR, maxChunkMs: HOUR });
  });

  it('update_task status completed sets completedAt and ends a running piece under the lock; the replan runs outside it', async () => {
    const probe = lockProbe();
    const nowMs = Date.parse('2026-11-27T15:07:00.000Z'); // a running piece 15:00–16:00 UTC; round15 → 15:00
    const built = buildTestApp({
      now: () => nowMs, settings: settingsRow(),
      tasks: [taskRow('t1')],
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

    const out = await updateTaskTool(toolContext(built), { taskId: 't1', status: 'completed' });

    expect(await stored(built, 't1')).toMatchObject({ status: 'completed', completedAt: new Date(nowMs) });
    expect(await blocks.findById('u1', 'running')).toMatchObject({
      startsAt: new Date('2026-11-27T14:30:00Z'), endsAt: new Date('2026-11-27T15:00:00Z'), pinned: true,
    });
    expect(heldAtWrite).toEqual([1]); // the piece's write ran inside the lock
    expect(probe.heldAtReplan).toEqual([0]); // the replan ran, and only after the lock was released
    expect(out.placement.replanned).toBe(true);
    expect(out.task).toMatchObject({ status: 'completed', board: null });
  });

  it('complete_task behaves like PATCH status completed', async () => {
    const seed = () => buildTestApp({
      now: () => NOW, settings: settingsRow(), tasks: [taskRow('t1')],
      blocks: [blockRow('running', { engineKey: 'task:t1:0', startsAt: ny('2026-11-27', '09:30'), endsAt: ny('2026-11-27', '10:30') })],
    });
    const viaRoute = seed();
    const res = await viaRoute.app.inject({
      method: 'PATCH', url: '/tasks/t1', payload: { status: 'completed' },
      headers: { authorization: `Bearer ${await tokenFor(viaRoute.app)}` },
    });
    expect(res.statusCode).toBe(200);
    await vi.waitFor(() => expect(viaRoute.emitted.some((e) => e.type === 'schedule.updated')).toBe(true));

    const viaTool = seed();
    const out = await completeTaskTool(toolContext(viaTool), { taskId: 't1' });

    expect(await stored(viaTool, 't1')).toEqual(await stored(viaRoute, 't1'));
    // updatedAt is the wall-clock moment of each write (as Prisma stamps it): compared apart.
    const withoutStamp = (b: ScheduledBlock | null) => ({ ...b!, updatedAt: null });
    expect(withoutStamp(await viaTool.scheduledBlocks.findById('u1', 'running'))).toEqual(withoutStamp(await viaRoute.scheduledBlocks.findById('u1', 'running')));
    expect(viaTool.emitted).toEqual(viaRoute.emitted);
    expect(viaTool.reconcileCalls).toHaveLength(1);
    expect(out.task).toMatchObject({ id: 't1', status: 'completed' });
  });

  it('complete_task, and update_task to backlog, end a pause after Stop (decision D)', async () => {
    const paused = { pausedUntil: new Date(NOW + 20 * MIN) };
    const done = buildTestApp({ now: () => NOW, settings: settingsRow(), tasks: [taskRow('t1', paused)] });
    await completeTaskTool(toolContext(done), { taskId: 't1' });
    expect((await stored(done, 't1'))!.pausedUntil).toBeNull();
    const parked = buildTestApp({ now: () => NOW, settings: settingsRow(), tasks: [taskRow('t1', paused)] });
    await updateTaskTool(toolContext(parked), { taskId: 't1', status: 'backlog' });
    expect((await stored(parked, 't1'))!.pausedUntil).toBeNull();
  });
});

describe('waiting for the replan', () => {
  it('a write awaits the replan and reports placement; a replan slower than replanWaitMs still succeeds with replanned false', async () => {
    // A replan that places the task: the block exists only once the replan has run.
    const placing = buildTestApp({
      now: () => NOW, settings: settingsRow(), tasks: [taskRow('t1')],
      replan: async (userId) => {
        await new Promise((r) => setTimeout(r, 5));
        await placing.deps.repos.scheduledBlocks.create(userId, {
          taskId: 't1', title: 't1', startsAt: ny('2026-11-30', '09:00'), endsAt: ny('2026-11-30', '10:00'), engineKey: 'task:t1:0',
        });
        return { created: 1, updated: 0, deleted: 0, pinned: 0, removed: 0, pinnedSynced: 0, pinnedFailed: 0 };
      },
    });
    const out = await updateTaskTool(toolContext(placing, 'u1', 1_000), { taskId: 't1', priority: 'high' });
    expect(out.placement.replanned).toBe(true);
    expect(out.placement.blocks).toEqual([expect.objectContaining({
      kind: 'task', taskId: 't1', start: { iso: '2026-11-30T09:00:00-05:00', label: 'Mon 30 Nov 09:00' },
    })]);
    expect(out.task.nextBlock).toEqual(out.placement.blocks[0]);

    const gate = deferred();
    const slow = buildTestApp({ now: () => NOW, settings: settingsRow(), tasks: [taskRow('t1')], replanGate: () => gate.promise });
    const late = await updateTaskTool(toolContext(slow, 'u1', 20), { taskId: 't1', priority: 'high' });
    expect(late.placement).toEqual({ replanned: false, blocks: [] });
    expect((await stored(slow, 't1'))!.priority).toBe(2); // the write itself succeeded
    expect(slow.reconcileCalls).toHaveLength(1);
    gate.resolve();
  });

  it('awaitReplan: true when the replan settles in time, false when it does not', async () => {
    expect(await awaitReplan(Promise.resolve(), 10)).toBe(true);
    expect(await awaitReplan(new Promise<void>(() => {}), 10)).toBe(false);
  });
});

describe('delete_task', () => {
  it('delete_task → { deleted: true }, task.changed emitted, and its upcoming Google event removed (the same helper as DELETE /tasks/:id)', async () => {
    const deleteEvent = vi.fn(async () => {});
    const built = buildTestApp({
      now: () => NOW, settings: settingsRow(), tasks: [taskRow('t1')], accessToken: 'at', deleteEvent,
      // A block mirrored to Google that ends after now: deleting the task removes its event too
      // (owner decision 2026-11-27, B2c C5: upcoming and in-progress go, past ones stay).
      blocks: [blockRow('b1', { googleEventId: 'ev1', googleCalendarId: 'cal' })],
    });

    const out = await deleteTaskTool(toolContext(built), { taskId: 't1' });

    expect(out).toEqual({ deleted: true });
    expect(await stored(built, 't1')).toBeNull();
    expect(built.emitted).toContainEqual({ type: 'task.changed', userId: 'u1', taskId: 't1', action: 'deleted' });
    expect(built.reconcileCalls).toHaveLength(1);
    expect(deleteEvent.mock.calls).toEqual([['at', 'cal', 'ev1']]);
  });

  it('delete_task with Google failing: the task is still deleted and each of its upcoming events stays recorded as a pending delete', async () => {
    const deleteEvent = vi.fn(async () => { throw new Error('fetch failed'); });
    const built = buildTestApp({
      now: () => NOW, settings: settingsRow(), tasks: [taskRow('t1')], accessToken: 'at', deleteEvent,
      blocks: [
        blockRow('b1', { googleEventId: 'ev1', googleCalendarId: 'cal' }),
        blockRow('b2', { googleEventId: 'ev2', googleCalendarId: 'cal', startsAt: ny('2026-11-30', '09:00'), endsAt: ny('2026-11-30', '10:00') }),
      ],
    });

    const out = await deleteTaskTool(toolContext(built), { taskId: 't1' });
    for (let i = 0; i < 60; i++) await new Promise<void>((r) => setImmediate(r)); // the detached Google side

    expect(out).toEqual({ deleted: true });
    expect(await stored(built, 't1')).toBeNull();
    expect(deleteEvent).toHaveBeenCalled();
    expect(built.pendingDeletes.ids()).toEqual(['cal/ev1', 'cal/ev2']); // the drain retries them
  });

  it('delete_task of a task whose blocks were never mirrored makes no Google call', async () => {
    const deleteEvent = vi.fn(async () => {});
    const getAccessToken = vi.fn(async () => 'at');
    const built = buildTestApp({
      now: () => NOW, settings: settingsRow(), tasks: [taskRow('t1')], getAccessToken, deleteEvent,
      blocks: [blockRow('b1')],
    });

    expect(await deleteTaskTool(toolContext(built), { taskId: 't1' })).toEqual({ deleted: true });
    for (let i = 0; i < 60; i++) await new Promise<void>((r) => setImmediate(r));

    expect(getAccessToken).not.toHaveBeenCalled();
    expect(deleteEvent).not.toHaveBeenCalled();
    expect(built.pendingDeletes.ids()).toEqual([]);
  });
});

describe('subtask tools', () => {
  it('subtask tools emit task.changed and never replan', async () => {
    const built = buildTestApp({
      now: () => NOW, settings: settingsRow(),
      tasks: [taskRow('t1', { subtasks: [subtaskRow('s1', 't1')] })],
      subtasks: [subtaskRow('s1', 't1')],
    });
    const ctx = toolContext(built);
    const changed = { type: 'task.changed', userId: 'u1', taskId: 't1', action: 'updated' };

    const added = await addSubtaskTool(ctx, { taskId: 't1', title: 'Draft' });
    expect(added).toEqual({ id: expect.any(String), taskId: 't1', title: 'Draft', done: false });
    expect(built.emitted).toEqual([changed]);

    expect(await updateSubtaskTool(ctx, { subtaskId: 's1', done: true })).toEqual({ id: 's1', taskId: 't1', title: 's1', done: true });
    expect(await updateSubtaskTool(ctx, { subtaskId: 's1', title: 'Outline' })).toMatchObject({ title: 'Outline', done: true });
    expect(await deleteSubtaskTool(ctx, { subtaskId: 's1' })).toEqual({ deleted: true });

    expect(built.emitted).toEqual([changed, changed, changed, changed]);
    expect(built.reconcileCalls).toHaveLength(0);
  });

  it('update_subtask needs a title or done → bad_request', async () => {
    const built = buildTestApp({ now: () => NOW, settings: settingsRow(), tasks: [taskRow('t1')], subtasks: [subtaskRow('s1', 't1')] });
    await expect(updateSubtaskTool(toolContext(built), { subtaskId: 's1' })).rejects.toMatchObject({ name: 'BadRequestError' });
    expect(built.emitted).toEqual([]);
  });
});

describe('ownership', () => {
  it("another user's task or subtask → not_found", async () => {
    const built = buildOAuthTestApp({
      now: () => NOW, settings: settingsRow(),
      tasks: [taskRow('theirs', { userId: 'u2', subtasks: [subtaskRow('their-sub', 'theirs')] })],
      subtasks: [subtaskRow('their-sub', 'theirs')],
    });
    const { accessToken } = await issueTokens(built);
    const call = (name: string, args: object) => callTool(built, accessToken, name, args);

    const calls: Array<[string, object]> = [
      ['update_task', { taskId: 'theirs', title: 'mine now' }],
      ['update_task', { taskId: 'theirs', durationMinutes: 30 }],
      ['complete_task', { taskId: 'theirs' }],
      ['delete_task', { taskId: 'theirs' }],
      ['add_subtask', { taskId: 'theirs', title: 'x' }],
      ['update_subtask', { subtaskId: 'their-sub', done: true }],
      ['delete_subtask', { subtaskId: 'their-sub' }],
    ];
    for (const [name, args] of calls) expect(errorOf(await call(name, args)), name).toMatch(/^not_found: /);

    expect(await built.deps.repos.tasks.findById('u2', 'theirs')).toMatchObject({ title: 'theirs', status: 'pending' });
    expect(built.emitted.filter((e) => e.type === 'task.changed')).toEqual([]);
    expect(built.reconcileCalls).toHaveLength(0);
  });
});

describe('registration', () => {
  it('annotations per the table', async () => {
    const built = buildOAuthTestApp();
    const { accessToken } = await issueTokens(built);

    const list = await callMcp(built, accessToken, 'tools/list');

    const tools = list.body.result.tools as Array<{ name: string; annotations: object }>;
    const annotationsOf = (name: string) => tools.find((t) => t.name === name)?.annotations;
    const added = { destructiveHint: false, openWorldHint: false };
    const idempotent = { destructiveHint: false, idempotentHint: true, openWorldHint: false };
    const destructive = { destructiveHint: true, openWorldHint: false };
    expect(annotationsOf('create_task')).toEqual(added);
    expect(annotationsOf('add_subtask')).toEqual(added);
    expect(annotationsOf('update_task')).toEqual(idempotent);
    expect(annotationsOf('complete_task')).toEqual(idempotent);
    expect(annotationsOf('update_subtask')).toEqual(idempotent);
    expect(annotationsOf('delete_task')).toEqual(destructive);
    expect(annotationsOf('delete_subtask')).toEqual(destructive);
  });
});
