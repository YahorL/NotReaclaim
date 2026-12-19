/**
 * "Fill short gaps" through core (Settings.fillShortGaps): assemble passes the setting to the
 * engine (with the gap that starts now protected in manual tracking only), numbers a task's pieces
 * around the keys its Started rows hold, and — the hard acceptance criterion — with the setting on
 * neither an idle poll, nor a piece beginning, nor an on-time Start makes any calendar write.
 * Spec: docs/superpowers/specs/2026-11-28-smaller-gaps-design.md.
 *
 * The harness is replan-world.ts (planLocally's compute + apply through a counting mirror, over a
 * block store that enforces the unique (userId, engineKey) key — loudly).
 */
import { describe, it, expect } from 'vitest';
import type { Settings, Task, CalendarEvent } from '@notreclaim/db';
import { assembleScheduleInput } from '../src/assemble.js';
import { fakeRepos, makeTask, makeBlock, makeEvent } from './fakes.js';
import { MON, TUE, at, M, weekdaySettings, world, noWrites, rng } from './replan-world.js';

const task = (id: string, minutes: number, over: Partial<Task> = {}) =>
  makeTask({ id, title: id, durationMs: minutes * M, minChunkMs: 30 * M, maxChunkMs: 60 * M, ...over });
const ev = (id: string, a: string, b: string, day = MON) =>
  makeEvent({ id, startsAt: new Date(at(a, day)), endsAt: new Date(at(b, day)) });

describe('assemble passes the setting to the engine', () => {
  const now = at('08:00');
  const repos = (over: Partial<Settings>) => fakeRepos({ settings: weekdaySettings(over), tasks: [task('t1', 120)] });

  it('off: the engine input carries neither flag (exactly as before)', async () => {
    const input = await assembleScheduleInput(repos({}), 'u1', now);
    expect(input).not.toHaveProperty('fillShortGaps');
    expect(input).not.toHaveProperty('protectNowGap');
    expect(input.tasks[0]).not.toHaveProperty('skipChunkIndexes');
  });

  it('on, automatic tracking: the gap that starts now is not protected', async () => {
    expect(await assembleScheduleInput(repos({ fillShortGaps: true }), 'u1', now)).toMatchObject({ fillShortGaps: true, protectNowGap: false });
  });

  it('on, manual tracking (Require Start): the gap that starts now takes full pieces only', async () => {
    expect(await assembleScheduleInput(repos({ fillShortGaps: true, requireStartToTrack: true }), 'u1', now))
      .toMatchObject({ fillShortGaps: true, protectNowGap: true });
  });

  it('on: the keys of the task\'s Started rows are skipped instead of renumbering every piece past them', async () => {
    const started = makeBlock({
      id: 's', taskId: 't1', pinned: true, engineKey: 'task:t1:0', startedAt: new Date(at('12:00')),
      startsAt: new Date(at('12:00')), endsAt: new Date(at('12:30')),
    });
    const later = makeBlock({ id: 'p', taskId: 't1', engineKey: 'task:t1:1', startsAt: new Date(at('13:00')), endsAt: new Date(at('14:00')) });
    const mk = (over: Partial<Settings>) => fakeRepos({ settings: weekdaySettings(over), tasks: [task('t1', 120)], blocks: [started, later] });
    // Off (unchanged rule): the one piece left would take key 0 → the pieces are numbered past it.
    expect((await assembleScheduleInput(mk({}), 'u1', now)).tasks[0]).toMatchObject({ firstChunkIndex: 1 });
    const on = (await assembleScheduleInput(mk({ fillShortGaps: true }), 'u1', now)).tasks[0]!;
    expect(on).toMatchObject({ skipChunkIndexes: [0] });
    expect(on).not.toHaveProperty('firstChunkIndex');
  });
});

describe('a day through core (planLocally), before and after', () => {
  it('EX2 — a 10-minute meeting buffer leaves only 40-minute holes: Slides fits Monday, no unscheduled warning', async () => {
    const events = [ev('a', '09:00', '09:30'), ev('b', '10:30', '11:00'), ev('c', '12:00', '13:00'), ev('d', '14:00', '14:30'), ev('e', '15:30', '16:00')];
    const tasks = [task('slides', 120, { dueBy: new Date(at('17:00')) })];
    const off = world(tasks, { meetingBufferMs: 10 * M }, events);
    expect((await off.preview(at('08:00'))).unscheduled).toMatchObject([{ sourceId: 'slides', remainingMs: 120 * M }]);
    const on = world(tasks, { meetingBufferMs: 10 * M, fillShortGaps: true }, events);
    expect((await on.preview(at('08:00'))).unscheduled).toEqual([]);
    await on.replan(at('08:00'));
    expect(on.times()).toEqual(['09:40–10:20', '11:10–11:50', '13:10–13:50']);
  });
});

