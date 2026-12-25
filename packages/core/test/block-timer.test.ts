import { describe, it, expect } from 'vitest';
import { exactStartMs, isShortStarted, shortStartMs, startBlockPatch, stopBlockEndMs } from '../src/block-timer.js';

const at = (hm: string) => Date.parse(`2026-01-05T${hm}:00.000Z`);

describe('startBlockPatch', () => {
  describe('keepBegun (automatic tracking, decision 2026-11-30): a begun block keeps its times', () => {
    it('a running block is only stamped and pinned: no startsAt, no endsAt', () => {
      expect(startBlockPatch(at('09:00'), at('11:00'), at('10:08'), [], undefined, true)).toStrictEqual({
        pinned: true, startedAt: new Date(at('10:08')),
      });
    });

    it('exactly at its start counts as begun: kept too', () => {
      expect(startBlockPatch(at('09:05'), at('10:05'), at('09:05'), [], undefined, true)).toStrictEqual({
        pinned: true, startedAt: new Date(at('09:05')),
      });
    });

    it('a block still to come is moved as without it (early Start keeps its length)', () => {
      expect(startBlockPatch(at('11:00'), at('12:00'), at('10:08'), [], undefined, true)).toStrictEqual(
        startBlockPatch(at('11:00'), at('12:00'), at('10:08')),
      );
    });
  });

  describe('the block has begun (startsAt <= now): the start is pulled to round15(now), the end is kept', () => {
    it('a running block: pulls the start to round15(now), stamps the raw now, pins', () => {
      // 10:08 rounds to 10:15, still before the 11:00 end.
      expect(startBlockPatch(at('09:00'), at('11:00'), at('10:08'))).toStrictEqual({
        pinned: true, startedAt: new Date(at('10:08')), startsAt: new Date(at('10:15')),
      });
    });

    it('rounds to the NEAREST quarter (10:07 → 10:00)', () => {
      expect(startBlockPatch(at('09:00'), at('11:00'), at('10:07')).startsAt).toEqual(new Date(at('10:00')));
    });

    it('now exactly at the start counts as begun: round15 may pull the start EARLIER, the end is still kept', () => {
      // A 5-minute-grid start: 09:05 rounds to 09:00, so the block grows by 5 minutes.
      expect(startBlockPatch(at('09:05'), at('10:05'), at('09:05'))).toStrictEqual({
        pinned: true, startedAt: new Date(at('09:05')), startsAt: new Date(at('09:00')),
      });
    });

    it('round15(now) exactly at the end: the start is left alone (no startsAt key)', () => {
      expect(startBlockPatch(at('10:00'), at('10:15'), at('10:08'))).toStrictEqual({ pinned: true, startedAt: new Date(at('10:08')) });
    });

    it('a block that already ended: the start is left alone (no startsAt key)', () => {
      expect(startBlockPatch(at('09:00'), at('09:30'), at('10:00'))).toStrictEqual({ pinned: true, startedAt: new Date(at('10:00')) });
    });
  });

  describe('Start pressed before the block (now < startsAt): the block moves to round15(now) and keeps its length', () => {
    it('a later block today moves to now', () => {
      expect(startBlockPatch(at('14:00'), at('15:30'), at('10:00'))).toStrictEqual({
        pinned: true, startedAt: new Date(at('10:00')), startsAt: new Date(at('10:00')), endsAt: new Date(at('11:30')),
      });
    });

    it('a block on another day moves to now too (it no longer runs until that far end)', () => {
      const tomorrow = Date.parse('2026-01-06T09:00:00.000Z');
      expect(startBlockPatch(tomorrow, tomorrow + 3_600_000, at('10:08'))).toStrictEqual({
        pinned: true, startedAt: new Date(at('10:08')), startsAt: new Date(at('10:15')), endsAt: new Date(at('11:15')),
      });
    });

    it('round15(now) landing AFTER the planned start (09:08 → 09:15, block at 09:10): the block keeps its times', () => {
      // Moving to round15(now) would push it later than planned; it is about to begin anyway.
      expect(startBlockPatch(at('09:10'), at('10:10'), at('09:08'))).toStrictEqual({ pinned: true, startedAt: new Date(at('09:08')) });
    });

    it('round15(now) equal to the planned start: the block keeps its times', () => {
      expect(startBlockPatch(at('09:00'), at('10:00'), at('08:55'))).toStrictEqual({ pinned: true, startedAt: new Date(at('08:55')) });
    });

    it('the moved block is not clamped against what follows it (the replan plans around a started block)', () => {
      // 10:00–11:00 started at 08:20 → 08:15–09:15, whatever sits at 09:00.
      expect(startBlockPatch(at('10:00'), at('11:00'), at('08:20'))).toMatchObject({
        startsAt: new Date(at('08:15')), endsAt: new Date(at('09:15')),
      });
    });
  });
});

