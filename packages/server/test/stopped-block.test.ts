/**
 * A stopped block (ScheduledBlock.stoppedAt, 2026-12-23): Stop can leave a block's end some minutes
 * ahead (15-minute floor, rounding). Until then the block still takes up its time, but it is not
 * running any more: Stop is refused, it can be removed from the record, and Start or a later end puts it
 * back to work.
 */
import { describe, it, expect, vi } from 'vitest';
import type { ScheduledBlock, Settings, Task } from '@notreclaim/db';
import { computeSpentMs } from '@notreclaim/core';
import { NOT_RUNNING_STOP_MESSAGE, RUNNING_DELETE_MESSAGE } from '../src/schedule-routes.js';
import { toBlockView } from '../src/mcp/views.js';
import { completeTaskTool, updateTaskTool } from '../src/mcp/tools/tasks.js';
import { moveTaskOnBoardTool } from '../src/mcp/tools/board.js';
import { buildTestApp, toolContext, tokenFor } from './fakes.js';

const iso = (hm: string) => new Date(`2026-01-05T${hm}:00.000Z`); // Monday, UTC
const task = (id: string, over: Partial<Task> = {}): Task => ({
  id, userId: 'u1', title: id, priority: 1, sortOrder: 0, durationMs: 7_200_000, dueBy: null, notBefore: null, pausedUntil: null,
  minChunkMs: 1_800_000, maxChunkMs: 3_600_000, categoryId: null, status: 'pending', completedAt: null,
  createdAt: new Date(0), updatedAt: new Date(0), ...over,
});
const block = (id: string, taskId: string, from: string, to: string, over: Partial<ScheduledBlock> = {}): ScheduledBlock => ({
  id, userId: 'u1', taskId, habitId: null, title: taskId, startsAt: iso(from), endsAt: iso(to),
  pinned: false, googleEventId: null, googleCalendarId: null, engineKey: null, startedAt: null, stoppedAt: null,
  createdAt: new Date(0), updatedAt: new Date(0), ...over,
});
const started = (id: string, taskId: string, from: string, to: string, over: Partial<ScheduledBlock> = {}) =>
  block(id, taskId, from, to, { pinned: true, startedAt: iso(from), ...over });

async function session(manual: boolean, blocks: ScheduledBlock[], tasks: Task[] = [task('X'), task('Y')]) {
  let clock = 0;
  const settings: Settings = {
    id: 's1', userId: 'u1', timezone: 'utc',
    workingHours: [{ weekday: 1, startMinute: 540, endMinute: 1020 }] as unknown as Settings['workingHours'],
    horizonDays: 7, defaultMinChunkMs: 1800000, defaultMaxChunkMs: 3600000,
    meetingBufferMs: 0, taskBufferMs: 0, requireStartToTrack: manual, requireStartSince: null, dayStartMinute: 0, fillShortGaps: false,
    createdAt: new Date(0), updatedAt: new Date(0),
  };
  const ctx = buildTestApp({ blocks, tasks, settings, now: () => clock });
  const token = await tokenFor(ctx.app);
  const send = (method: 'POST' | 'PATCH' | 'DELETE', url: string, at: string, payload?: object) => {
    clock = iso(at).getTime();
    return ctx.app.inject({ method, url, headers: { authorization: `Bearer ${token}` }, ...(payload ? { payload } : {}) });
  };
  const row = (id: string) => ctx.scheduledBlocks.findById('u1', id);
  return { ...ctx, send, row };
}