describe('the gap that starts now', () => {
  // A meeting ends at 10:00, the next starts at 10:45: a 45-minute gap. Task 2 h at 30/60.
  const events = [ev('m1', '09:00', '10:00'), ev('m2', '10:45', '17:00')];

  it('automatic tracking: a shortened piece goes into the gap that starts now, and living through it moves nothing and counts it', async () => {
    const w = world([task('t1', 120)], { fillShortGaps: true }, events);
    await w.replan(at('10:02'));
    // 40 leaves 80, split evenly 40 + 40 on Tuesday.
    expect(w.times()).toEqual(['10:05–10:45', 'Tue 09:00–09:40', 'Tue 09:40–10:20']);
    for (let now = at('10:02') + 137_000; now <= at('11:30'); now += 5 * M) {
      expect(await w.replan(now), new Date(now).toISOString()).toMatchObject(noWrites);
    }
    expect(w.times()).toEqual(['10:05–10:45', 'Tue 09:00–09:40', 'Tue 09:40–10:20']);
    expect(w.spentMin('t1', at('11:30'))).toBe(40);
  });

  it('manual tracking: no shortened piece in the gap that starts now', async () => {
    const w = world([task('t1', 120)], { fillShortGaps: true, requireStartToTrack: true }, events);
    await w.replan(at('10:02'));
    expect(w.times()).toEqual(['Tue 09:00–10:00', 'Tue 10:00–11:00']);
  });

  it('manual tracking: a gap piece planned earlier is gone at the first replan at its start unless Started; Started, it stays', async () => {
    const planned = world([task('t1', 120)], { fillShortGaps: true, requireStartToTrack: true }, events);
    await planned.replan(at('09:50'));
    expect(planned.times()).toEqual(['10:00–10:45', 'Tue 09:00–09:37½', 'Tue 09:40–10:17½']);

    // Not Started: at 10:00 the gap starts now, so it takes full pieces only — the piece is gone.
    await planned.replan(at('10:00'));
    expect(planned.times()).toEqual(['Tue 09:00–10:00', 'Tue 10:00–11:00']);

    // Started at 10:00: pinned, so it stays, and the rest is not touched at the press.
    const started = world([task('t1', 120)], { fillShortGaps: true, requireStartToTrack: true }, events);
    await started.replan(at('09:50'));
    started.start(started.rowsOf('t1')[0]!, at('10:00'));
    expect(await started.replan(at('10:00'))).toMatchObject(noWrites);
    expect(started.times()).toEqual(['10:00–10:45*', 'Tue 09:00–09:37½', 'Tue 09:40–10:17½']);
    expect(await started.replan(at('10:50'))).toMatchObject(noWrites);
    expect(started.spentMin('t1', at('10:50'))).toBe(45);
  });
});

describe('a dragged (pinned) piece keeps its key', () => {
  it('on: the dragged piece\'s key is skipped, so it is never released and nothing is created or deleted', async () => {
    const w = world([task('t1', 180, { dueBy: null })], { fillShortGaps: true });
    await w.replan(at('08:00'));
    expect(w.rowsOf('t1').map((r) => r.engineKey)).toEqual(['task:t1:0', 'task:t1:1', 'task:t1:2']);
    const dragged = w.rowsOf('t1')[1]!;
    Object.assign(dragged, { pinned: true, startsAt: new Date(at('07:00', '2026-01-07')), endsAt: new Date(at('08:00', '2026-01-07')) });
    const r = await w.replan(at('08:00'));
    expect(r).toMatchObject({ created: 0, deleted: 0 });
    expect(dragged.engineKey).toBe('task:t1:1');
    expect(w.rowsOf('t1').map((x) => x.engineKey)).toEqual(['task:t1:0', 'task:t1:2', 'task:t1:1']);
  });
});

