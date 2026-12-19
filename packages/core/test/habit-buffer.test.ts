/**
 * A habit occurrence keeps its task buffer around it once it has begun and right after it ends,
 * exactly like a task piece does (pinned, frozen, `task-tail:`). Before this, a begun habit went to
 * the engine as raw busy time and an ended one as nothing, so the buffer the engine had reserved
 * around it was freed at its start and at its end: the task piece planned behind it moved up by one
 * buffer at each hand-over — a calendar write on an otherwise idle poll (with or without "fill
 * short gaps"; with it, the whole rest of that task was re-cut).
 */
import { describe, it, expect } from 'vitest';
import type { CalendarEvent, Habit, Settings, Task } from '@notreclaim/db';
import { assembleScheduleInput } from '../src/assemble.js';
import { fakeRepos, makeBlock, makeCategory, makeEvent, makeHabit, makeSettings, makeTask } from './fakes.js';
import { at, M, MON, TUE, rng, world } from './replan-world.js';

const BUF = 10 * M;

describe('assemble: a habit keeps its task buffer while it runs and right after it ends', () => {
  const settings = (over: Partial<Settings> = {}) => makeSettings({
    taskBufferMs: BUF, workingHours: [{ weekday: 1, startMinute: 0, endMinute: 1440 }] as never, ...over,
  });
  const habitRow = (id: string, a: string, b: string, over: Parameters<typeof makeBlock>[0] = {}) => makeBlock({
    id, taskId: null, habitId: 'h1', engineKey: `habit:h1:${id}`, startsAt: new Date(at(a)), endsAt: new Date(at(b)), ...over,
  });
  const busy = async (now: number, blocks: ReturnType<typeof makeBlock>[], over: Partial<Settings> = {}) =>
    (await assembleScheduleInput(fakeRepos({ settings: settings(over), categories: [makeCategory()], blocks }), 'u1', now))
      .fixedEvents.filter((e) => e.id.startsWith('habit-'));

  for (const requireStartToTrack of [false, true]) {
    describe(requireStartToTrack ? 'manual tracking' : 'automatic tracking', () => {
      it('a running occurrence is busy with the buffer on both sides', async () => {
        expect(await busy(at('12:10'), [habitRow('run', '12:00', '12:30')], { requireStartToTrack })).toEqual([
          { id: 'habit-running:run', start: at('11:50'), end: at('12:40') },
        ]);
      });

      it('an occurrence that ended keeps [end, end + buffer) busy — also exactly at its end, and when pinned', async () => {
        expect(await busy(at('12:35'), [habitRow('end', '12:00', '12:30')], { requireStartToTrack })).toEqual([
          { id: 'habit-tail:end', start: at('12:30'), end: at('12:40') },
        ]);
        expect(await busy(at('12:30'), [habitRow('end', '12:00', '12:30')], { requireStartToTrack })).toEqual([
          { id: 'habit-tail:end', start: at('12:30'), end: at('12:40') },
        ]);
        expect(await busy(at('12:35'), [habitRow('pin', '12:00', '12:30', { pinned: true })], { requireStartToTrack })).toEqual([
          { id: 'habit-tail:pin', start: at('12:30'), end: at('12:40') },
        ]);
      });

      it('nothing once the buffer has passed, nothing for one not begun yet', async () => {
        expect(await busy(at('12:40'), [habitRow('end', '12:00', '12:30')], { requireStartToTrack })).toEqual([]);
        expect(await busy(at('11:55'), [habitRow('ahead', '12:00', '12:30')], { requireStartToTrack })).toEqual([]);
      });
    });
  }

  it('with no task buffer: raw running time, no tail (unchanged)', async () => {
    expect(await busy(at('12:10'), [habitRow('run', '12:00', '12:30'), habitRow('end', '11:00', '12:00')], { taskBufferMs: 0 })).toEqual([
      { id: 'habit-running:run', start: at('12:00'), end: at('12:30') },
    ]);
  });

  it('the meeting buffer never pads a habit (it is prep time around meetings)', async () => {
    expect(await busy(at('12:10'), [habitRow('run', '12:00', '12:30')], { taskBufferMs: 0, meetingBufferMs: 15 * M })).toEqual([
      { id: 'habit-running:run', start: at('12:00'), end: at('12:30') },
    ]);
  });

  it('a pinned running occurrence stays a pinned block (already padded by the engine), not busy time', async () => {
    const input = await assembleScheduleInput(fakeRepos({
      settings: settings(), categories: [makeCategory()], blocks: [habitRow('pin', '12:00', '12:30', { pinned: true })],
    }), 'u1', at('12:10'));
    expect(input.fixedEvents).toEqual([]);
    expect(input.pinnedBlocks.map((b) => b.id)).toEqual(['pin']);
  });
});

