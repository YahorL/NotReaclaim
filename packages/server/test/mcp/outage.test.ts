import { describe, it, expect } from 'vitest';
import type { ScheduledBlock, Settings, Task, User } from '@notreclaim/db';
import { GoogleTimeoutError, reconcile, type GoogleClient, type ReconcileDeps } from '@notreclaim/google';
import { buildTestApp, toolContext } from '../fakes.js';
import { makeReplan } from '../../src/replan-router.js';
import { createGoogleReachability } from '../../src/google-reachability.js';
import type { AppDeps } from '../../src/app.js';
import {
  addSubtaskTool, completeTaskTool, createTaskTool, deleteTaskTool, GOOGLE_BROKEN_NOTE, GOOGLE_DEFERRED_NOTE, updateTaskTool,
} from '../../src/mcp/tools/tasks.js';
import { moveBlockTool, pinTaskTool, unpinBlockTool } from '../../src/mcp/tools/blocks.js';
import { moveTaskOnBoardTool } from '../../src/mcp/tools/board.js';

/**
 * The MCP tools write through the same replan as the app (afterMutation). While Google cannot be
 * reached (owner decision 2026-11-28) that replan is planned without Google instead of failing:
 * a write tool still answers, reports `replanned: true`, and shows where the task now sits in the
 * app. Real router + real reconcile; every Calendar call times out.
 */
const NOW = Date.parse('2026-11-30T13:00:00.000Z'); // Monday 08:00 in New York
const settings: Settings = {
  id: 's1', userId: 'u1', timezone: 'America/New_York',
  workingHours: [1, 2, 3, 4, 5].map((weekday) => ({ weekday, startMinute: 540, endMinute: 1020 })) as never,
  horizonDays: 7, defaultMinChunkMs: 30 * 60_000, defaultMaxChunkMs: 60 * 60_000, meetingBufferMs: 0, taskBufferMs: 0,
  requireStartToTrack: false, requireStartSince: null, dayStartMinute: 0, fillShortGaps: false, createdAt: new Date(0), updatedAt: new Date(0),
};

describe('MCP write tools while Google cannot be reached', () => {
  it('create_task succeeds: the replan settles (planned without Google) and the placement is the app\'s plan', async () => {
    const timeout = async () => { throw new GoogleTimeoutError(15_000); };
    const client = {
      listEvents: timeout, insertEvent: timeout, updateEvent: timeout, patchEvent: timeout, deleteEvent: timeout,
      calendarExists: timeout, createCalendar: timeout,
    } as unknown as GoogleClient;
    const reachability = createGoogleReachability();
    let deps!: AppDeps;
    const replan = makeReplan({
      reconcile: (userId, now, onRowFailure) => reconcile({
        client, tokens: { getAccessToken: async () => 'tok' }, users: deps.repos.users as unknown as ReconcileDeps['users'],
        scheduledBlocks: deps.repos.scheduledBlocks as unknown as ReconcileDeps['scheduledBlocks'],
        schedulingRepos: deps.repos as unknown as ReconcileDeps['schedulingRepos'], onRowFailure,
      }, userId, now),
      planLocally: async () => { throw new Error('not this path'); },
      isConnected: async () => true,
      reachability,
    });
    const built = buildTestApp({ now: () => NOW, settings, replan, googleReachability: reachability });
    deps = built.deps;

    const result = await createTaskTool(toolContext(built, 'u1', 1000), { title: 'Write report', durationMinutes: 60 });

    expect(result.placement.replanned).toBe(true);
    // The replan itself marked Google unusable, so the answer already says the calendar is behind.
    expect(result.googleNote).toEqual(expect.stringContaining("Google Calendar can't be reached"));
    expect(result.placement.blocks).toHaveLength(1);
    expect(reachability.unreachableSince('u1')).toBe(NOW);
    expect(built.emitted).toContainEqual(expect.objectContaining({
      type: 'schedule.updated', counts: expect.objectContaining({ googleDeferred: true }),
    }));
  });
});

/**
 * The hint (spec 2026-12-05-small-leftovers-design.md): while the user's planning is deferred —
 * the reachability state the web's quiet note shows (GET /auth/google/status `unreachableSince`) —
 * every tool that changes the schedule says so in a plain `googleNote`; nothing else does.
 */