describe.each([['automatic', false], ['manual', true]])('%s tracking: a block stopped early, its end still ahead', (_mode, manual) => {
  /** X Started 09:00–10:00, stopped at 09:05: it ends at 09:15. */
  const stoppedEarly = async (blocks: ScheduledBlock[] = []) => {
    const s = await session(manual, [started('x', 'X', '09:00', '10:00'), ...blocks]);
    const res = await s.send('POST', '/schedule/x/stop', '09:05');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ endsAt: iso('09:15').toISOString(), stoppedAt: iso('09:05').toISOString(), startedAt: iso('09:00').toISOString() });
    await vi.waitFor(() => expect(s.reconcileCalls).toHaveLength(1));
    return s;
  };

  it('a second Stop is refused like any Stop on a block that is not running, and writes nothing', async () => {
    const s = await stoppedEarly();
    await s.send('PATCH', '/tasks/X', '09:06', { pausedUntil: null }); // Resumed: a stale Stop must not pause again
    const before = { ...(await s.row('x')) };
    const res = await s.send('POST', '/schedule/x/stop', '09:07');
    expect(res.statusCode).toBe(400);
    expect(res.json().message).toBe(NOT_RUNNING_STOP_MESSAGE);
    expect(await s.row('x')).toEqual(before);
    expect((await s.tasks.findById('u1', 'X'))?.pausedUntil).toBeNull();
  });

  it('DELETE removes it from the record: no "not here" marker, planned again at once', async () => {
    const s = await stoppedEarly();
    expect((await s.send('DELETE', '/schedule/x', '09:06')).statusCode).toBe(204);
    expect(await s.row('x')).toBeNull();
    expect(s.notHere.all()).toEqual([]);
    await vi.waitFor(() => expect(s.reconcileCalls).toHaveLength(2));
  });

  it('… also when its snapped start is still ahead', async () => {
    const s = await session(manual, [started('x', 'X', '09:15', '10:15', { startedAt: iso('09:08') })]);
    await s.send('POST', '/schedule/x/stop', '09:09');
    expect((await s.send('DELETE', '/schedule/x', '09:10')).statusCode).toBe(204);
    expect(s.notHere.all()).toEqual([]);
    await vi.waitFor(() => expect(s.reconcileCalls).toHaveLength(2));
  });

  it('Start puts it back to work with its time kept; it can then be stopped again, and not deleted', async () => {
    const s = await stoppedEarly();
    const res = await s.send('POST', '/schedule/x/start', '09:07');
    expect(res.json()).toMatchObject({ startsAt: iso('09:00').toISOString(), endsAt: iso('09:15').toISOString(), stoppedAt: null });
    expect((await s.send('DELETE', '/schedule/x', '09:08')).json().message).toBe(RUNNING_DELETE_MESSAGE);
    expect((await s.send('POST', '/schedule/x/stop', '09:09')).statusCode).toBe(200);
    expect(await s.row('x')).toMatchObject({ stoppedAt: iso('09:09'), endsAt: iso('09:15') });
  });

  it('Start keeps the minutes of a stopped block off the quarter grid', async () => {
    const s = await session(manual, [started('x', 'X', '09:08', '10:08')]);
    await s.send('POST', '/schedule/x/stop', '09:10'); // → 09:08–09:23
    await s.send('POST', '/schedule/x/start', '09:16');
    expect(await s.row('x')).toMatchObject({ startsAt: iso('09:08'), endsAt: iso('09:23'), stoppedAt: null });
  });

  it('a later end (extended or moved later) puts it back to work; the same or an earlier end does not', async () => {
    const patch = (from: string, to: string) => ({ startsAt: iso(from).toISOString(), endsAt: iso(to).toISOString(), pinned: true });
    const shorter = await stoppedEarly();
    await shorter.send('PATCH', '/schedule/x', '09:06', patch('09:00', '09:10'));
    expect(await shorter.row('x')).toMatchObject({ endsAt: iso('09:10'), stoppedAt: iso('09:05') });
    await shorter.send('PATCH', '/schedule/x', '09:06', patch('08:45', '09:10'));
    expect(await shorter.row('x')).toMatchObject({ startsAt: iso('08:45'), stoppedAt: iso('09:05') });
    for (const [from, to] of [['09:00', '09:45'], ['11:00', '11:15']] as const) {
      const s = await stoppedEarly();
      expect((await s.send('PATCH', '/schedule/x', '09:07', patch(from, to))).json()).toMatchObject({ endsAt: iso(to).toISOString(), stoppedAt: null });
      expect((await s.send('DELETE', '/schedule/x', '09:08')).statusCode).toBe(400);
      expect((await s.send('POST', '/schedule/x/stop', '09:08')).statusCode).toBe(200);
    }
  });

  it('a later end that is over too only corrects the record: it stays stopped', async () => {
    const patch = (from: string, to: string) => ({ startsAt: iso(from).toISOString(), endsAt: iso(to).toISOString(), pinned: true });
    const s = await stoppedEarly();
    await s.send('PATCH', '/schedule/x', '11:00', patch('09:00', '09:45'));
    expect(await s.row('x')).toMatchObject({ endsAt: iso('09:45'), stoppedAt: iso('09:05') });
    await s.send('PATCH', '/schedule/x', '11:00', patch('09:00', '11:00')); // ends exactly now
    expect(await s.row('x')).toMatchObject({ endsAt: iso('11:00'), stoppedAt: iso('09:05') });
    await s.send('PATCH', '/schedule/x', '11:00', patch('09:00', '11:30'));
    expect(await s.row('x')).toMatchObject({ endsAt: iso('11:30'), stoppedAt: null });
  });

  it('its recorded time counts as before', async () => {
    const s = await stoppedEarly();
    const rows = [(await s.row('x'))!];
    expect(computeSpentMs('X', rows, manual, iso('09:14').getTime())).toBe(0);
    expect(computeSpentMs('X', rows, manual, iso('09:15').getTime())).toBe(15 * 60_000);
  });

  it('Start on another task still ends its tail (no minute counted twice), and it stays stopped', async () => {
    const s = await session(manual, [started('x', 'X', '09:00', '10:00'), block('y', 'Y', '11:00', '12:00')]);
    await s.send('POST', '/schedule/x/stop', '09:01'); // → 09:15
    const x = (await s.row('x'))!;
    await s.scheduledBlocks.update('u1', 'x', { startsAt: iso('08:55') }); // begun long enough ago to be kept
    await s.send('POST', '/schedule/y/start', '09:06'); // → 09:00
    expect(await s.row('x')).toMatchObject({ endsAt: iso('09:00'), stoppedAt: x.stoppedAt });
  });

  it('completing the task stops its running block too', async () => {
    const s = await session(manual, [started('x', 'X', '09:00', '10:00')]);
    await s.send('PATCH', '/tasks/X', '09:08', { status: 'completed' });
    expect(await s.row('x')).toMatchObject({ endsAt: iso('09:15'), stoppedAt: iso('09:08') });
    expect((await s.send('POST', '/schedule/x/stop', '09:09')).statusCode).toBe(400);
    expect((await s.send('DELETE', '/schedule/x', '09:09')).statusCode).toBe(204);
  });

  it('a running block ended by "Start next" is stopped, though it ends where the new one begins, minutes ahead', async () => {
    const s = await session(manual, [started('x', 'X', '09:00', '10:00'), block('y', 'Y', '11:00', '12:00')]);
    await s.send('POST', '/schedule/y/start', '09:08'); // Y → 09:15, X → 09:00–09:15
    expect(await s.row('x')).toMatchObject({ endsAt: iso('09:15'), stoppedAt: iso('09:08') });
    expect(await s.row('y')).toMatchObject({ startsAt: iso('09:15'), stoppedAt: null });
  });

  it('a row stopped before the column existed (null) behaves as before: running until its end', async () => {
    const s = await session(manual, [started('x', 'X', '09:00', '09:15')]);
    expect((await s.send('DELETE', '/schedule/x', '09:06')).statusCode).toBe(400);
    expect((await s.send('POST', '/schedule/x/stop', '09:06')).statusCode).toBe(200);
  });
});