describe('startBlockPatch never moves a block back over time that already counted (recentEnds)', () => {
  it('early Start: the new start is clamped to the latest end in (candidate, now], keeping the length', () => {
    // 10-minute buffer layout: 11:20–12:20 has ended, 12:30–13:30 next, Start at 12:21 (round15 = 12:15).
    expect(startBlockPatch(at('12:30'), at('13:30'), at('12:21'), [at('12:20')])).toMatchObject({
      startsAt: new Date(at('12:20')), endsAt: new Date(at('13:20')),
    });
    // An off-grid end: 09:05–10:05 ended, Start at 10:06 on 10:15–11:15 (round15 = 10:00).
    expect(startBlockPatch(at('10:15'), at('11:15'), at('10:06'), [at('10:05'), at('09:30')])).toMatchObject({
      startsAt: new Date(at('10:05')), endsAt: new Date(at('11:05')),
    });
  });

  it('an end at or before the candidate start does not move it', () => {
    expect(startBlockPatch(at('12:30'), at('13:30'), at('12:21'), [at('12:15'), at('12:10')])).toMatchObject({
      startsAt: new Date(at('12:15')), endsAt: new Date(at('13:15')),
    });
  });

  it('begun block whose snapped start moves EARLIER: clamped too, the end is kept; never later than its own start', () => {
    // Off-grid 09:05–10:05, Start at 09:06 (round15 = 09:00), another piece ended 09:04.
    expect(startBlockPatch(at('09:05'), at('10:05'), at('09:06'), [at('09:04')])).toStrictEqual({
      pinned: true, startedAt: new Date(at('09:06')), startsAt: new Date(at('09:04')),
    });
    expect(startBlockPatch(at('09:05'), at('10:05'), at('09:06'), [at('09:05') + 30_000]).startsAt).toEqual(new Date(at('09:05')));
  });

  it('a begun block whose start moves LATER (it shrinks) is not affected', () => {
    expect(startBlockPatch(at('09:00'), at('11:00'), at('10:08'), [at('10:05')]).startsAt).toEqual(new Date(at('10:15')));
  });

  it('… unless the snapped start would land on time that already counted: then it is that later end', () => {
    // Un-started 11:15–11:55, Start at 11:34 (round15 = 11:30), another block ended 11:32.
    expect(startBlockPatch(at('11:15'), at('11:55'), at('11:34'), [at('11:32'), at('11:31')])).toStrictEqual({
      pinned: true, startedAt: new Date(at('11:34')), startsAt: new Date(at('11:32')),
    });
  });
});

describe('startBlockPatch from an exact start (the 5th argument replaces round15(now))', () => {
  it('early Start: the block moves to the exact start and keeps its length', () => {
    // Hand-placed 09:15–10:15 running, Start at 09:17:40 on 11:00–12:00 → 09:17–10:17, not 09:15–10:15.
    expect(startBlockPatch(at('11:00'), at('12:00'), at('09:17') + 40_000, [], at('09:17'))).toStrictEqual({
      pinned: true, startedAt: new Date(at('09:17') + 40_000), startsAt: new Date(at('09:17')), endsAt: new Date(at('10:17')),
    });
  });

  it('begun block: the start is pulled to the exact start, the end is kept', () => {
    expect(startBlockPatch(at('09:00'), at('10:00'), at('09:17') + 40_000, [], at('09:17'))).toStrictEqual({
      pinned: true, startedAt: new Date(at('09:17') + 40_000), startsAt: new Date(at('09:17')),
    });
    // Begun within the current minute: pulled EARLIER to the exact start (it grows by the seconds).
    expect(startBlockPatch(at('09:17') + 30_000, at('10:00'), at('09:17') + 40_000, [], at('09:17')).startsAt).toEqual(new Date(at('09:17')));
  });

  it('the recentEnds clamp still holds it back: the start is the later of the exact start and the latest counted end', () => {
    expect(startBlockPatch(at('11:00'), at('12:00'), at('09:17') + 40_000, [at('09:17') + 20_000], at('09:17'))).toMatchObject({
      startsAt: new Date(at('09:17') + 20_000), endsAt: new Date(at('10:17') + 20_000),
    });
    // An end at or before the exact start does not move it (from round15 = 09:15, this 09:16 would).
    expect(startBlockPatch(at('11:00'), at('12:00'), at('09:17') + 40_000, [at('09:16')], at('09:17')).startsAt).toEqual(new Date(at('09:17')));
  });

  it('a begun block that has already ended at the exact start keeps its times (no startsAt key)', () => {
    expect(startBlockPatch(at('09:00'), at('09:17'), at('09:17') + 40_000, [], at('09:17'))).toStrictEqual({
      pinned: true, startedAt: new Date(at('09:17') + 40_000),
    });
  });
});

