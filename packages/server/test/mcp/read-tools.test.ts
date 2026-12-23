import { describe, it, expect, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import type { CalendarEvent, Category, ScheduledBlock, Settings, Subtask, Task } from '@notreclaim/db';
import { buildTestApp, toolContext } from '../fakes.js';
import { getCalendar, getTask, LIST_CHAR_BUDGET, listTasks } from '../../src/mcp/tools/read.js';
import { buildOAuthTestApp, issueTokens } from './oauth-flow.js';
import { callMcp, callTool } from './mcp-client.js';

// Fri 27 Nov 2026, 10:00 in New York (EST, UTC-5).
const NOW = Date.parse('2026-11-27T15:00:00.000Z');
const ZONE = 'America/New_York';
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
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
const eventRow = (id: string, over: Partial<CalendarEvent> = {}): CalendarEvent => ({
  id, userId: 'u1', googleCalendarId: 'primary', googleEventId: `g-${id}`, title: id,
  startsAt: ny('2026-11-27', '12:00'), endsAt: ny('2026-11-27', '13:00'), source: 'google', kind: 'event',
  createdAt: new Date(0), updatedAt: new Date(0), ...over,
});
const category = (id: string, name: string): Category => ({
  id, userId: 'u1', name, windows: null, color: null, isDefault: false, createdAt: new Date(0), updatedAt: new Date(0),
}) as Category;
const settingsRow = (over: Partial<Settings> = {}): Settings => ({
  id: 's1', userId: 'u1', timezone: ZONE,
  // Mon–Fri 09:00–17:00 local.
  workingHours: [1, 2, 3, 4, 5].map((weekday) => ({ weekday, startMinute: 540, endMinute: 1020 })) as never,
  horizonDays: 7, defaultMinChunkMs: 30 * MIN, defaultMaxChunkMs: HOUR, meetingBufferMs: 0, taskBufferMs: 0,
  requireStartToTrack: false, requireStartSince: null, dayStartMinute: 0, fillShortGaps: false,
  createdAt: new Date(0), updatedAt: new Date(0), ...over,
}) as Settings;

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

describe('list_tasks', () => {
  it('list_tasks: active tasks with priority label, minutes, board position and next stored block', async () => {
    const built = buildOAuthTestApp({
      now: () => NOW,
      settings: settingsRow(),
      categories: [category('c1', 'Work')],
      tasks: [
        taskRow('t2', { title: 'Second', priority: 2, sortOrder: 1, status: 'scheduled' }),
        taskRow('t1', {
          title: 'Write report', priority: 2, sortOrder: 0, durationMs: 2 * HOUR, categoryId: 'c1',
          dueBy: ny('2026-11-30', '17:00'), notBefore: ny('2026-11-27', '09:00'),
          subtasks: [{ id: 's1', taskId: 't1', title: 'Draft', done: true, sortOrder: 0, createdAt: new Date(0), updatedAt: new Date(0) }],
        }),
        taskRow('t3', { priority: 1, status: 'backlog' }),
        taskRow('t4', { priority: 1, status: 'completed', completedAt: new Date(NOW - DAY) }),
      ],
      blocks: [
        // 50 minutes already worked on t1 (automatic tracking: a finished block counts).
        blockRow('done', { startsAt: ny('2026-11-27', '08:00'), endsAt: ny('2026-11-27', '08:50') }),
        blockRow('later', { startsAt: ny('2026-11-30', '09:00'), endsAt: ny('2026-11-30', '10:00') }),
        blockRow('next', { startsAt: ny('2026-11-28', '09:00'), endsAt: ny('2026-11-28', '10:10'), pinned: true }),
      ],
    });
    const { accessToken } = await issueTokens(built);

    const out = resultOf(await callTool(built, accessToken, 'list_tasks', {}));

    expect(out.truncated).toBe(false);
    expect(out.tasks.map((t: { id: string }) => t.id)).toEqual(['t1', 't2']); // board order; backlog and completed left out
    expect(out.tasks[0]).toEqual({
      id: 't1', title: 'Write report', priority: 'high', status: 'pending',
      durationMinutes: 120, spentMinutes: 50, leftMinutes: 70,
      dueBy: { iso: '2026-11-30T17:00:00-05:00', label: 'Mon 30 Nov 17:00' },
      notBefore: { iso: '2026-11-27T09:00:00-05:00', label: 'Fri 27 Nov 09:00' },
      pausedUntil: null,
      category: { id: 'c1', name: 'Work' },
      subtasks: [{ id: 's1', title: 'Draft', done: true }],
      board: { column: 'high', position: 1 },
      nextBlock: {
        id: 'next', kind: 'task', taskId: 't1', habitId: null, title: 't1',
        start: { iso: '2026-11-28T09:00:00-05:00', label: 'Sat 28 Nov 09:00' },
        end: { iso: '2026-11-28T10:10:00-05:00', label: 'Sat 28 Nov 10:10' },
        pinned: true, started: false,
      },
    });
    expect(out.tasks[1]).toMatchObject({
      id: 't2', status: 'scheduled', dueBy: null, category: null, subtasks: [], spentMinutes: 0, leftMinutes: 120,
      board: { column: 'high', position: 2 }, nextBlock: null,
    });
  });

  it('list_tasks filters by status: backlog, completed and all', async () => {
    const built = buildTestApp({
      now: () => NOW,
      settings: settingsRow(),
      tasks: [
        taskRow('a'), taskRow('b', { status: 'backlog' }), taskRow('c', { status: 'completed', completedAt: new Date(NOW) }),
        taskRow('d', { status: 'archived' }),
      ],
    });
    const ctx = toolContext(built);
    const ids = async (status: 'backlog' | 'completed' | 'all') => (await listTasks(ctx, { status })).tasks.map((t) => t.id);
    expect(await ids('backlog')).toEqual(['b']);
    expect((await listTasks(ctx, { status: 'backlog' })).tasks[0]!.board).toEqual({ column: 'backlog', position: 1 });
    expect(await ids('completed')).toEqual(['c']);
    expect((await ids('all')).sort()).toEqual(['a', 'b', 'c', 'd']);
  });

  it('list_tasks never purges', async () => {
    const old = new Date(NOW - 60 * DAY); // past the GET /tasks 30-day purge cutoff
    const built = buildTestApp({
      now: () => NOW,
      settings: settingsRow(),
      tasks: [taskRow('old', { status: 'completed', completedAt: old })],
    });
    const tasks = built.deps.repos.tasks;
    const purge = vi.spyOn(tasks, 'purgeCompletedBefore');

    const out = await listTasks(toolContext(built), { status: 'completed' });

    expect(out.tasks.map((t) => t.id)).toEqual(['old']);
    expect(purge).not.toHaveBeenCalled();
    expect(await tasks.findById('u1', 'old')).not.toBeNull();
  });

  it('list_tasks caps at 200 and reports truncated', async () => {
    const tasks = Array.from({ length: 205 }, (_, i) => taskRow(randomUUID(), {
      title: `Task ${i}`, priority: 1 + (i % 4), sortOrder: i, dueBy: new Date(NOW + (i + 1) * HOUR),
    }));
    const built = buildTestApp({ now: () => NOW, settings: settingsRow(), tasks });

    const out = await listTasks(toolContext(built), {});

    expect(out.tasks).toHaveLength(200);
    expect(out.truncated).toBe(true);
    expect(await listTasks(toolContext(built), { limit: 3 })).toMatchObject({ truncated: true, tasks: { length: 3 } });
    // A limit over the cap still returns at most the cap (direct calls skip the tool schema).
    expect((await listTasks(toolContext(built), { limit: 10_000 })).tasks).toHaveLength(200);
  });

  it('list_tasks also stops at the character budget, well under ~150k chars', async () => {
    // 200 of these (uuid ids, a category, a subtask, a next block) measured ~186k chars.
    const cats = [category(randomUUID(), 'Deep work'), category(randomUUID(), 'Admin')];
    const tasks = Array.from({ length: 205 }, (_, i) => taskRow(randomUUID(), {
      title: `A realistic task title number ${i} with a few words`, priority: 1 + (i % 4), sortOrder: i,
      dueBy: new Date(NOW + (i + 1) * HOUR), notBefore: new Date(NOW - DAY), categoryId: cats[i % 2]!.id,
      subtasks: [{ id: randomUUID(), taskId: 'x', title: 'Check the numbers', done: false, sortOrder: 0, createdAt: new Date(0), updatedAt: new Date(0) }],
    }));
    const blocks = tasks.map((t, i) => blockRow(randomUUID(), {
      taskId: t.id, title: t.title, startsAt: new Date(NOW + i * HOUR), endsAt: new Date(NOW + i * HOUR + 30 * MIN),
    }));
    const built = buildTestApp({ now: () => NOW, settings: settingsRow({ horizonDays: 14 }), tasks, blocks, categories: cats });

    const out = await listTasks(toolContext(built), {});

    expect(out.truncated).toBe(true);
    expect(out.tasks.length).toBeGreaterThan(50);
    expect(out.tasks.length).toBeLessThan(200);
    expect(JSON.stringify(out).length).toBeLessThanOrEqual(LIST_CHAR_BUDGET + 100);
    // One task bigger than the whole budget is still listed: the list is never empty.
    const huge = taskRow('huge', { title: 'x'.repeat(LIST_CHAR_BUDGET + 1) });
    const alone = buildTestApp({ now: () => NOW, settings: settingsRow(), tasks: [huge, taskRow('small')] });
    expect(await listTasks(toolContext(alone), {})).toMatchObject({ truncated: true, tasks: [{ id: 'huge' }] });
  });
});

describe('get_task', () => {
  it("get_task: another user's task → isError not_found", async () => {
    const built = buildOAuthTestApp({
      now: () => NOW, settings: settingsRow(), tasks: [taskRow('theirs', { userId: 'u2' })],
    });
    const { accessToken } = await issueTokens(built);

    expect(errorOf(await callTool(built, accessToken, 'get_task', { taskId: 'theirs' }))).toMatch(/^not_found: /);
  });

  it('get_task shows a pause after Stop while it lasts (in the user zone), and null once it is over', async () => {
    const built = buildTestApp({
      now: () => NOW,
      settings: settingsRow(),
      tasks: [
        taskRow('paused', { pausedUntil: ny('2026-11-27', '10:30') }),
        taskRow('over', { pausedUntil: ny('2026-11-27', '09:45') }),
      ],
    });
    expect((await getTask(toolContext(built), { taskId: 'paused' })).task.pausedUntil)
      .toEqual({ iso: '2026-11-27T10:30:00-05:00', label: 'Fri 27 Nov 10:30' });
    expect((await getTask(toolContext(built), { taskId: 'over' })).task.pausedUntil).toBeNull();
  });

  it('get_task lists upcoming blocks', async () => {
    const built = buildTestApp({
      now: () => NOW,
      settings: settingsRow(), // horizon 7 d → up to Fri 4 Dec 10:00
      tasks: [taskRow('t1', { priority: 3 }), taskRow('t0', { priority: 3, sortOrder: -1 })],
      blocks: [
        blockRow('past', { startsAt: ny('2026-11-27', '08:00'), endsAt: ny('2026-11-27', '09:00') }),
        blockRow('tomorrow', { startsAt: ny('2026-11-28', '09:00'), endsAt: ny('2026-11-28', '10:00') }),
        blockRow('running', { startsAt: ny('2026-11-27', '09:30'), endsAt: ny('2026-11-27', '10:30'), startedAt: ny('2026-11-27', '09:30') }),
        blockRow('beyond', { startsAt: ny('2026-12-10', '09:00'), endsAt: ny('2026-12-10', '10:00') }),
        blockRow('other', { taskId: 't0', startsAt: ny('2026-11-28', '11:00'), endsAt: ny('2026-11-28', '12:00') }),
      ],
    });

    const out = await getTask(toolContext(built), { taskId: 't1' });

    expect(out.upcomingBlocks.map((b) => b.id)).toEqual(['running', 'tomorrow']);
    expect(out.upcomingBlocks[0]).toMatchObject({ started: true, pinned: false, kind: 'task' });
    expect(out.task).toMatchObject({
      id: 't1', priority: 'medium', spentMinutes: 60, leftMinutes: 60,
      board: { column: 'medium', position: 2 }, nextBlock: { id: 'running' },
    });
    await expect(getTask(toolContext(built), { taskId: 'nope' })).rejects.toThrow(/not found/i);
  });
});

describe('get_calendar', () => {
  it('get_calendar default range is local today 00:00 to +7 d in settings.timezone', async () => {
    const built = buildTestApp({
      now: () => NOW,
      settings: settingsRow(),
      blocks: [
        blockRow('yesterday', { startsAt: ny('2026-11-26', '22:00'), endsAt: ny('2026-11-26', '23:00') }),
        blockRow('early', { startsAt: ny('2026-11-27', '01:00'), endsAt: ny('2026-11-27', '02:00') }),
        blockRow('habit', { taskId: null, habitId: 'h1', title: 'Walk', startsAt: ny('2026-11-27', '11:00'), endsAt: ny('2026-11-27', '11:30') }),
        blockRow('last', { startsAt: ny('2026-12-03', '22:00'), endsAt: ny('2026-12-03', '23:00') }),
        blockRow('after', { startsAt: ny('2026-12-04', '00:30'), endsAt: ny('2026-12-04', '01:00') }),
      ],
      calendarEvents: [
        eventRow('meeting'),
        eventRow('lunch-off', { kind: 'blocked', source: 'app', googleEventId: null, googleCalendarId: null, startsAt: ny('2026-11-27', '10:30'), endsAt: ny('2026-11-27', '11:00') }),
      ],
    });

    const out = await getCalendar(toolContext(built), {});

    expect(out.from).toEqual({ iso: '2026-11-27T00:00:00-05:00', label: 'Fri 27 Nov 00:00' });
    expect(out.to).toEqual({ iso: '2026-12-04T00:00:00-05:00', label: 'Fri 4 Dec 00:00' });
    expect(out.truncated).toBe(false);
    expect(out.items.map((i) => i.id)).toEqual(['early', 'lunch-off', 'habit', 'meeting', 'last']);
    expect(out.items[1]).toEqual({
      kind: 'blocked', id: 'lunch-off', title: 'lunch-off', source: 'app',
      start: { iso: '2026-11-27T10:30:00-05:00', label: 'Fri 27 Nov 10:30' },
      end: { iso: '2026-11-27T11:00:00-05:00', label: 'Fri 27 Nov 11:00' },
    });
    expect(out.items[2]).toMatchObject({ kind: 'habit', taskId: null, habitId: 'h1', title: 'Walk' });
    expect(out.items[3]).toMatchObject({ kind: 'event', source: 'google' });
  });

  it('get_calendar in manual mode filters discardable un-started past blocks without deleting them', async () => {
    const blocks = () => [
      blockRow('unstarted-past', { startsAt: ny('2026-11-27', '08:00'), endsAt: ny('2026-11-27', '09:00') }),
      blockRow('started-past', { startsAt: ny('2026-11-27', '07:00'), endsAt: ny('2026-11-27', '07:30'), startedAt: ny('2026-11-27', '07:00') }),
      blockRow('habit-past', { taskId: null, habitId: 'h1', startsAt: ny('2026-11-27', '06:00'), endsAt: ny('2026-11-27', '06:30') }),
      blockRow('unstarted-future', { startsAt: ny('2026-11-27', '13:00'), endsAt: ny('2026-11-27', '14:00') }),
    ];
    const manual = buildTestApp({ now: () => NOW, settings: settingsRow({ requireStartToTrack: true }), blocks: blocks() });
    const del = vi.spyOn(manual.scheduledBlocks, 'delete');

    const out = await getCalendar(toolContext(manual), {});

    expect(out.items.map((i) => i.id)).toEqual(['habit-past', 'started-past', 'unstarted-future']);
    expect(del).not.toHaveBeenCalled();
    expect(await manual.scheduledBlocks.findById('u1', 'unstarted-past')).not.toBeNull();

    // Automatic tracking keeps it: it is the record of work done.
    const automatic = buildTestApp({ now: () => NOW, settings: settingsRow(), blocks: blocks() });
    expect((await getCalendar(toolContext(automatic), {})).items.map((i) => i.id))
      .toEqual(['habit-past', 'started-past', 'unstarted-past', 'unstarted-future']);
  });

  it('get_calendar includes unscheduled warnings; without settings → error settings_required', async () => {
    // 10 h due today 17:00, with only 10:00–17:00 left today: 3 h cannot be placed.
    const tasks = [taskRow('big', { title: 'Big job', priority: 1, durationMs: 10 * HOUR, dueBy: ny('2026-11-27', '17:00') })];
    const built = buildOAuthTestApp({ now: () => NOW, settings: settingsRow(), tasks });
    const { accessToken } = await issueTokens(built);

    const out = resultOf(await callTool(built, accessToken, 'get_calendar', {}));
    expect(out.unscheduled).toEqual([{ taskId: 'big', title: 'Big job', missingMinutes: 180 }]);

    const bare = buildOAuthTestApp({ now: () => NOW, settings: null, tasks });
    const token = (await issueTokens(bare)).accessToken;
    expect(errorOf(await callTool(bare, token, 'get_calendar', {}))).toMatch(/^settings_required: /);
  });

  it('every read tool without settings fails settings_required before reading anything else', async () => {
    const built = buildTestApp({ now: () => NOW, settings: null, tasks: [taskRow('t1')] });
    const { repos } = built.deps;
    const reads = [
      vi.spyOn(repos.tasks, 'listByUser'), vi.spyOn(repos.tasks, 'findById'),
      vi.spyOn(repos.scheduledBlocks, 'listByUserInRange'), vi.spyOn(repos.calendarEvents, 'listByUserInRange'),
      vi.spyOn(repos.categories, 'listByUser'),
    ];
    const ctx = toolContext(built);

    for (const call of [() => listTasks(ctx, {}), () => getTask(ctx, { taskId: 't1' }), () => getCalendar(ctx, {})]) {
      await expect(call()).rejects.toMatchObject({ name: 'SettingsRequiredError' });
    }
    for (const spy of reads) expect(spy).not.toHaveBeenCalled();
  });

  it('get_calendar rejects an inverted or over-31-day range', async () => {
    const built = buildOAuthTestApp({ now: () => NOW, settings: settingsRow() });
    const { accessToken } = await issueTokens(built);
    const cal = (args: object) => callTool(built, accessToken, 'get_calendar', args);

    expect(errorOf(await cal({ from: '2026-11-28', to: '2026-11-27T10:00' }))).toMatch(/^bad_request: /);
    expect(errorOf(await cal({ from: '2026-11-27T10:00', to: '2026-11-27T10:00' }))).toMatch(/^bad_request: /);
    expect(errorOf(await cal({ from: '2026-11-01', to: '2026-12-02' }))).toMatch(/^bad_request: .*31 days/);
    expect(errorOf(await cal({ from: 'tomorrow' }))).toMatch(/^bad_request: /);

    // A date-only `to` covers that whole day, so from = to = one day is that day.
    const day = resultOf(await cal({ from: '2026-11-27', to: '2026-11-27' }));
    expect(day.from.iso).toBe('2026-11-27T00:00:00-05:00');
    expect(day.to.iso).toBe('2026-11-28T00:00:00-05:00');
    // Exactly 31 calendar days is allowed, even across the DST change on 1 Nov (31 d + 1 h of clock time).
    const month = resultOf(await cal({ from: '2026-11-01', to: '2026-12-01' }));
    expect(month.from.iso).toBe('2026-11-01T00:00:00-04:00');
    expect(month.to.iso).toBe('2026-12-02T00:00:00-05:00');
    // `from` alone: a week from it.
    expect(resultOf(await cal({ from: '2026-12-01T08:00' })).to.iso).toBe('2026-12-08T08:00:00-05:00');
  });

  it('get_calendar caps items at 400 and says to narrow the range', async () => {
    const blocks = Array.from({ length: 405 }, (_, i) => blockRow(`b${String(i).padStart(3, '0')}`, {
      startsAt: new Date(NOW + i * 10 * MIN), endsAt: new Date(NOW + i * 10 * MIN + 5 * MIN),
    }));
    const built = buildTestApp({ now: () => NOW, settings: settingsRow(), blocks: [...blocks].reverse() });

    const out = await getCalendar(toolContext(built), {});

    expect(out.items).toHaveLength(400);
    expect(out.items[0]!.id).toBe('b000'); // sorted before the cap: the earliest 400 are kept
    expect(out.items[399]!.id).toBe('b399');
    expect(out.truncated).toBe(true);
    expect(out.hint).toMatch(/narrow the range/);
  });

  it('get_calendar items also stop at the character budget', async () => {
    const blocks = Array.from({ length: 400 }, (_, i) => blockRow(randomUUID(), {
      taskId: randomUUID(), title: `A realistic block title number ${i} with a few words`,
      startsAt: new Date(NOW + i * 10 * MIN), endsAt: new Date(NOW + i * 10 * MIN + 5 * MIN),
    }));
    const built = buildTestApp({ now: () => NOW, settings: settingsRow(), blocks });

    const out = await getCalendar(toolContext(built), {});

    expect(JSON.stringify(out.items).length).toBeLessThanOrEqual(LIST_CHAR_BUDGET);
    expect(out.items.length).toBeLessThan(400);
    expect(out).toMatchObject({ truncated: true, hint: expect.stringMatching(/narrow the range/) });
  });

  it('an invalid stored timezone reads as UTC, as the planner does', async () => {
    const built = buildTestApp({ now: () => NOW, settings: settingsRow({ timezone: 'Mars/Olympus' }) });
    expect((await getCalendar(toolContext(built), {})).from.iso).toBe('2026-11-27T00:00:00Z');
  });
});

describe('registration', () => {
  it('all three are listed with readOnlyHint true and openWorldHint false', async () => {
    const built = buildOAuthTestApp();
    const { accessToken } = await issueTokens(built);

    const list = await callMcp(built, accessToken, 'tools/list');

    expect(list.status).toBe(200);
    const tools = list.body.result.tools as Array<{ name: string; annotations: object; description: string }>;
    for (const name of ['list_tasks', 'get_task', 'get_calendar']) {
      const tool = tools.find((t) => t.name === name);
      expect(tool, name).toBeDefined();
      expect(tool!.annotations).toMatchObject({ readOnlyHint: true, openWorldHint: false });
      expect(tool!.description).toMatch(/timezone/);
    }
  });
});
