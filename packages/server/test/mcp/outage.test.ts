import { describe, it, expect } from 'vitest';
import type { Settings } from '@notreclaim/db';
import { GoogleTimeoutError, reconcile, type GoogleClient, type ReconcileDeps } from '@notreclaim/google';
import { buildTestApp, toolContext } from '../fakes.js';
import { makeReplan } from '../../src/replan-router.js';
import { createGoogleReachability } from '../../src/google-reachability.js';
import type { AppDeps } from '../../src/app.js';
import { createTaskTool } from '../../src/mcp/tools/tasks.js';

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
    const built = buildTestApp({ now: () => NOW, settings, replan });
    deps = built.deps;

    const result = await createTaskTool(toolContext(built, 'u1', 1000), { title: 'Write report', durationMinutes: 60 });

    expect(result.placement.replanned).toBe(true);
    expect(result.placement.blocks).toHaveLength(1);
    expect(reachability.unreachableSince('u1')).toBe(NOW);
    expect(built.emitted).toContainEqual(expect.objectContaining({
      type: 'schedule.updated', counts: expect.objectContaining({ googleDeferred: true }),
    }));
  });
});
