import { describe, it, expect, vi } from 'vitest';
import type { ScheduledBlock, Settings, Task } from '@notreclaim/db';
import { planLocally } from '@notreclaim/core';
import { makeReplan } from '../../src/replan-router.js';
import type { WithUserLock } from '../../src/user-lock.js';
import { buildTestApp, toolContext, type TestAppOptions } from '../fakes.js';
import { lockProbe } from '../helpers/lock-probe.js';
import { moveBlockTool, pinTaskTool, unpinBlockTool } from '../../src/mcp/tools/blocks.js';
import { buildOAuthTestApp, issueTokens } from './oauth-flow.js';
import { callMcp, callTool } from './mcp-client.js';

// Fri 27 Nov 2026, 10:00 in New York (EST, UTC-5).
const NOW = Date.parse('2026-11-27T15:00:00.000Z');
const ZONE = 'America/New_York';
const MIN = 60_000;
const HOUR = 60 * MIN;
/** A UTC instant from a New York wall time in late Nov 2026 (EST). */
const ny = (date: string, hm: string) => new Date(`${date}T${hm}:00.000-05:00`);

const taskRow = (id: string, over: Partial<Task> = {}): Task => ({
  id, userId: 'u1', title: `Task ${id}`, priority: 4, sortOrder: 0, durationMs: 2 * HOUR, dueBy: null, notBefore: null,
  minChunkMs: 30 * MIN, maxChunkMs: HOUR, categoryId: null, status: 'pending', completedAt: null,
  createdAt: new Date(0), updatedAt: new Date(0), ...over,
}) as Task;
/** By default an auto-placed task block tomorrow 09:00–10:00, unmirrored. */
const blockRow = (id: string, over: Partial<ScheduledBlock> = {}): ScheduledBlock => ({
  id, userId: 'u1', taskId: 't1', habitId: null, title: 'Task t1', startsAt: ny('2026-11-28', '09:00'), endsAt: ny('2026-11-28', '10:00'),
  pinned: false, googleEventId: null, googleCalendarId: null, engineKey: 'task:t1:0', startedAt: null, stoppedAt: null,
  createdAt: new Date(0), updatedAt: new Date(0), ...over,
});
/** A finished (past) block of the task: `minutes` of spent time yesterday from 09:00. */
const spentRow = (id: string, taskId: string, minutes: number): ScheduledBlock => blockRow(id, {
  taskId, title: `Task ${taskId}`, startsAt: ny('2026-11-26', '09:00'), endsAt: new Date(ny('2026-11-26', '09:00').getTime() + minutes * MIN),
});
const settingsRow = (over: Partial<Settings> = {}): Settings => ({
  id: 's1', userId: 'u1', timezone: ZONE,
  workingHours: [1, 2, 3, 4, 5].map((weekday) => ({ weekday, startMinute: 540, endMinute: 1020 })) as never,
  horizonDays: 7, defaultMinChunkMs: 25 * MIN, defaultMaxChunkMs: 90 * MIN, meetingBufferMs: 0, taskBufferMs: 0,
  requireStartToTrack: false, requireStartSince: null, dayStartMinute: 0, fillShortGaps: false,
  createdAt: new Date(0), updatedAt: new Date(0), ...over,
}) as Settings;

const SCHEDULE_AND_TASKS = { type: 'data.changed', userId: 'u1', resources: ['schedule', 'tasks'] };
const dataChanged = (emitted: { type: string }[]) => emitted.filter((e) => e.type === 'data.changed');
const flush = () => new Promise<void>((r) => setTimeout(r, 0));
const GONE = (id: string) => `Block ${id} not found — a replan may have moved or replaced it; call get_calendar for the current blocks`;

function app(opts: TestAppOptions = {}) {
  const built = buildTestApp({ now: () => NOW, settings: settingsRow(), tasks: [taskRow('t1')], ...opts });
  const blocks = built.deps.repos.scheduledBlocks;
  const allBlocks = () => blocks.listByUserInRange('u1', new Date(0), new Date('9999-12-31T23:59:59.999Z'));
  return { ...built, ctx: toolContext(built), blocks, allBlocks };
}

/**
 * A test app over a lock probe whose lock records each take, so a test knows the tool has done
 * its unlocked reads and is queued. `findById` hands out detached copies (like rows off the wire):
 * a tool that decided from an unlocked read would see stale values and fail, not pass by accident.
 */