describe('exactStartMs: where Start begins a block when a hand-placed running block would otherwise be left whole beside it', () => {
  it('no such block: null (Start keeps round15)', () => {
    expect(exactStartMs(at('09:17'), [])).toBeNull();
  });

  it('the current minute, truncated, when every such block began before it', () => {
    expect(exactStartMs(at('09:17') + 40_000, [at('09:15')])).toBe(at('09:17'));
    expect(exactStartMs(at('09:17'), [at('09:15'), at('09:16')])).toBe(at('09:17'));
  });

  it('pressed within the minute such a block began: the current second, truncated (Google keeps whole seconds)', () => {
    expect(exactStartMs(at('09:15') + 40_123, [at('09:15')])).toBe(at('09:15') + 40_000);
    expect(exactStartMs(at('09:17') + 40_123, [at('09:15'), at('09:17') + 10_000])).toBe(at('09:17') + 40_000);
  });

  it('every such block began within the current second: null (never milliseconds: Start keeps round15, those are left whole)', () => {
    expect(exactStartMs(at('09:15') + 40_123, [at('09:15') + 40_000])).toBeNull();
    expect(exactStartMs(at('09:15') + 400, [at('09:15')])).toBeNull();
    expect(exactStartMs(at('09:17'), [at('09:17')])).toBeNull();
  });

  it('some began within the current second, others before: chosen for the others alone (the ones begun this second are left whole)', () => {
    expect(exactStartMs(at('09:17') + 40_000, [at('09:16'), at('09:17') + 40_000])).toBe(at('09:17'));
    expect(exactStartMs(at('09:17') + 40_500, [at('09:17') + 10_000, at('09:17') + 40_500])).toBe(at('09:17') + 40_000);
    expect(exactStartMs(at('09:17') + 40_500, [at('09:17') + 10_000, at('09:17') + 40_000])).toBe(at('09:17') + 40_000);
  });

  it('always a whole second, a whole minute whenever every cuttable block began before it, and after every one it cuts', () => {
    let seed = 42; // deterministic LCG
    const rand = (n: number) => { seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648; return seed % n; };
    for (let i = 0; i < 500; i++) {
      const now = at('09:00') + rand(3_600_000);
      const starts = Array.from({ length: 1 + (i % 3) }, () => now - rand(120_000));
      const r = exactStartMs(now, starts);
      if (r == null) continue;
      expect(r % 1_000, `${now} ${starts}`).toBe(0);
      expect(r).toBeLessThanOrEqual(now);
      const cut = starts.filter((s) => s < r);
      expect(cut.length).toBeGreaterThan(0);
      if (Math.max(...starts.filter((s) => s < Math.floor(now / 1_000) * 1_000)) < Math.floor(now / 60_000) * 60_000) expect(r % 60_000).toBe(0);
    }
  });
});

describe('stopBlockEndMs', () => {
  it('ends at round15(now) inside the block', () => {
    expect(stopBlockEndMs(at('09:00'), at('11:00'), at('10:08'))).toBe(at('10:15'));
  });

  it('never ends before start + 15 min (no zero-length block)', () => {
    expect(stopBlockEndMs(at('10:00'), at('11:00'), at('10:02'))).toBe(at('10:15'));
  });

  it('never ends after the original end (Stop only shortens)', () => {
    expect(stopBlockEndMs(at('09:00'), at('09:30'), at('10:00'))).toBe(at('09:30'));
  });

  it('the original end wins over the start + 15 min floor for a block shorter than 15 min', () => {
    expect(stopBlockEndMs(at('09:00'), at('09:10'), at('08:00'))).toBe(at('09:10'));
  });
});