/**
 * Owner decision 2026-12-23: "Start next" keeps the record of a block the user STOPPED, however short; one
 * ended by the hand-over alone is still removed when begun under 7.5 minutes ago. The kept block ends
 * where the new one begins, so no minute counts twice.
 */
describe.each([['automatic', false], ['manual', true]])('%s tracking: Start on another task within minutes of an early Stop', (_mode, manual) => {
  const at = (s: Awaited<ReturnType<typeof session>>, id: string) => s.row(id).then((b) => b && [b.startsAt, b.endsAt].map((d) => d.toISOString().slice(11, 16)).join('-'));
  const y = () => block('y', 'Y', '11:00', '12:00');
  const spent = async (s: Awaited<ReturnType<typeof session>>, taskId: string, rows: string[], when: string) =>
    computeSpentMs(taskId, (await Promise.all(rows.map((id) => s.row(id)))).filter((b) => b != null), manual, iso(when).getTime()) / 60_000;

  it('the stopped block stays and ends at the exact minute the new one begins; both count, nothing twice', async () => {
    const s = await session(manual, [started('x', 'X', '09:00', '10:00', { googleEventId: 'g-x', googleCalendarId: 'cal' }), y()]);
    await s.send('POST', '/schedule/x/stop', '09:05');
    expect((await s.send('POST', '/schedule/y/start', '09:06')).statusCode).toBe(200);
    expect([await at(s, 'x'), await at(s, 'y')]).toEqual(['09:00-09:06', '09:06-10:06']);
    expect(await s.row('x')).toMatchObject({ pinned: true, startedAt: iso('09:00'), stoppedAt: iso('09:05'), googleEventId: 'g-x' });
    expect([await spent(s, 'X', ['x', 'y'], '10:06'), await spent(s, 'Y', ['x', 'y'], '10:06')]).toEqual([6, 60]);
  });

  it('without a Stop the same short block is removed, as before', async () => {
    const s = await session(manual, [started('x', 'X', '09:00', '10:00'), y()]);
    await s.send('POST', '/schedule/y/start', '09:06');
    expect([await at(s, 'x'), await at(s, 'y')]).toEqual([null, '09:00-10:00']);
  });

  it('a running block, never stopped, whose snapped start the new one shares ends at that exact minute too', async () => {
    const s = await session(manual, [started('x', 'X', '09:30', '10:00', { startedAt: iso('09:25') }), y()]);
    await s.send('POST', '/schedule/y/start', '09:33'); // X began 8 minutes ago: kept
    expect([await at(s, 'x'), await at(s, 'y')]).toEqual(['09:30-09:33', '09:33-10:33']);
  });

  it('a stopped block whose snapped start is still ahead is recorded from the minute it was Started', async () => {
    const s = await session(manual, [block('x', 'X', '10:00', '11:00'), y()]);
    await s.send('POST', '/schedule/x/start', '09:08');
    await s.send('POST', '/schedule/x/stop', '09:10');
    expect(await at(s, 'x')).toBe('09:15-09:30');
    await s.send('POST', '/schedule/y/start', '09:12');
    expect([await at(s, 'x'), await at(s, 'y')]).toEqual(['09:08-09:15', '09:15-10:15']);
  });

  it('… and the block it took over from ends there', async () => {
    const s = await session(manual, [started('w', 'W', '08:00', '10:00'), block('x', 'X', '10:00', '11:00'), y()], [task('W'), task('X'), task('Y')]);
    await s.send('POST', '/schedule/x/start', '09:08'); // W → 09:15, X → 09:15
    await s.send('POST', '/schedule/x/stop', '09:10');
    await s.send('POST', '/schedule/y/start', '09:12');
    expect([await at(s, 'w'), await at(s, 'x'), await at(s, 'y')]).toEqual(['08:00-09:08', '09:08-09:15', '09:15-10:15']);
  });

  it('… also when the new one is Started past that snapped start: it begins there as usual', async () => {
    const s = await session(manual, [block('x', 'X', '10:00', '11:00'), y()]);
    await s.send('POST', '/schedule/x/start', '09:08');
    await s.send('POST', '/schedule/x/stop', '09:10');
    await s.send('POST', '/schedule/y/start', '09:18');
    expect([await at(s, 'x'), await at(s, 'y')]).toEqual(['09:08-09:15', '09:15-10:15']);
  });

  it('… nor over a block that ended by itself since, more than 7.5 minutes ago', async () => {
    const s = await session(manual, [started('v', 'V', '08:00', '09:10'), block('x', 'X', '10:00', '11:00'), y()], [task('V'), task('X'), task('Y')]);
    await s.send('POST', '/schedule/x/start', '09:08');
    await s.send('POST', '/schedule/x/stop', '09:12');
    await s.send('POST', '/schedule/y/start', '09:20');
    expect([await at(s, 'v'), await at(s, 'x'), await at(s, 'y')]).toEqual(['08:00-09:10', '09:10-09:15', '09:15-10:15']);
  });

  it('Start again on the block it took over from: that one keeps its time, and the stopped one stays clear of it', async () => {
    const s = await session(manual, [started('c', 'C', '09:00', '10:00'), block('b', 'B', '10:00', '11:00')], [task('C'), task('B')]);
    await s.send('POST', '/schedule/b/start', '09:08'); // C → 09:00–09:15, B → 09:15
    await s.send('POST', '/schedule/b/stop', '09:10');
    await s.send('POST', '/schedule/c/start', '09:13');
    expect([await at(s, 'c'), await at(s, 'b')]).toEqual(['09:00-09:15', '09:15-09:30']);
  });

  it('… but never over time another block already counts', async () => {
    const s = await session(manual, [started('w', 'W', '08:00', '10:00'), block('x', 'X', '10:00', '11:00'), y()], [task('W'), task('X'), task('Y')]);
    await s.send('POST', '/schedule/x/start', '09:08');
    await s.send('POST', '/schedule/x/stop', '09:10');
    await s.send('POST', '/schedule/y/start', '09:18'); // W has ended at 09:15
    expect([await at(s, 'w'), await at(s, 'x'), await at(s, 'y')]).toEqual(['08:00-09:15', '09:15-09:18', '09:18-10:18']);
  });

  it('the kept record survives one more Start; the block between, never stopped, is removed', async () => {
    const s = await session(manual, [started('x', 'X', '09:00', '10:00'), y(), block('z', 'Z', '13:00', '14:00')], [task('X'), task('Y'), task('Z')]);
    await s.send('POST', '/schedule/x/stop', '09:02');
    await s.send('POST', '/schedule/y/start', '09:03');
    await s.send('POST', '/schedule/z/start', '09:05');
    expect([await at(s, 'x'), await at(s, 'y'), await at(s, 'z')]).toEqual(['09:00-09:03', null, '09:03-10:03']);
  });

  it('Start on the next piece of the same task keeps it too', async () => {
    const s = await session(manual, [started('x', 'X', '09:00', '10:00'), block('x2', 'X', '11:00', '12:00')]);
    await s.send('POST', '/schedule/x/stop', '09:05');
    await s.send('POST', '/schedule/x2/start', '09:06');
    expect([await at(s, 'x'), await at(s, 'x2')]).toEqual(['09:00-09:06', '09:06-10:06']);
    expect((await s.tasks.findById('u1', 'X'))?.pausedUntil).toBeNull();
  });
});