describe('MCP write tools: the googleNote hint while planning is deferred', () => {
  const task = (id: string): Task => ({
    id, userId: 'u1', title: id, priority: 4, sortOrder: 0, durationMs: 2 * 3_600_000, dueBy: null, notBefore: null,
    minChunkMs: 30 * 60_000, maxChunkMs: 3_600_000, categoryId: null, status: 'pending', completedAt: null,
    createdAt: new Date(0), updatedAt: new Date(0),
  }) as Task;
  const block = (id: string, over: Partial<ScheduledBlock>): ScheduledBlock => ({
    id, userId: 'u1', taskId: 't1', habitId: null, title: 't1',
    startsAt: new Date('2026-12-01T14:00:00.000Z'), endsAt: new Date('2026-12-01T15:00:00.000Z'),
    pinned: false, googleEventId: null, googleCalendarId: null, engineKey: null, startedAt: null, stoppedAt: null,
    createdAt: new Date(0), updatedAt: new Date(0), ...over,
  });
  const setup = (unreachableSince: number | null, brokenAt: Date | null = null) => {
    const built = buildTestApp({
      users: [{
        id: 'u1', email: 'a@example.com', passwordHash: null, isAdmin: false, googleId: 'g-1', googleRefreshToken: 'enc',
        googleAuthBrokenAt: brokenAt, autoScheduledCalendarId: null, createdAt: new Date(0), updatedAt: new Date(0),
      } as User],
      now: () => NOW, settings, tasks: [task('t1'), task('t2'), task('t3'), task('t4')],
      blocks: [block('b-move', { engineKey: 'task:t1:0' }), block('b-unpin', { taskId: 't2', pinned: true, startsAt: new Date('2026-12-02T14:00:00.000Z'), endsAt: new Date('2026-12-02T15:00:00.000Z') })],
      googleReachability: { unreachableSince: () => unreachableSince },
    });
    return toolContext(built, 'u1', 1000);
  };

  const writeAll = async (ctx: ReturnType<typeof setup>): Promise<object[]> => [
      await createTaskTool(ctx, { title: 'New', durationMinutes: 30 }),
      await updateTaskTool(ctx, { taskId: 't1', title: 'Renamed' }),
      await pinTaskTool(ctx, { taskId: 't1', start: '2026-12-03T10:00' }),
      await moveBlockTool(ctx, { blockId: 'b-move', start: '2026-12-04T10:00' }),
      await unpinBlockTool(ctx, { blockId: 'b-unpin' }),
      await moveTaskOnBoardTool(ctx, { taskId: 't3', column: 'critical' }),
      await completeTaskTool(ctx, { taskId: 't3' }),
      await deleteTaskTool(ctx, { taskId: 't4' }),
  ];

  it('every schedule-changing tool carries it while Google is marked unreachable', async () => {
    const ctx = setup(NOW - 60_000);
    const results = await writeAll(ctx);
    expect(GOOGLE_DEFERRED_NOTE).toMatch(/^Google Calendar can't be reached/);
    for (const r of results) expect(r).toHaveProperty('googleNote', GOOGLE_DEFERRED_NOTE);
    // A subtask never changes the schedule: no hint.
    expect(await addSubtaskTool(ctx, { taskId: 't1', title: 'step' })).not.toHaveProperty('googleNote');
  });

  it('no hint while Google is usable (or not connected): the answers are unchanged', async () => {
    const ctx = setup(null);
    expect(await createTaskTool(ctx, { title: 'New', durationMinutes: 30 })).not.toHaveProperty('googleNote');
    expect(await deleteTaskTool(ctx, { taskId: 't4' })).toEqual({ deleted: true });
    expect(await moveTaskOnBoardTool(ctx, { taskId: 't3', column: 'critical' })).not.toHaveProperty('googleNote');
  });

  it.each([null, NOW - 60_000])('a broken grant (owner decision 2026-12-06): every schedule-changing tool says it needs reconnecting — over the unreachable note too (unreachable since %s)', async (since) => {
    const ctx = setup(since, new Date(NOW - 3_600_000));
    expect(GOOGLE_BROKEN_NOTE).toMatch(/^Google Calendar needs reconnecting in NotReclaim/);
    for (const r of await writeAll(ctx)) expect(r).toHaveProperty('googleNote', GOOGLE_BROKEN_NOTE);
    expect(await addSubtaskTool(ctx, { taskId: 't1', title: 'step' })).not.toHaveProperty('googleNote');
  });
});
