import { describe, it, expect } from 'vitest';
import { assembleScheduleInput } from '../src/assemble.js';
import { computeDesiredSchedule } from '../src/compute.js';
import {
  MAX_HABIT_PER_PERIOD, MAX_TASK_PIECES, exceedsMaxPieces, planningChunks, planningPerPeriod,
} from '../src/limits.js';
import { fakeRepos, makeCategory, makeHabit, makeTask } from './fakes.js';
import { at, M, weekdaySettings } from './replan-world.js';

const H = 60 * M;
const EVERY_DAY = [0, 1, 2, 3, 4, 5, 6];

describe('planningPerPeriod', () => {
  it('keeps 1..7 and plans anything above as 7', () => {
    expect(MAX_HABIT_PER_PERIOD).toBe(7);
    for (const n of [1, 3, 7]) expect(planningPerPeriod(n)).toBe(n);
    for (const n of [8, 14, 1000, 2 ** 31 - 1]) expect(planningPerPeriod(n)).toBe(7);
  });
});

// The same table is in packages/web/src/app/lib/limits.test.tsx for the web's copy of
// exceedsMaxPieces: keep the two identical (duration ms, min chunk ms, more than 200 pieces?).
const PIECES_TABLE: Array<[number, number, boolean]> = [
  [200 * 15 * 60_000, 15 * 60_000, false],
  [200 * 15 * 60_000 + 1, 15 * 60_000, true],
  [200, 1, false],
  [201, 1, true],
  [604_800_000, 3_024_000, false],
  [604_800_000, 3_023_999, true],
  [60 * 60_000, 60 * 60_000, false],
  [100, 0, true],
  [0, 300_000, false],
];

describe('exceedsMaxPieces', () => {
  it.each(PIECES_TABLE)('%d ms at %d ms → %s', (d, min, over) => {
    expect(exceedsMaxPieces(d, min)).toBe(over);
  });
});

describe('planningChunks', () => {
  it('leaves a task of at most 200 pieces as stored', () => {
    expect(MAX_TASK_PIECES).toBe(200);
    expect(planningChunks(200 * 15 * M, 15 * M, 2 * H)).toEqual({ minChunkMs: 15 * M, maxChunkMs: 2 * H });
    expect(planningChunks(60 * M, 60 * M, 60 * M)).toEqual({ minChunkMs: 60 * M, maxChunkMs: 60 * M });
    expect(exceedsMaxPieces(200 * 15 * M, 15 * M)).toBe(false);
    expect(exceedsMaxPieces(200 * 15 * M + 1, 15 * M)).toBe(true);
  });

  it('raises min to duration / 200 on the 5-minute grid, and max to at least min', () => {
    // 201 pieces of 15 min: duration / 200 = 15.075 min → 20 min; max 2 h stays.
    expect(planningChunks(201 * 15 * M, 15 * M, 2 * H)).toEqual({ minChunkMs: 20 * M, maxChunkMs: 2 * H });
    // 10,000 × 1 min, max 1 min: min = 50 min exactly, max raised to it.
    expect(planningChunks(10_000 * M, M, M)).toEqual({ minChunkMs: 50 * M, maxChunkMs: 50 * M });
    // A max below the raised min is raised to it, so min ≤ max always holds.
    expect(planningChunks(300 * H, 5 * M, 60 * M)).toEqual({ minChunkMs: 90 * M, maxChunkMs: 90 * M });
  });

  it('never rounds the min past a task shorter than the grid step', () => {
    // 4 min cut at 1 ms: duration / 200 = 1.2 s; 5 min would exceed the task, so 1.2 s is kept.
    expect(planningChunks(4 * M, 1, 1)).toEqual({ minChunkMs: 1200, maxChunkMs: 1200 });
  });

  it('every clamped result cuts at most 200 pieces and keeps min ≤ max', () => {
    for (const [d, min, max] of [[7 * 24 * H, 1, 1], [604_800_000, 60_000, 7 * 24 * H], [123_456_789, 7, 3], [1001, 1, 1]]) {
      const c = planningChunks(d!, min!, max!);
      expect(Math.ceil(d! / c.minChunkMs)).toBeLessThanOrEqual(MAX_TASK_PIECES);
      expect(c.minChunkMs).toBeLessThanOrEqual(c.maxChunkMs);
    }
  });
});

