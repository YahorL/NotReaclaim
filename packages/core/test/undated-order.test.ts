/**
 * An undated task sorts last at equal priority and order: its engine deadline is only the
 * horizon end (a placement bound), not a date it competes with. Before, its tie WAS that horizon
 * end, so once a day it crossed the due time of a dated task due on the last day: the two
 * swapped order and every piece of both re-flowed.
 */
import { describe, it, expect } from 'vitest';
import type { Task } from '@notreclaim/db';
import { assembleScheduleInput } from '../src/assemble.js';
import { fakeRepos, makeCategory, makeTask } from './fakes.js';
import { at, M, weekdaySettings, world } from './replan-world.js';

const NEXT_MON = '2026-01-12';
const undated = makeTask({ id: 'A', title: 'A', priority: 2, durationMs: 20 * 60 * M, minChunkMs: 30 * M, maxChunkMs: 60 * M, dueBy: null });
const dated = makeTask({ id: 'B', title: 'B', priority: 2, durationMs: 20 * 60 * M, minChunkMs: 30 * M, maxChunkMs: 60 * M, dueBy: new Date(at('13:00', NEXT_MON)) });

describe('undated tasks sort last at equal priority and order', () => {
  it('assemble marks undated tasks; their placement deadline is still the horizon end', async () => {
    const input = await assembleScheduleInput(fakeRepos({ settings: weekdaySettings(), categories: [makeCategory()], tasks: [undated, dated] }), 'u1', at('08:00'));
    const a = input.tasks.find((t) => t.id === 'A')!;
    const b = input.tasks.find((t) => t.id === 'B')!;
    expect(a).toMatchObject({ undated: true, dueBy: at('08:00', NEXT_MON) });
    expect(b).not.toHaveProperty('undated');
  });

  it("polled across the moment the horizon end passes the dated task's due time: nothing moves", async () => {
    const tasks: Task[] = [undated, dated];
    const w = world(tasks);
    await w.replan(at('08:00') + 137_000);
    const before = { ...w.google.taskCalls };
    for (let now = at('08:20') + 137_000; now <= at('18:00', '2026-01-06'); now += 20 * M) await w.replan(now);
    expect(w.google.taskCalls.update - before.update).toBe(0);
    expect(w.google.taskCalls.delete - before.delete).toBe(0);
    // The dated task goes first all along.
    const firstA = Math.min(...w.rowsOf('A').map((r) => r.startsAt.getTime()));
    const firstB = Math.min(...w.rowsOf('B').map((r) => r.startsAt.getTime()));
    expect(firstB).toBeLessThan(firstA);
  });
});