describe('manual tracking: no shortened piece behind a sliding un-started piece', () => {
  // now 09:00; A (P1, 60 min) sits 09:00–10:00 and slides with every poll. Before this was
  // protected, B's shortened piece in the gap behind A (10:00–10:40, before a meeting) shrank every
  // poll — 10:00–10:40, 10:05–10:40, … 10:25–10:40 — re-cutting B's rest each time, and was
  // deleted at 09:30.
  const tasks = [task('A', 60, { priority: 1, dueBy: null }), task('B', 120, { priority: 2, minChunkMs: 15 * M, dueBy: null })];
  const events = [ev('m', '10:40', '17:00')];

  it('B is planned past the meeting, and polling 09:00–09:35 writes exactly what it writes with the setting off (A sliding)', async () => {
    const on = world(tasks, { requireStartToTrack: true, fillShortGaps: true }, events);
    const off = world(tasks, { requireStartToTrack: true }, events);
    await on.replan(at('09:00'));
    await off.replan(at('09:00'));
    expect(on.times('B')).toEqual(['Tue 09:00–10:00', 'Tue 10:00–11:00']);
    for (let now = at('09:05'); now <= at('09:35'); now += 5 * M) {
      const a = await on.replan(now);
      const b = await off.replan(now);
      expect(a.google, new Date(now).toISOString()).toEqual(b.google);
    }
    expect(on.times('B')).toEqual(['Tue 09:00–10:00', 'Tue 10:00–11:00']);
  });
});

// ---------------------------------------------------------------------------------------------
// Seeded random days (a fixed LCG: deterministic, no clock).

/** Meetings on Monday and Tuesday that leave short gaps, 1–2 tasks, a buffer. */
function randomDay(seed: number) {
  const { next, pick } = rng(seed);
  const events: CalendarEvent[] = [];
  for (const day of [MON, TUE]) {
    let cur = at('09:00', day) + pick([0, 10, 15, 25, 30, 45]) * M;
    while (cur < at('17:00', day)) {
      const len = pick([15, 20, 30, 45, 60]) * M;
      if (next() < 0.6) events.push(makeEvent({ id: `m${events.length}`, startsAt: new Date(cur), endsAt: new Date(cur + len) }));
      cur += len + pick([20, 35, 40, 45, 50, 55, 70, 90]) * M;
    }
  }
  const [min, max] = pick([[30, 60], [45, 60], [30, 120], [15, 45], [25, 50]] as const);
  const tasks = Array.from({ length: 1 + Math.floor(next() * 2) }, (_, j) => task(`T${j}`, pick([45, 60, 90, 120, 150, 180, 240]), {
    priority: 1 + Math.floor(next() * 3), minChunkMs: min * M, maxChunkMs: max * M, dueBy: null,
  }));
  return { events, tasks, taskBufferMs: pick([0, 5, 10, 15]) * M, offset: pick([137_000, 61_000, 0, 222_000]) };
}