function racing(opts: TestAppOptions = {}) {
  const probe = lockProbe();
  const calls: string[] = [];
  const withUserLock: WithUserLock = (userId, fn) => { calls.push('lock'); return probe.withUserLock(userId, fn); };
  const h = app({ withUserLock, replan: probe.replan, ...opts });
  const { scheduledBlocks, tasks } = h.deps.repos;
  const rawBlock = scheduledBlocks.findById.bind(scheduledBlocks);
  scheduledBlocks.findById = async (userId, id) => {
    const row = await rawBlock(userId, id);
    return row && { ...row };
  };
  const rawTask = tasks.findById.bind(tasks);
  tasks.findById = async (userId, id) => {
    const row = await rawTask(userId, id);
    return row && { ...row };
  };
  /** Hold u1's lock like a replan's compute + apply, until `open()`. */
  const holdLock = () => {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => { open = resolve; });
    const held = probe.withUserLock('u1', () => gate);
    return { open, held };
  };
  return { ...h, probe, calls, holdLock };
}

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

describe('pin_task', () => {
  it('pin_task defaults to the remaining time with a 15-minute floor', async () => {
    const h = app({
      tasks: [taskRow('t1'), taskRow('t2'), taskRow('t3')],
      // t1: 90 of 120 min spent → 30 left; t2: 115 spent → 5 left, floored to 15.
      blocks: [spentRow('s1', 't1', 90), spentRow('s2', 't2', 115)],
    });

    const out = await pinTaskTool(h.ctx, { taskId: 't1', start: '2026-11-28T14:00' });
    expect(await h.blocks.findById('u1', out.block.id)).toMatchObject({
      taskId: 't1', title: 'Task t1', startsAt: ny('2026-11-28', '14:00'), endsAt: ny('2026-11-28', '14:30'), pinned: true, engineKey: null,
    });
    expect(out.block).toEqual({
      id: out.block.id, kind: 'task', taskId: 't1', habitId: null, title: 'Task t1',
      start: { iso: '2026-11-28T14:00:00-05:00', label: 'Sat 28 Nov 14:00' },
      end: { iso: '2026-11-28T14:30:00-05:00', label: 'Sat 28 Nov 14:30' },
      pinned: true, started: false,
    });
    expect(out.placement).toEqual({ replanned: true, blocks: [out.block] });

    const floored = await pinTaskTool(h.ctx, { taskId: 't2', start: '2026-11-28T15:00' });
    expect(await h.blocks.findById('u1', floored.block.id)).toMatchObject({
      startsAt: ny('2026-11-28', '15:00'), endsAt: ny('2026-11-28', '15:15'),
    });

    // Nothing spent: the whole task; an explicit durationMinutes wins over the default.
    const whole = await pinTaskTool(h.ctx, { taskId: 't3', start: '2026-11-30T09:00' });
    expect(await h.blocks.findById('u1', whole.block.id)).toMatchObject({ endsAt: ny('2026-11-30', '11:00') });
    const explicit = await pinTaskTool(h.ctx, { taskId: 't1', start: '2026-11-30T13:00', durationMinutes: 45 });
    expect(await h.blocks.findById('u1', explicit.block.id)).toMatchObject({ endsAt: ny('2026-11-30', '13:45') });

    expect(dataChanged(h.emitted)).toEqual([SCHEDULE_AND_TASKS, SCHEDULE_AND_TASKS, SCHEDULE_AND_TASKS, SCHEDULE_AND_TASKS]);
    expect(h.reconcileCalls).toHaveLength(4);
  });

  it('pin_task with no time left and no durationMinutes → bad_request asking for durationMinutes', async () => {
    const h = app({ blocks: [spentRow('s1', 't1', 120)] });

    await expect(pinTaskTool(h.ctx, { taskId: 't1', start: '2026-11-28T14:00' })).rejects.toMatchObject({
      name: 'BadRequestError', message: expect.stringMatching(/has no time left — pass durationMinutes explicitly$/),
    });
    expect((await h.allBlocks()).map((b) => b.id)).toEqual(['s1']);
    expect(h.emitted).toEqual([]);
    expect(h.reconcileCalls).toEqual([]);

    // With durationMinutes it pins.
    const out = await pinTaskTool(h.ctx, { taskId: 't1', start: '2026-11-28T14:00', durationMinutes: 30 });
    expect(out.block).toMatchObject({ taskId: 't1', end: { iso: '2026-11-28T14:30:00-05:00' } });
  });

  it('pin_task default: a running Started block of the task covers its whole length (the elapsed part is not spent yet)', async () => {
    // 120 min task; Started 09:30–10:30 today, now 10:00: 30 min elapsed (not finished → not spent)
    // and 30 to come. Planning counts the block's full 60 min, so 60 are left to pin — not 90.
    const h = app({
      blocks: [blockRow('run', {
        startsAt: ny('2026-11-27', '09:30'), endsAt: ny('2026-11-27', '10:30'), startedAt: ny('2026-11-27', '09:30'), pinned: true, engineKey: null,
      })],
    });

    const out = await pinTaskTool(h.ctx, { taskId: 't1', start: '2026-11-28T14:00' });

    expect(await h.blocks.findById('u1', out.block.id)).toMatchObject({ startsAt: ny('2026-11-28', '14:00'), endsAt: ny('2026-11-28', '15:00') });
  });

  it('pin_task default: Started blocks ahead (inside and beyond the horizon) and hand-placed ones ahead are subtracted; auto pieces and an ended Started block are not (twice)', async () => {
    const h = app({
      tasks: [taskRow('t1', { durationMs: 4 * HOUR })],
      blocks: [
        // Ended Started block: 30 min spent, counted once (as spent).
        blockRow('done', { startsAt: ny('2026-11-26', '09:00'), endsAt: ny('2026-11-26', '09:30'), startedAt: ny('2026-11-26', '09:00'), pinned: true, engineKey: null }),
        // Started block still ahead (Start snapped it a few minutes into the future): 45 min.
        blockRow('ahead', { startsAt: ny('2026-11-27', '10:05'), endsAt: ny('2026-11-27', '10:50'), startedAt: ny('2026-11-27', '09:58'), pinned: true, engineKey: null }),
        // A Started block dragged beyond the 7-day horizon: 30 min.
        blockRow('far', { startsAt: ny('2026-12-10', '09:00'), endsAt: ny('2026-12-10', '09:30'), startedAt: ny('2026-11-27', '09:00'), pinned: true, engineKey: null }),
        // A hand-placed block ahead: 15 min.
        blockRow('pin', { startsAt: ny('2026-11-30', '09:00'), endsAt: ny('2026-11-30', '09:15'), pinned: true, engineKey: null }),
        // An auto piece ahead: the replan may move or drop it, so it is not subtracted.
        blockRow('auto', { startsAt: ny('2026-11-30', '11:00'), endsAt: ny('2026-11-30', '12:00') }),
      ],
    });

    const out = await pinTaskTool(h.ctx, { taskId: 't1', start: '2026-11-28T14:00' });

    // 240 − 30 spent − 45 − 30 − 15 = 120 min.
    expect(await h.blocks.findById('u1', out.block.id)).toMatchObject({ startsAt: ny('2026-11-28', '14:00'), endsAt: ny('2026-11-28', '16:00') });
  });

  it('pin_task default with manual tracking: an un-started finished block is not spent; a running Started one is subtracted', async () => {
    const h = app({
      settings: settingsRow({ requireStartToTrack: true }),
      blocks: [
        spentRow('s1', 't1', 60), // never Started: not spent in manual tracking
        blockRow('run', {
          startsAt: ny('2026-11-27', '09:45'), endsAt: ny('2026-11-27', '10:15'), startedAt: ny('2026-11-27', '09:45'), pinned: true, engineKey: null,
        }),
      ],
    });

    const out = await pinTaskTool(h.ctx, { taskId: 't1', start: '2026-11-28T14:00' });

    expect(await h.blocks.findById('u1', out.block.id)).toMatchObject({ endsAt: ny('2026-11-28', '15:30') }); // 120 − 30
  });

  it('pin_task default counts the time left in whole seconds: less than one is none, and a longer rest carries no fraction', async () => {
    const spentMs = (ms: number) => [blockRow('s1', { startsAt: ny('2026-11-26', '09:00'), endsAt: new Date(ny('2026-11-26', '09:00').getTime() + ms) })];
    const none = app({ blocks: spentMs(120 * MIN - 142) });
    await expect(pinTaskTool(none.ctx, { taskId: 't1', start: '2026-11-28T14:00' })).rejects.toMatchObject({
      name: 'BadRequestError', message: expect.stringMatching(/\(120 of 120 minutes spent\) has no time left/),
    });
    expect(await none.allBlocks()).toHaveLength(1);

    // 60 minutes spent and the rest but 142 ms placed by hand.
    const placed = app({ blocks: [spentRow('s1', 't1', 60), blockRow('p', { pinned: true, endsAt: new Date(ny('2026-11-28', '10:00').getTime() - 142) })] });
    await expect(pinTaskTool(placed.ctx, { taskId: 't1', start: '2026-11-28T14:00' })).rejects.toMatchObject({
      name: 'BadRequestError', message: expect.stringMatching(/already running or placed by hand/),
    });

    const rest = app({ blocks: spentMs(60 * MIN + 143) });
    const out = await pinTaskTool(rest.ctx, { taskId: 't1', start: '2026-11-28T14:00' });
    expect(await rest.blocks.findById('u1', out.block.id)).toMatchObject({ endsAt: new Date(ny('2026-11-28', '15:00').getTime() - 1000) });
  });

  it('pin_task default: everything left is running or placed by hand → bad_request saying so, nothing created', async () => {
    const h = app({
      blocks: [
        spentRow('s1', 't1', 60),
        blockRow('run', {
          startsAt: ny('2026-11-27', '09:30'), endsAt: ny('2026-11-27', '10:30'), startedAt: ny('2026-11-27', '09:30'), pinned: true, engineKey: null,
        }),
      ],
    });
    const create = vi.spyOn(h.blocks, 'create');

    await expect(pinTaskTool(h.ctx, { taskId: 't1', start: '2026-11-28T14:00' })).rejects.toMatchObject({
      name: 'BadRequestError',
      message: expect.stringMatching(/already running or placed by hand.*pass durationMinutes explicitly/),
    });
    expect(create).not.toHaveBeenCalled();
    expect(h.emitted).toEqual([]);
    expect(h.reconcileCalls).toEqual([]);
  });

  it('pin_task in manual tracking: an ended slot keeps pin_task\'s own past-start wording (its check runs before the sweep guard)', async () => {
    const h = app({ settings: settingsRow({ requireStartToTrack: true }) });

    await expect(pinTaskTool(h.ctx, { taskId: 't1', start: '2026-11-27T08:00', durationMinutes: 30 }))
      .rejects.toMatchObject({ name: 'BadRequestError', message: expect.stringContaining('is in the past') });
  });

  it('pin_task default is capped at one week, like an explicit durationMinutes', async () => {
    const h = app({ tasks: [taskRow('t1', { durationMs: 8 * 24 * HOUR })] });

    const out = await pinTaskTool(h.ctx, { taskId: 't1', start: '2026-11-28T14:00' });

    expect(await h.blocks.findById('u1', out.block.id)).toMatchObject({
      startsAt: ny('2026-11-28', '14:00'), endsAt: ny('2026-12-05', '14:00'), // 10 080 min
    });
  });

  it.each([
    ['a start in the past', {}, { start: '2026-11-27T09:59' }],
    ['a date-only start', {}, { start: '2026-11-28' }],
    ['a completed task', { status: 'completed' }, {}],
    ['an archived task', { status: 'archived' }, {}],
    ['a backlog task', { status: 'backlog' }, {}],
    ['a backlog task (default length)', { status: 'backlog' }, { durationMinutes: undefined }],
    ['a zero duration (direct call; the tool schema demands ≥ 1)', {}, { durationMinutes: 0 }],
    ['a completed task (default length)', { status: 'completed' }, { durationMinutes: undefined }],
  ] as const)('pin_task rejects %s', async (_name, task, input) => {
    const h = app({ tasks: [taskRow('t1', task as Partial<Task>)] });
    const create = vi.spyOn(h.blocks, 'create');

    await expect(pinTaskTool(h.ctx, { taskId: 't1', start: '2026-11-28T14:00', durationMinutes: 30, ...input }))
      .rejects.toMatchObject({ name: 'BadRequestError' });
    expect(create).not.toHaveBeenCalled();
    expect(h.emitted).toEqual([]);
    expect(h.reconcileCalls).toEqual([]);
  });

  it('pin_task: the task completed while the call waited for the lock → rejected, nothing created', async () => {
    const h = racing();
    const create = vi.spyOn(h.blocks, 'create');
    const { open, held } = h.holdLock();

    const pending = pinTaskTool(h.ctx, { taskId: 't1', start: '2026-11-28T14:00' });
    await vi.waitFor(() => expect(h.calls).toEqual(['lock'])); // read the task unlocked, now queued
    await h.deps.repos.tasks.update('u1', 't1', { status: 'completed' });
    open();
    await held;

    await expect(pending).rejects.toMatchObject({ name: 'BadRequestError', message: expect.stringContaining('completed') });
    expect(create).not.toHaveBeenCalled();
    expect(await h.allBlocks()).toEqual([]);
    expect(h.probe.withUserLock.held()).toBe(0);
    await flush();
    expect(h.probe.heldAtReplan).toEqual([]);
    expect(h.emitted).toEqual([]);
  });
});