describe('the task piece behind a habit does not move when the habit begins or ends (buffer 10)', () => {
  // Lunch 12:00–12:30 every weekday (preferred 12:00–13:00); a meeting until 12:00 leaves the
  // task only the time after lunch.
  const lunch = makeHabit({
    id: 'h1', title: 'Lunch', priority: 1, chunkMs: 30 * M, perPeriod: 5, eligibleDays: [1, 2, 3, 4, 5],
    preferredStartMinute: 720, preferredEndMinute: 780,
  });
  const events = [makeEvent({ id: 'm', startsAt: new Date(at('09:00')), endsAt: new Date(at('12:00')) })];

  for (const fillShortGaps of [false, true]) {
    it(`automatic tracking, fill short gaps ${fillShortGaps ? 'on' : 'off'}: no task-row write from 11:00 to 13:00`, async () => {
      const w = world([makeTask({ id: 't1', title: 't1', durationMs: 60 * M, minChunkMs: 30 * M, maxChunkMs: 60 * M, dueBy: null })],
        { taskBufferMs: BUF, fillShortGaps }, events, [lunch]);
      await w.replan(at('11:00'));
      expect(w.times('t1')).toEqual(['12:40–13:40']);
      const before = { ...w.google.taskCalls };
      for (let now = at('11:00') + 137_000; now <= at('13:00'); now += 5 * M) await w.replan(now);
      expect(w.google.taskCalls).toEqual(before);
      expect(w.times('t1')).toEqual(['12:40–13:40']);
    });
  }
});

/** Meetings, a daily habit (some with a preferred window), 1–2 tasks, task buffer 10. */
function randomDay(seed: number): { tasks: Task[]; events: CalendarEvent[]; habits: Habit[]; offset: number } {
  const { next, pick } = rng(seed);
  const events: CalendarEvent[] = [];
  for (const day of [MON, TUE]) {
    let cur = at('09:00', day) + pick([0, 10, 15, 25, 30, 45]) * M;
    while (cur < at('17:00', day)) {
      const len = pick([15, 20, 30, 45, 60]) * M;
      if (next() < 0.55) events.push(makeEvent({ id: `m${events.length}`, startsAt: new Date(cur), endsAt: new Date(cur + len) }));
      cur += len + pick([20, 35, 40, 45, 50, 55, 70, 90]) * M;
    }
  }
  const [min, max] = pick([[30, 60], [45, 60], [30, 120], [15, 45], [25, 50]] as const);
  const tasks = Array.from({ length: 1 + Math.floor(next() * 2) }, (_, j) => makeTask({
    id: `T${j}`, title: `T${j}`, durationMs: pick([45, 60, 90, 120, 150, 180, 240]) * M,
    priority: 1 + Math.floor(next() * 3), minChunkMs: min * M, maxChunkMs: max * M, dueBy: null,
  }));
  const preferred = next() < 0.6;
  const habits = [makeHabit({
    id: 'H', title: 'H', priority: 1 + Math.floor(next() * 3), chunkMs: pick([15, 30, 45]) * M, perPeriod: 5,
    eligibleDays: [1, 2, 3, 4, 5],
    ...(preferred ? { preferredStartMinute: pick([600, 720, 840]), preferredEndMinute: pick([660, 780, 900]) + 60 } : {}),
  })];
  return { tasks, events, habits, offset: pick([137_000, 61_000, 0, 222_000]) };
}

describe('seeded days with a habit and a 10-minute task buffer: idle polls write no task row (automatic tracking)', () => {
  for (const fillShortGaps of [false, true]) {
    it(`fill short gaps ${fillShortGaps ? 'on' : 'off'}: 30 days polled every 5 minutes, 0 task-row writes after the first plan`, async () => {
      let habitPlaced = 0;
      for (let k = 0; k < 30; k++) {
        const d = randomDay(2100 + k);
        const w = world(d.tasks, { taskBufferMs: BUF, fillShortGaps }, d.events, d.habits);
        await w.replan(at('08:00') + d.offset);
        if (w.store.rows().some((r) => r.habitId != null && r.startsAt.getTime() < at('17:30'))) habitPlaced++;
        const before = { ...w.google.taskCalls };
        for (let now = at('08:00') + d.offset + 5 * M; now <= at('17:30'); now += 5 * M) await w.replan(now);
        expect(w.google.taskCalls, `seed ${2100 + k}`).toEqual(before);
      }
      expect(habitPlaced).toBeGreaterThan(20); // not vacuous: the habit runs on Monday on most days
    }, 60_000);
  }
});
