import { describe, it, expect } from 'vitest';
import { schedule } from '../src/schedule.js';
import type { FlexibleTask, ScheduleInput } from '../src/types.js';

const task = (over: Partial<FlexibleTask>): FlexibleTask => ({
  id: 'x', title: 'x', priority: 1, durationMs: 60, dueBy: 1000, minChunkMs: 60, maxChunkMs: 60, ...over,
});
const input = (tasks: FlexibleTask[]): ScheduleInput => ({
  workingWindows: [{ start: 0, end: 1000 }], horizon: { start: 0, end: 1000 }, fixedEvents: [], pinnedBlocks: [], tasks, habits: [],
});
const firstOf = (r: ReturnType<typeof schedule>, id: string) => r.blocks.find((b) => b.sourceId === id)!.start;

describe('an undated task sorts last at equal priority and order', () => {
  it('after a dated task due beyond its placement bound (it used to go first: its tie was that bound)', () => {
    const r = schedule(input([task({ id: 'a-undated', undated: true, dueBy: 1000 }), task({ id: 'b-dated', dueBy: 5000 })]));
    expect(firstOf(r, 'b-dated')).toBeLessThan(firstOf(r, 'a-undated'));
  });

  it('two undated tasks keep their id order (Infinity vs Infinity compares equal, never NaN)', () => {
    const r = schedule(input([task({ id: 'b', undated: true }), task({ id: 'a', undated: true })]));
    expect(firstOf(r, 'a')).toBeLessThan(firstOf(r, 'b'));
  });

  it('priority and board order still come first', () => {
    const r = schedule(input([task({ id: 'u', undated: true, priority: 1 }), task({ id: 'd', dueBy: 500, priority: 2 })]));
    expect(firstOf(r, 'u')).toBeLessThan(firstOf(r, 'd'));
    const s = schedule(input([task({ id: 'u', undated: true, sortOrder: 0 }), task({ id: 'd', dueBy: 500, sortOrder: 1 })]));
    expect(firstOf(s, 'u')).toBeLessThan(firstOf(s, 'd'));
  });

  it('the placement deadline is still dueBy', () => {
    const r = schedule(input([task({ id: 'u', undated: true, dueBy: 30, durationMs: 60 })]));
    expect(r.blocks).toEqual([]);
    expect(r.unscheduled).toMatchObject([{ sourceId: 'u', remainingMs: 60 }]);
  });
});