describe('move_block', () => {
  it('move_block keeps the length when end is omitted and pins the block (drag-commit shape)', async () => {
    const getAccessToken = vi.fn(async () => 'at');
    const h = app({ blocks: [blockRow('b1', { googleEventId: 'ev1', googleCalendarId: 'cal' })], getAccessToken });
    const update = vi.spyOn(h.blocks, 'update');

    const out = await moveBlockTool(h.ctx, { blockId: 'b1', start: '2026-11-28T13:30' });

    // Both ends and pinned: true, exactly what InteractiveBlock's drag commit sends.
    expect(update.mock.calls).toEqual([['u1', 'b1', { startsAt: ny('2026-11-28', '13:30'), endsAt: ny('2026-11-28', '14:30'), pinned: true }]]);
    expect(await h.blocks.findById('u1', 'b1')).toMatchObject({ startsAt: ny('2026-11-28', '13:30'), endsAt: ny('2026-11-28', '14:30'), pinned: true });
    expect(out.block).toMatchObject({
      id: 'b1', kind: 'task', taskId: 't1', pinned: true,
      start: { iso: '2026-11-28T13:30:00-05:00' }, end: { iso: '2026-11-28T14:30:00-05:00' },
    });
    expect(out.placement).toEqual({ replanned: true, blocks: [out.block] });
    expect(getAccessToken).not.toHaveBeenCalled(); // a drag never looks up a token

    // An explicit end sets the length.
    await moveBlockTool(h.ctx, { blockId: 'b1', start: '2026-11-28T13:30', end: '2026-11-28T15:00' });
    expect(await h.blocks.findById('u1', 'b1')).toMatchObject({ startsAt: ny('2026-11-28', '13:30'), endsAt: ny('2026-11-28', '15:00') });

    expect(dataChanged(h.emitted)).toEqual([SCHEDULE_AND_TASKS, SCHEDULE_AND_TASKS]);
    expect(h.reconcileCalls).toHaveLength(2);
  });

  it.each([
    ['a habit block', blockRow('b1', { taskId: null, habitId: 'h1', engineKey: 'habit:h1:0' }), { start: '2026-11-28T13:30' }, 'Only task blocks can be moved'],
    ['end = start', blockRow('b1'), { start: '2026-11-28T13:30', end: '2026-11-28T13:30' }, 'must be after start'],
    ['end before start', blockRow('b1'), { start: '2026-11-28T13:30', end: '2026-11-28T13:00' }, 'must be after start'],
    // Tracked time: moving it would erase, relocate or fabricate spent time.
    ['a finished block', blockRow('b1', { startsAt: ny('2026-11-26', '09:00'), endsAt: ny('2026-11-26', '10:00') }),
      { start: '2026-11-28T13:30' }, 'has already begun'],
    ['a running block (begun, not Started)', blockRow('b1', { startsAt: ny('2026-11-27', '09:30'), endsAt: ny('2026-11-27', '10:30') }),
      { start: '2026-11-28T13:30' }, 'has already begun'],
    ['a Started block still to come', blockRow('b1', { startedAt: ny('2026-11-27', '09:55') }),
      { start: '2026-11-28T13:30' }, 'tracked work and stays where it is'],
    ['a past new start (end after now)', blockRow('b1'), { start: '2026-11-27T09:59', end: '2026-11-27T11:00' }, 'is in the past'],
    ['a past new start (kept length)', blockRow('b1'), { start: '2026-11-27T08:00' }, 'is in the past'],
    ['a date-only start', blockRow('b1'), { start: '2026-11-28' }, 'without a time of day'],
  ] as const)('move_block rejects %s', async (_name, block, input, message) => {
    const h = app({ blocks: [block] });
    const update = vi.spyOn(h.blocks, 'update');

    await expect(moveBlockTool(h.ctx, { blockId: 'b1', ...input }))
      .rejects.toMatchObject({ name: 'BadRequestError', message: expect.stringContaining(message) });
    expect(update).not.toHaveBeenCalled();
    expect(await h.blocks.findById('u1', 'b1')).toMatchObject({ startsAt: block.startsAt, endsAt: block.endsAt, pinned: false });
    expect(h.emitted).toEqual([]);
    expect(h.reconcileCalls).toEqual([]);
  });

  it('move_block accepts a new start exactly at now', async () => {
    const h = app({ blocks: [blockRow('b1')] });

    const out = await moveBlockTool(h.ctx, { blockId: 'b1', start: '2026-11-27T10:00' });

    expect(await h.blocks.findById('u1', 'b1')).toMatchObject({ startsAt: ny('2026-11-27', '10:00'), endsAt: ny('2026-11-27', '11:00'), pinned: true });
    expect(out.block).toMatchObject({ id: 'b1', pinned: true, start: { iso: '2026-11-27T10:00:00-05:00' } });
    expect(dataChanged(h.emitted)).toEqual([SCHEDULE_AND_TASKS]);
  });

  it("move_block caps the block's length at one week, as pin_task does", async () => {
    const h = app({ blocks: [blockRow('b1')] });
    const update = vi.spyOn(h.blocks, 'update');

    // One week + 1 minute: rejected, nothing written.
    await expect(moveBlockTool(h.ctx, { blockId: 'b1', start: '2026-11-28T13:30', end: '2026-12-05T13:31' }))
      .rejects.toMatchObject({ name: 'BadRequestError', message: expect.stringContaining('at most 10080 minutes') });
    expect(update).not.toHaveBeenCalled();
    expect(await h.blocks.findById('u1', 'b1')).toMatchObject({ startsAt: ny('2026-11-28', '09:00'), endsAt: ny('2026-11-28', '10:00'), pinned: false });
    expect(h.emitted).toEqual([]);
    expect(h.reconcileCalls).toEqual([]);

    // Exactly one week: accepted.
    await moveBlockTool(h.ctx, { blockId: 'b1', start: '2026-11-28T13:30', end: '2026-12-05T13:30' });
    expect(await h.blocks.findById('u1', 'b1')).toMatchObject({ startsAt: ny('2026-11-28', '13:30'), endsAt: ny('2026-12-05', '13:30'), pinned: true });
  });

  it('move_block on a block a replan removed while waiting → error naming get_calendar', async () => {
    const h = racing({ blocks: [blockRow('b1')] });
    const update = vi.spyOn(h.blocks, 'update');
    const { open, held } = h.holdLock();

    const pending = moveBlockTool(h.ctx, { blockId: 'b1', start: '2026-11-28T13:30' });
    await vi.waitFor(() => expect(h.calls).toEqual(['lock'])); // peeked, now queued behind the replan
    await h.blocks.delete('u1', 'b1'); // the replan replaces the block
    open();
    await held;

    await expect(pending).rejects.toMatchObject({ name: 'NotFoundError', message: GONE('b1') });
    expect(update).not.toHaveBeenCalled();
    expect(await h.allBlocks()).toEqual([]);
    expect(h.probe.withUserLock.held()).toBe(0);
    await flush();
    expect(h.probe.heldAtReplan).toEqual([]);
    expect(h.emitted).toEqual([]);
  });
});