// Planning a stored row above a limit: the rows are never rewritten, planning clamps them.
// Values just past the limit (8, 201 pieces), so a regressed clamp fails an assertion quickly.
describe('planning clamps stored rows above a limit', () => {
  const NOW = at('08:00'); // Mon 5 Jan 2026, 08:00 UTC

  it('a stored perPeriod of 8 plans exactly as 7 (no extra miss reported)', async () => {
    const plan = (perPeriod: number) => computeDesiredSchedule(fakeRepos({
      settings: weekdaySettings({ horizonDays: 14 }), categories: [makeCategory()],
      habits: [makeHabit({ perPeriod, eligibleDays: EVERY_DAY })],
    }), 'u1', NOW);
    const seven = await plan(7);
    expect(seven.blocks.length).toBeGreaterThan(0);
    expect(await plan(8)).toEqual(seven);
  });

  // No wall-clock assertion (flaky under load): the engine input itself shows the clamp.
  it('a stored perPeriod of 1000 plans as 7 (engine asked for at most 7 a week)', async () => {
    const repos = (perPeriod: number) => fakeRepos({
      settings: weekdaySettings({ horizonDays: 14 }), categories: [makeCategory()],
      habits: [makeHabit({ perPeriod, eligibleDays: EVERY_DAY })],
    });
    const thousand = await computeDesiredSchedule(repos(1000), 'u1', NOW);
    expect(thousand).toEqual(await computeDesiredSchedule(repos(7), 'u1', NOW));
    const input = await assembleScheduleInput(repos(1000), 'u1', NOW);
    expect(input.habits[0]!.perPeriod).toBe(7);
    expect(Math.max(...input.habits[0]!.periodTargets!)).toBeLessThanOrEqual(7);
  });

  it('a stored task of 201 pieces plans exactly as one stored with the clamped chunks', async () => {
    const plan = (minChunkMs: number, maxChunkMs: number) => computeDesiredSchedule(fakeRepos({
      settings: weekdaySettings({ horizonDays: 14, fillShortGaps: true }), categories: [makeCategory()],
      tasks: [makeTask({ durationMs: 201 * 5 * M, minChunkMs, maxChunkMs, dueBy: null })],
    }), 'u1', NOW);
    // 201 × 5 min: min → ceil(1005 min / 200) = 5.025 min → 10 min; max 5 min → raised to 10 min.
    const clamped = await plan(10 * M, 10 * M);
    expect(clamped.blocks.length).toBeGreaterThan(0);
    expect(clamped.blocks.length).toBeLessThanOrEqual(MAX_TASK_PIECES);
    expect(await plan(5 * M, 5 * M)).toEqual(clamped);
  });

  it('a stored 10,000-piece task plans as the clamped one, in at most 200 pieces', async () => {
    const repos = (minChunkMs: number, maxChunkMs: number) => fakeRepos({
      settings: weekdaySettings({ horizonDays: 14, fillShortGaps: true }), categories: [makeCategory()],
      tasks: [makeTask({ durationMs: 10_000 * M, minChunkMs, maxChunkMs, dueBy: null })],
    });
    const stored = await computeDesiredSchedule(repos(M, M), 'u1', NOW);
    expect(stored.blocks.length).toBeLessThanOrEqual(MAX_TASK_PIECES);
    expect(stored).toEqual(await computeDesiredSchedule(repos(50 * M, 50 * M), 'u1', NOW));
    const input = await assembleScheduleInput(repos(M, M), 'u1', NOW);
    expect(input.tasks[0]).toMatchObject({ minChunkMs: 50 * M, maxChunkMs: 50 * M, durationMs: 10_000 * M });
  });
});