describe('automatic tracking', () => {
  it('Start on a block already begun keeps a stopped one, ended at that minute', async () => {
    const s = await session(false, [started('x', 'X', '09:00', '10:00'), block('y', 'Y', '08:30', '09:30', { pinned: true })]);
    await s.send('POST', '/schedule/x/stop', '09:05');
    await s.send('POST', '/schedule/y/start', '09:06');
    expect(await s.row('x')).toMatchObject({ startsAt: iso('09:00'), endsAt: iso('09:06'), stoppedAt: iso('09:05') });
    expect(await s.row('y')).toMatchObject({ startsAt: iso('08:30'), endsAt: iso('09:30') });
  });

  it('… and one unpinned since: the new block begins at the exact minute, nothing counts twice', async () => {
    const s = await session(false, [block('x', 'X', '09:00', '10:00', { engineKey: 'task:X:0' }), block('y', 'Y', '11:00', '12:00')]);
    await s.send('POST', '/schedule/x/stop', '09:05');
    await s.send('PATCH', '/schedule/x', '09:06', { pinned: false });
    await s.send('POST', '/schedule/y/start', '09:07');
    expect(await s.row('x')).toMatchObject({ startsAt: iso('09:00'), endsAt: iso('09:07'), stoppedAt: iso('09:05') });
    expect(await s.row('y')).toMatchObject({ startsAt: iso('09:07'), endsAt: iso('10:07') });
  });

  it('a stopped piece never Started is kept as well', async () => {
    const s = await session(false, [block('x', 'X', '09:00', '10:00'), block('y', 'Y', '11:00', '12:00')]);
    await s.send('POST', '/schedule/x/stop', '09:04');
    await s.send('POST', '/schedule/y/start', '09:05');
    expect(await s.row('x')).toMatchObject({ startsAt: iso('09:00'), endsAt: iso('09:05'), stoppedAt: iso('09:04') });
    expect(await s.row('y')).toMatchObject({ startsAt: iso('09:05') });
  });

  it('Start again on a stopped block ends another running block, like any Start', async () => {
    const s = await session(false, [
      started('x', 'X', '09:00', '09:15', { stoppedAt: iso('09:05') }),
      block('y', 'Y', '08:45', '09:45', { pinned: true }),
    ]);
    await s.send('POST', '/schedule/x/start', '09:08');
    expect(await s.row('y')).toMatchObject({ endsAt: iso('09:08'), stoppedAt: iso('09:08') });
    expect(await s.row('x')).toMatchObject({ startsAt: iso('09:00'), endsAt: iso('09:15'), stoppedAt: null });
  });

  it('a running piece never Started is stopped the same way: second Stop refused, DELETE removes it and re-plans', async () => {
    const s = await session(false, [block('x', 'X', '09:00', '10:00')]);
    expect((await s.send('POST', '/schedule/x/stop', '09:05')).json()).toMatchObject({ stoppedAt: iso('09:05').toISOString(), startedAt: null });
    expect((await s.send('POST', '/schedule/x/stop', '09:06')).statusCode).toBe(400);
    expect((await s.send('DELETE', '/schedule/x', '09:06')).statusCode).toBe(204);
    await vi.waitFor(() => expect(s.reconcileCalls).toHaveLength(2));
  });
});