describe('unpin_block', () => {
  it('unpin_block: an unkeyed, not-begun block → mode removed (row and event gone); a keyed block → mode unpinned', async () => {
    const deleteEvent = vi.fn(async () => {});
    const h = app({
      accessToken: 'at', deleteEvent,
      blocks: [
        blockRow('hand', { pinned: true, engineKey: null, googleEventId: 'ev1', googleCalendarId: 'cal' }),
        blockRow('keyed', { pinned: true, engineKey: 'task:t1:1', startsAt: ny('2026-11-30', '09:00'), endsAt: ny('2026-11-30', '10:00') }),
      ],
    });

    const removed = await unpinBlockTool(h.ctx, { blockId: 'hand' });
    expect(removed).toEqual({ mode: 'removed', placement: { replanned: true, blocks: [expect.objectContaining({ id: 'keyed' })] } });
    expect(await h.blocks.findById('u1', 'hand')).toBeNull();
    expect(deleteEvent).toHaveBeenCalledWith('at', 'cal', 'ev1');

    const unpinned = await unpinBlockTool(h.ctx, { blockId: 'keyed' });
    expect(unpinned).toEqual({
      mode: 'unpinned', placement: { replanned: true, blocks: [expect.objectContaining({ id: 'keyed', pinned: false })] },
    });
    expect(await h.blocks.findById('u1', 'keyed')).toMatchObject({ pinned: false, engineKey: 'task:t1:1' });
    expect(deleteEvent).toHaveBeenCalledTimes(1);

    expect(dataChanged(h.emitted)).toEqual([SCHEDULE_AND_TASKS, SCHEDULE_AND_TASKS]);
    expect(h.reconcileCalls).toHaveLength(2);
  });

  it('unpin_block (removed) on a task held by a running Started block: its time is planned again only once that block ends', async () => {
    // Core's hold (assemble.ts heldTaskIds): while a Started block runs or lies ahead, the task
    // gets no more than its un-pinned pieces already planned ahead — a removed hand-placed block
    // was coverage, never "planned ahead", so its hour waits for the block-end replan.
    let clock = NOW;
    let built!: ReturnType<typeof app>;
    const inner = makeReplan({
      reconcile: async () => { throw new Error('not connected'); },
      planLocally: (userId, now, report) => planLocally({
        settings: built.settings, calendarEvents: built.calendarEvents, tasks: built.deps.repos.tasks,
        habits: { listByUser: async () => [] }, scheduledBlocks: built.scheduledBlocks, categories: { listByUser: async () => [] },
      }, built.scheduledBlocks, userId, now, undefined, report),
      isConnected: async () => false,
    });
    built = app({
      now: () => clock,
      replan: inner,
      blocks: [
        // Started at 09:30 today, running until 10:30 (keyed: it was an auto piece).
        blockRow('s', { pinned: true, startedAt: ny('2026-11-27', '09:30'), startsAt: ny('2026-11-27', '09:30'), endsAt: ny('2026-11-27', '10:30') }),
        blockRow('hand', { pinned: true, engineKey: null, startsAt: ny('2026-11-30', '09:00'), endsAt: ny('2026-11-30', '10:00') }),
      ],
    });
    const h = built;

    const removed = await unpinBlockTool(h.ctx, { blockId: 'hand' });
    expect(removed.mode).toBe('removed');
    expect(removed.placement.replanned).toBe(true);
    expect((await h.allBlocks()).map((b) => b.id)).toEqual(['s']); // held: nothing re-placed yet

    clock = ny('2026-11-27', '10:31').getTime(); // the Started block has ended (the wake-up's replan)
    await h.deps.replan('u1', clock);
    const after = (await h.allBlocks()).filter((b) => b.id !== 's');
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ taskId: 't1', pinned: false, startedAt: null });
    expect(after[0]!.endsAt.getTime() - after[0]!.startsAt.getTime()).toBe(HOUR);
  });

  it('unpin_block: an unkeyed block that has begun stays (mode unpinned): it is tracked history', async () => {
    const deleteEvent = vi.fn(async () => {});
    const h = app({
      accessToken: 'at', deleteEvent,
      blocks: [blockRow('b1', { pinned: true, engineKey: null, startsAt: ny('2026-11-27', '09:30'), endsAt: ny('2026-11-27', '10:30') })],
    });

    expect(await unpinBlockTool(h.ctx, { blockId: 'b1' })).toMatchObject({ mode: 'unpinned' });
    expect(await h.blocks.findById('u1', 'b1')).toMatchObject({ pinned: false });
    expect(deleteEvent).not.toHaveBeenCalled();
  });

  it.each([
    ['a Started block', blockRow('b1', { pinned: true, engineKey: null, startedAt: ny('2026-11-27', '09:55') }), 'started'],
    ['a habit block', blockRow('b1', { taskId: null, habitId: 'h1', pinned: true, engineKey: null }), 'Only task blocks can be unpinned'],
  ] as const)('unpin_block rejects %s', async (_name, block, message) => {
    const getAccessToken = vi.fn(async () => 'at');
    const h = app({ blocks: [block], getAccessToken });
    const update = vi.spyOn(h.blocks, 'update');
    const remove = vi.spyOn(h.blocks, 'delete');

    await expect(unpinBlockTool(h.ctx, { blockId: 'b1' }))
      .rejects.toMatchObject({ name: 'BadRequestError', message: expect.stringContaining(message) });
    expect(update).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect(getAccessToken).not.toHaveBeenCalled();
    expect(await h.blocks.findById('u1', 'b1')).toMatchObject({ pinned: true });
    expect(h.emitted).toEqual([]);
    expect(h.reconcileCalls).toEqual([]);
  });
});

