import { describe, it, expect } from 'vitest';
import { computeDesiredSchedule } from '../src/compute.js';
import { fakeRepos, makeCategory, makeTask } from './fakes.js';
import { at, weekdaySettings } from './replan-world.js';

// The Priorities board ranks tasks by column (priority 1 critical .. 4 low) and, inside a column,
// by position: higher in the column = lower sortOrder (web sortBucket sorts ascending). Planning
// must follow both: the engine sorts by priority, then sortOrder, ascending (scheduler
// schedule.ts), and core passes both through unchanged (toFlexibleTask). Two tasks compete for
// the one hour that fits before their deadline (Mon 09:00–10:00, working hours from 09:00).

const NOW = at('08:00'); // Mon 5 Jan 2026
const DUE = new Date(at('10:00'));
const H = 3_600_000;

const plan = async (tasks: Array<{ id: string; priority: number; sortOrder: number }>) => {
  const desired = await computeDesiredSchedule(fakeRepos({
    settings: weekdaySettings(), categories: [makeCategory()],
    tasks: tasks.map((t) => makeTask({ ...t, title: t.id, durationMs: H, minChunkMs: H, maxChunkMs: H, dueBy: DUE })),
  }), 'u1', NOW);
  return {
    winner: desired.blocks.filter((b) => b.sourceType === 'task').map((b) => b.sourceId),
    unscheduled: desired.unscheduled.map((u) => u.sourceId),
  };
};

describe('board order decides who gets the slot', () => {
  it('same column: the task higher in the column (lower sortOrder) wins; reordering flips it', async () => {
    expect(await plan([{ id: 'A', priority: 2, sortOrder: 1 }, { id: 'B', priority: 2, sortOrder: 2 }]))
      .toEqual({ winner: ['A'], unscheduled: ['B'] });
    // The board drag puts B above A: B's sortOrder becomes lower than A's (here a midpoint below it).
    expect(await plan([{ id: 'A', priority: 2, sortOrder: 1 }, { id: 'B', priority: 2, sortOrder: 0.5 }]))
      .toEqual({ winner: ['B'], unscheduled: ['A'] });
  });

  it('across columns: the bottom task of a higher-priority column beats the top task of a lower one', async () => {
    expect(await plan([{ id: 'C', priority: 1, sortOrder: 1e12 }, { id: 'D', priority: 2, sortOrder: -1e12 }]))
      .toEqual({ winner: ['C'], unscheduled: ['D'] });
  });
});