/**
 * Owner decision 2026-12-24: completing, backlogging or archiving the task keeps the record of a block the
 * user STOPPED too, however short; one ended by that change alone is still removed when begun under 7.5
 * minutes ago. The kept block keeps the end Stop gave it, like a longer one.
 */
describe.each([['automatic', false], ['manual', true]])('%s tracking: the task leaves the plan within minutes of an early Stop', (_mode, manual) => {
  const mirrored = { googleEventId: 'g-x', googleCalendarId: 'cal' };

  describe.each(['completed', 'backlog', 'archived'] as const)('%s', (status) => {
    it('the stopped block stays as Stop left it, with its event', async () => {
      const s = await session(manual, [started('x', 'X', '09:00', '10:00', mirrored)]);
      await s.send('POST', '/schedule/x/stop', '09:05');
      expect((await s.send('PATCH', '/tasks/X', '09:06', { status })).statusCode).toBe(200);
      expect(await s.row('x')).toMatchObject({ ...mirrored, startsAt: iso('09:00'), endsAt: iso('09:15'), pinned: true, startedAt: iso('09:00'), stoppedAt: iso('09:05') });
      expect(computeSpentMs('X', [(await s.row('x'))!], manual, iso('09:15').getTime())).toBe(15 * 60_000);
    });

    it('… also when its snapped start is still ahead', async () => {
      const s = await session(manual, [block('x', 'X', '10:00', '11:00')]);
      await s.send('POST', '/schedule/x/start', '09:08');
      await s.send('POST', '/schedule/x/stop', '09:10');
      await s.send('PATCH', '/tasks/X', '09:11', { status });
      expect(await s.row('x')).toMatchObject({ startsAt: iso('09:15'), endsAt: iso('09:30'), stoppedAt: iso('09:10') });
    });

    it('without a Stop the same short block is removed, as before; so is one Started again after its Stop', async () => {
      const s = await session(manual, [started('x', 'X', '09:00', '10:00')]);
      await s.send('PATCH', '/tasks/X', '09:06', { status });
      expect(await s.row('x')).toBeNull();
      const again = await session(manual, [started('x', 'X', '09:00', '10:00')]);
      await again.send('POST', '/schedule/x/stop', '09:02');
      await again.send('POST', '/schedule/x/start', '09:04');
      await again.send('PATCH', '/tasks/X', '09:06', { status });
      expect(await again.row('x')).toBeNull();
    });
  });

  it('a longer stopped block completed before its end keeps that end as well (the rule the short one follows)', async () => {
    const s = await session(manual, [started('x', 'X', '09:00', '10:00')]);
    await s.send('POST', '/schedule/x/stop', '09:23'); // → 09:30
    await s.send('PATCH', '/tasks/X', '09:25', { status: 'completed' });
    expect(await s.row('x')).toMatchObject({ endsAt: iso('09:30'), stoppedAt: iso('09:23') });
  });

  it('completed, then archived, then "Start next": still kept, and it ends where the next one begins', async () => {
    const s = await session(manual, [started('x', 'X', '09:00', '10:00'), block('y', 'Y', '11:00', '12:00')]);
    await s.send('POST', '/schedule/x/stop', '09:02');
    await s.send('PATCH', '/tasks/X', '09:03', { status: 'completed' });
    await s.send('PATCH', '/tasks/X', '09:04', { status: 'archived' });
    await s.send('POST', '/schedule/y/start', '09:06');
    expect(await s.row('x')).toMatchObject({ startsAt: iso('09:00'), endsAt: iso('09:06'), stoppedAt: iso('09:02') });
    expect(await s.row('y')).toMatchObject({ startsAt: iso('09:06') });
  });

  it.each([
    ['complete_task', (c: ReturnType<typeof toolContext>) => completeTaskTool(c, { taskId: 'X' }), 'completed'],
    ['update_task', (c: ReturnType<typeof toolContext>) => updateTaskTool(c, { taskId: 'X', status: 'backlog' }), 'backlog'],
    ['move_task_on_board', (c: ReturnType<typeof toolContext>) => moveTaskOnBoardTool(c, { taskId: 'X', column: 'backlog' }), 'backlog'],
  ] as const)('MCP %s keeps it too', async (_tool, run, status) => {
    const s = await session(manual, [started('x', 'X', '09:00', '10:00')]);
    await s.send('POST', '/schedule/x/stop', '09:05');
    await run(toolContext(s));
    expect((await s.tasks.findById('u1', 'X'))?.status).toBe(status);
    expect(await s.row('x')).toMatchObject({ endsAt: iso('09:15'), stoppedAt: iso('09:05') });
  });
});

it('automatic tracking: a stopped piece never Started, unpinned since, is kept when its task is completed', async () => {
  const s = await session(false, [block('x', 'X', '09:00', '10:00')]);
  await s.send('POST', '/schedule/x/stop', '09:04');
  await s.send('PATCH', '/schedule/x', '09:05', { pinned: false });
  await s.send('PATCH', '/tasks/X', '09:06', { status: 'completed' });
  expect(await s.row('x')).toMatchObject({ endsAt: iso('09:15'), stoppedAt: iso('09:04') });
});

it('MCP: a block view says whether the block was stopped', () => {
  expect(toBlockView(started('x', 'X', '09:00', '09:15'), 'UTC')).not.toHaveProperty('stopped');
  expect(toBlockView(started('x', 'X', '09:00', '09:15', { stoppedAt: iso('09:05') }), 'UTC')).toMatchObject({ started: true, stopped: true });
});