describe('the lock rule', () => {
  it.each([
    // An explicit length: the fixture's two pinned blocks already cover t1's two hours (no default left).
    ['pin_task', (ctx: ReturnType<typeof app>['ctx']) => pinTaskTool(ctx, { taskId: 't1', start: '2026-11-28T14:00', durationMinutes: 60 })],
    ['move_block', (ctx: ReturnType<typeof app>['ctx']) => moveBlockTool(ctx, { blockId: 'b1', start: '2026-11-28T13:30' })],
    ['unpin_block (removed)', (ctx: ReturnType<typeof app>['ctx']) => unpinBlockTool(ctx, { blockId: 'b1' })],
    ['unpin_block (unpinned)', (ctx: ReturnType<typeof app>['ctx']) => unpinBlockTool(ctx, { blockId: 'keyed' })],
  ] as const)('every block tool calls afterMutation only after the lock is released: %s', async (_name, run) => {
    const probe = lockProbe();
    const h = app({
      withUserLock: probe.withUserLock, replan: probe.replan,
      blocks: [blockRow('b1', { pinned: true, engineKey: null }), blockRow('keyed', { pinned: true })],
    });

    await run(h.ctx);

    expect(probe.heldAtReplan).toEqual([0]);
    expect(dataChanged(h.emitted)).toEqual([SCHEDULE_AND_TASKS]);
  });
});