describe('zero calendar writes with the setting on (seeded random days)', () => {
  it('automatic tracking, polled every 5 minutes (off-grid clock): no write after the first plan, hand-overs of shortened pieces included', async () => {
    let differsFromOff = 0;
    for (let k = 0; k < 30; k++) {
      const d = randomDay(900 + k);
      const w = world(d.tasks, { fillShortGaps: true, taskBufferMs: d.taskBufferMs }, d.events);
      const off = world(d.tasks, { taskBufferMs: d.taskBufferMs }, d.events);
      await w.replan(at('08:00') + d.offset);
      await off.replan(at('08:00') + d.offset);
      if (JSON.stringify(w.times()) !== JSON.stringify(off.times())) differsFromOff++;
      for (let now = at('08:00') + d.offset + 5 * M; now <= at('17:30'); now += 5 * M) {
        expect(await w.replan(now), `seed ${900 + k} at ${new Date(now).toISOString()}`).toMatchObject(noWrites);
      }
    }
    // Not vacuous: most of these days have short gaps filled.
    expect(differsFromOff).toBeGreaterThan(15);
  }, 60_000);

  it('an on-time Start on the next piece writes nothing but the press itself (both tracking modes)', async () => {
    let presses = 0;
    for (const requireStartToTrack of [false, true]) {
      for (let k = 0; k < 45; k++) {
        const d = randomDay(1300 + k);
        const w = world(d.tasks, { fillShortGaps: true, requireStartToTrack, taskBufferMs: d.taskBufferMs }, d.events);
        await w.replan(at('08:00'));
        // A piece starting on the quarter hour: Start keeps its times (round15(now) = its start).
        // Off the quarter grid Start pulls the start to round15(now), lengthening the block by up to
        // 7½ minutes, and the hold rule then shrinks the later parts at the press — a known limit of
        // Start itself (replan-after-started §2), with or without this setting.
        const candidate = w.rowsOf().find((r) => r.startsAt.getTime() % (15 * M) === 0);
        if (!candidate) continue;
        const now = candidate.startsAt.getTime();
        const pre = await w.replan(now);
        // Automatic: the pieces before it are frozen history, so getting here writes nothing. Manual:
        // un-started pieces before it slide away (as without the setting); only the press is checked.
        if (!requireStartToTrack) expect(pre, `seed ${1300 + k} before the press`).toMatchObject(noWrites);
        const next = w.rowsOf().find((r) => r.startsAt.getTime() === now && r.startedAt == null);
        if (!next) continue;
        const before = w.snapshot();
        w.start(next, now);
        presses++;
        expect(await w.replan(now), `seed ${1300 + k} manual=${requireStartToTrack}`).toMatchObject(noWrites);
        // The press changed the row's flags only; every row keeps its times and key.
        expect(w.snapshot()).toEqual(before);
      }
    }
    expect(presses).toBeGreaterThan(50);
  });

  it('Start on a LATER part renumbers nothing: rows only move (or the rest is re-cut), no key is reissued, the Started row never moves', async () => {
    let pressed = 0;
    let renumberWrites = 0;
    for (let k = 0; k < 40; k++) {
      const d = randomDay(1700 + k);
      const w = world(d.tasks, { fillShortGaps: true, requireStartToTrack: true, taskBufferMs: d.taskBufferMs }, d.events);
      await w.replan(at('08:00'));
      const rows = w.rowsOf('T0');
      if (rows.length < 3) continue;
      // Early Start on the second part (the user starts it now): it moves to 08:00, keeping its length.
      const target = w.start(rows[1]!, at('08:00'));
      const startedAt = `${target.startsAt.getTime()}-${target.endsAt.getTime()}:${target.engineKey}`;
      const keysOf = (id: string) => new Set(w.rowsOf(id).map((x) => x.engineKey));
      const before = d.tasks.map((tk) => keysOf(tk.id));
      const r = await w.replan(at('08:00'));
      pressed++;
      renumberWrites += r.created + r.deleted;
      // The rest re-flows (updates) and may be re-cut into one piece more or less (a key added at
      // the top, or the top one removed), but no task's pieces are renumbered: a renumber would
      // both remove keys and add new ones (a Google delete + insert per piece).
      d.tasks.forEach((tk, n) => {
        const after = keysOf(tk.id);
        const added = [...after].filter((x) => !before[n]!.has(x));
        const removed = [...before[n]!].filter((x) => !after.has(x));
        expect(added.length === 0 || removed.length === 0, `seed ${1700 + k} ${tk.id}: +${added} −${removed}`).toBe(true);
      });
      const after = w.store.rows().find((x) => x.id === target.id)!;
      expect(`${after.startsAt.getTime()}-${after.endsAt.getTime()}:${after.engineKey}`).toBe(startedAt);
    }
    expect(pressed).toBeGreaterThan(15);
    // Creates + deletes over all presses: only re-cuts of the rest (and other tasks re-flowing).
    expect(renumberWrites).toBeLessThan(pressed);
  });

  it('a task with many more pieces than ceil(remaining / max) and Started rows holding keys in that range: no key is ever reissued', async () => {
    // Three 30-minute gaps a day: a 4 h task becomes eight 30-minute pieces (the plain split would make 4).
    const events = [MON, TUE].flatMap((day) => [ev(`a${day}`, '09:30', '10:00', day), ev(`b${day}`, '10:30', '11:00', day), ev(`c${day}`, '11:30', '17:00', day)]);
    const w = world([task('t1', 240, { dueBy: null })], { fillShortGaps: true, requireStartToTrack: true }, events);
    await w.replan(at('08:00'));
    expect(w.times('t1')).toEqual(['09:00–09:30', '10:00–10:30', '11:00–11:30', 'Tue 09:00–09:30', 'Tue 10:00–10:30', 'Tue 11:00–11:30', 'Wed 09:00–10:00']);
    // Early Start on the 2nd part (key task:t1:1, inside the old ceil(remaining / max) range).
    const target = w.start(w.rowsOf('t1')[1]!, at('08:00'));
    expect(target.engineKey).toBe('task:t1:1');
    const r = await w.replan(at('08:00'));
    expect(r.created === 0 || r.deleted === 0).toBe(true);
    expect(w.store.rows().filter((x) => x.engineKey === 'task:t1:1').map((x) => x.id)).toEqual([target.id]);
    expect(w.times('t1')[0]).toBe('08:00–08:30*');
    expect(await w.replan(at('08:00'))).toMatchObject(noWrites);
  });
});