describe('Start never leaves a block already over at the press (shortStartMs)', () => {
  const S = 1000;
  const M = 60 * S;
  const spanOf = (startsAt: number, endsAt: number, now: number, recentEnds: number[] = [], from?: number) => {
    const patch = startBlockPatch(startsAt, endsAt, now, recentEnds, from);
    return [(patch.startsAt ?? new Date(startsAt)).getTime(), (patch.endsAt ?? new Date(endsAt)).getTime()];
  };

  it('a 5-minute block pressed at 10:06:30: 10:06–10:11, not the 10:00–10:05 that is over', () => {
    const now = at('10:06') + 30 * S;
    expect(startBlockPatch(at('10:30'), at('10:35'), now)).toStrictEqual({
      pinned: true, startedAt: new Date(now), startsAt: new Date(at('10:06')), endsAt: new Date(at('10:11')),
    });
  });

  it('exactly over at the press counts as over; one that still runs, however briefly, keeps its snapped start', () => {
    expect(spanOf(at('10:30'), at('10:35'), at('10:05'))).toEqual([at('10:05'), at('10:10')]);
    expect(spanOf(at('10:30'), at('10:35'), at('10:05') - 1)).toEqual([at('10:00'), at('10:05')]);
    expect(spanOf(at('10:30'), at('10:38'), at('10:07'))).toEqual([at('10:00'), at('10:08')]);
  });

  it('judged after the recentEnds clamp: a counted end that leaves the block running keeps the start there', () => {
    expect(spanOf(at('10:30'), at('10:35'), at('10:07'), [at('10:04')])).toEqual([at('10:04'), at('10:09')]);
    expect(spanOf(at('10:30'), at('10:35'), at('10:07'), [at('10:01')])).toEqual([at('10:07'), at('10:12')]);
  });

  it('a block under a minute begins at the current second, one under a second at the press', () => {
    const now = at('10:06') + 30 * S + 700;
    expect(spanOf(at('10:30'), at('10:30') + 10 * S, now)).toEqual([at('10:06') + 30 * S, at('10:06') + 40 * S]);
    expect(spanOf(at('10:30'), at('10:30') + 500, now)).toEqual([now, now + 500]);
  });

  it('holds for every length, press and start, with or without counted ends; a block of 7.5 minutes or more is untouched', () => {
    for (let length = 30 * S; length <= 20 * M; length += 30 * S) {
      for (let now = at('10:00'); now < at('10:15'); now += 25 * S) {
        for (const startsAt of [now + 10 * S, now + 6 * M, at('12:00')]) {
          for (const recentEnds of [[], [now - 3 * M], [now]]) {
            const [start, end] = spanOf(startsAt, startsAt + length, now, recentEnds);
            expect(end! > now).toBe(true);
            expect(end! - start!).toBe(length);
            expect(start! <= startsAt).toBe(true);
            if (length >= 7.5 * M) expect(shortStartMs(startsAt, startsAt + length, now, recentEnds)).toBeNull();
          }
        }
      }
    }
  });

  it('isShortStarted: only a block with the very times such a Start gave it', () => {
    const b = (start: number, end: number, startedAt: number | null) => ({ startsAt: new Date(start), endsAt: new Date(end), startedAt: startedAt == null ? null : new Date(startedAt) });
    const press = at('10:06') + 30 * S;
    expect(isShortStarted(b(at('10:06'), at('10:11'), press))).toBe(true);
    expect(isShortStarted(b(at('10:06') + 30 * S, at('10:06') + 40 * S, press + 700))).toBe(true); // under a minute: the second
    expect(isShortStarted(b(at('10:06'), at('10:11'), null))).toBe(false); // never Started
    expect(isShortStarted(b(at('10:05'), at('10:10'), press))).toBe(false); // another start
    expect(isShortStarted(b(at('10:06'), at('10:40'), press))).toBe(false); // resized: not short any more
    expect(isShortStarted(b(at('10:15'), at('10:20'), at('10:08')))).toBe(false); // snapped ahead as usual
    expect(isShortStarted(b(at('10:00'), at('10:10'), at('10:07')))).toBe(false); // snapped back as usual
  });

  it('never applies to a block that has begun or that keeps its times', () => {
    expect(shortStartMs(at('10:05'), at('10:10'), at('10:07'))).toBeNull();
    expect(shortStartMs(at('10:10'), at('10:15'), at('10:08'))).toBeNull(); // round15 = 10:15, after its start
  });
});
