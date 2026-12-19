import { describe, it, expect, vi } from 'vitest';
import type { Settings, Task } from '@notreclaim/db';
import { toolContext } from '../fakes.js';
import { createTaskTool, updateTaskTool } from '../../src/mcp/tools/tasks.js';
import { buildOAuthTestApp, issueTokens } from './oauth-flow.js';
import { callMcp, callTool } from './mcp-client.js';

// The task tools call the same service as PATCH/POST /tasks, so the piece limit (checked there on
// the merged row) binds them too; the title limit is also on the tool's own input shape.

const NOW = Date.parse('2026-11-27T15:00:00.000Z');
const MIN = 60_000;
const HOUR = 60 * MIN;
const TOO_MANY = 'validation_error: minChunkMs: must be at least durationMs / 200 (a task is cut into at most 200 pieces)';

const taskRow = (over: Partial<Task> = {}): Task => ({
  id: 't1', userId: 'u1', title: 't1', priority: 4, sortOrder: 0, durationMs: 2 * HOUR, dueBy: null, notBefore: null,
  minChunkMs: 30 * MIN, maxChunkMs: HOUR, categoryId: null, status: 'pending', completedAt: null, pausedUntil: null,
  createdAt: new Date(0), updatedAt: new Date(0), ...over,
}) as Task;
const settingsRow = (over: Partial<Settings> = {}): Settings => ({
  id: 's1', userId: 'u1', timezone: 'America/New_York',
  workingHours: [1, 2, 3, 4, 5].map((weekday) => ({ weekday, startMinute: 540, endMinute: 1020 })) as never,
  horizonDays: 7, defaultMinChunkMs: 25 * MIN, defaultMaxChunkMs: 90 * MIN, meetingBufferMs: 0, taskBufferMs: 0,
  requireStartToTrack: false, requireStartSince: null, dayStartMinute: 0, fillShortGaps: false,
  createdAt: new Date(0), updatedAt: new Date(0), ...over,
}) as Settings;

function errorOf(res: { status: number; body: any }): string {
  expect(res.status).toBe(200);
  expect(res.body.result.isError).toBe(true);
  return res.body.result.content[0].text as string;
}

describe('MCP task tools: the piece limit', () => {
  it('create_task: a week at the 25-minute default min chunk (404 pieces) is refused, nothing stored; 51-minute chunks (198) are created', async () => {
    const built = buildOAuthTestApp({ now: () => NOW, settings: settingsRow() });
    const { accessToken } = await issueTokens(built);
    const create = vi.spyOn(built.deps.repos.tasks, 'create');
    expect(errorOf(await callTool(built, accessToken, 'create_task', { title: 'Big', durationMinutes: 10_080 }))).toBe(TOO_MANY);
    expect(create).not.toHaveBeenCalled();
    const ok = await createTaskTool(toolContext(built), { title: 'Big', durationMinutes: 10_080, minChunkMinutes: 51, maxChunkMinutes: 120 });
    expect(ok.task.durationMinutes).toBe(10_080);
    // split: false is one piece whatever the size.
    await createTaskTool(toolContext(built), { title: 'One', durationMinutes: 10_080, split: false });
  });

  it('update_task: a duration making more than 200 pieces with the stored min is refused; a title-only update of a row stored past the limit works', async () => {
    const built = buildOAuthTestApp({
      now: () => NOW, settings: settingsRow(),
      tasks: [taskRow(), taskRow({ id: 't2', title: 'x'.repeat(600), durationMs: 10_000 * MIN, minChunkMs: MIN, maxChunkMs: MIN })],
    });
    const { accessToken } = await issueTokens(built);
    // t1: 30-min chunks; 200 × 30 min = 6000 min is the most.
    expect(errorOf(await callTool(built, accessToken, 'update_task', { taskId: 't1', durationMinutes: 6001 }))).toBe(TOO_MANY);
    expect(await built.deps.repos.tasks.findById('u1', 't1')).toMatchObject({ durationMs: 2 * HOUR });
    await updateTaskTool(toolContext(built), { taskId: 't1', durationMinutes: 6000 });
    // t2 (10,000 pieces, a 600-character title): other fields still save, the stored sizes are kept.
    await updateTaskTool(toolContext(built), { taskId: 't2', title: 'Renamed' });
    await updateTaskTool(toolContext(built), { taskId: 't2', priority: 'high', status: 'backlog' });
    expect(await built.deps.repos.tasks.findById('u1', 't2')).toMatchObject({
      title: 'Renamed', durationMs: 10_000 * MIN, minChunkMs: MIN, maxChunkMs: MIN, priority: 2,
    });
    expect(errorOf(await callTool(built, accessToken, 'update_task', { taskId: 't2', minChunkMinutes: 2, maxChunkMinutes: 60 }))).toBe(TOO_MANY);
  });
});

describe('MCP create_task with settings defaults stored past the chunk limit', () => {
  it('uses the limit (7 days) for a 30-day default max instead of refusing the call', async () => {
    const built = buildOAuthTestApp({ now: () => NOW, settings: settingsRow({ defaultMaxChunkMs: 30 * 24 * HOUR }) });
    const made = await createTaskTool(toolContext(built), { title: 'T', durationMinutes: 120 });
    expect(await built.deps.repos.tasks.findById('u1', made.task.id)).toMatchObject({ minChunkMs: 25 * MIN, maxChunkMs: 7 * 24 * HOUR });
  });
});

describe('MCP task tools: the title limit', () => {
  it('create_task, update_task and add_subtask take at most 500 characters (after trimming)', async () => {
    const built = buildOAuthTestApp({ now: () => NOW, settings: settingsRow(), tasks: [taskRow()] });
    const { accessToken } = await issueTokens(built);
    for (const [name, args] of [
      ['create_task', { title: 'x'.repeat(501), durationMinutes: 30 }],
      ['update_task', { taskId: 't1', title: 'x'.repeat(501) }],
      ['add_subtask', { taskId: 't1', title: 'x'.repeat(501) }],
    ] as const) {
      expect(errorOf(await callTool(built, accessToken, name, args)), name).toMatch(/must be at most 500 characters/);
    }
    const ok = await callTool(built, accessToken, 'create_task', { title: ` ${'x'.repeat(500)} `, durationMinutes: 30 });
    expect(ok.body.result.isError).toBeUndefined();
  });
});

describe('MCP tools/list advertises the limits', () => {
  it('title fields have maxLength 500; minutes stay 1..10,080', async () => {
    const built = buildOAuthTestApp({ now: () => NOW, settings: settingsRow() });
    const { accessToken } = await issueTokens(built);
    const tools = (await callMcp(built, accessToken, 'tools/list')).body.result.tools as Array<{ name: string; inputSchema: any }>;
    const props = (name: string) => tools.find((t) => t.name === name)!.inputSchema.properties;
    for (const name of ['create_task', 'update_task', 'add_subtask', 'update_subtask']) {
      expect(props(name).title, name).toMatchObject({ type: 'string', minLength: 1, maxLength: 500 });
    }
    expect(props('create_task').durationMinutes).toMatchObject({ minimum: 1, maximum: 10_080 });
  });
});