describe('over the transport', () => {
  it("another user's block → not_found naming get_calendar; another user's task → the task's not_found", async () => {
    const built = buildOAuthTestApp({
      now: () => NOW, settings: settingsRow(),
      tasks: [taskRow('theirs', { userId: 'u2' })],
      blocks: [blockRow('their-block', { userId: 'u2', taskId: 'theirs' })],
    });
    const { accessToken } = await issueTokens(built);
    const call = (name: string, args: object) => callTool(built, accessToken, name, args);

    expect(errorOf(await call('move_block', { blockId: 'their-block', start: '2026-11-28T13:30' }))).toBe(`not_found: ${GONE('their-block')}`);
    expect(errorOf(await call('unpin_block', { blockId: 'their-block' }))).toBe(`not_found: ${GONE('their-block')}`);
    expect(errorOf(await call('pin_task', { taskId: 'theirs', start: '2026-11-28T14:00', durationMinutes: 30 })))
      .toBe('not_found: Task theirs not found');

    expect(await built.deps.repos.scheduledBlocks.findById('u2', 'their-block')).toMatchObject({ startsAt: ny('2026-11-28', '09:00') });
    expect(built.emitted).toEqual([]);
    expect(built.reconcileCalls).toHaveLength(0);
  });

  it('pin_task over the transport answers the block and its placement', async () => {
    const built = buildOAuthTestApp({ now: () => NOW, settings: settingsRow(), tasks: [taskRow('t1')] });
    const { accessToken } = await issueTokens(built);

    const out = resultOf(await callTool(built, accessToken, 'pin_task', { taskId: 't1', start: '2026-11-28T14:00', durationMinutes: 30 }));

    expect(out.block).toMatchObject({ taskId: 't1', pinned: true, start: { label: 'Sat 28 Nov 14:00' }, end: { label: 'Sat 28 Nov 14:30' } });
    expect(out.placement).toEqual({ replanned: true, blocks: [out.block] });
  });

  it('annotations per the table', async () => {
    const built = buildOAuthTestApp();
    const { accessToken } = await issueTokens(built);

    const list = await callMcp(built, accessToken, 'tools/list');

    const tools = list.body.result.tools as Array<{ name: string; annotations: object }>;
    const annotationsOf = (name: string) => tools.find((t) => t.name === name)?.annotations;
    expect(annotationsOf('pin_task')).toEqual({ destructiveHint: false, openWorldHint: false });
    expect(annotationsOf('move_block')).toEqual({ destructiveHint: false, idempotentHint: true, openWorldHint: false });
    expect(annotationsOf('unpin_block')).toEqual({ destructiveHint: false, idempotentHint: true, openWorldHint: false });
    // Decision 2026-11-30: the text points a started block to Stop.
    const unpin = (list.body.result.tools as Array<{ name: string; description: string }>).find((t) => t.name === 'unpin_block');
    expect(unpin?.description).toMatch(/started block cannot be unpinned.*use Stop in the app/);
    // Unlike the planner's ×, unpinning records no "not here": the slot is not avoided (owner decision).
    expect(unpin?.description).toMatch(/does not mark the slot as unwanted.*may pick the same time again/);
    // pin_task's default (fix of the Started-block double-booking) is described as it now works.
    const pin = (list.body.result.tools as Array<{ name: string; description: string }>).find((t) => t.name === 'pin_task');
    expect(pin?.description).toMatch(/not already running or placed by hand/);
  });
});
