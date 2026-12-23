import { describe, it, expect } from 'vitest';
import { createRateLimiter } from '../src/rate-limit.js';

describe('createRateLimiter', () => {
  it('is a fixed-window counter per key that resets and prunes stale keys', () => {
    let t = 0;
    const limiter = createRateLimiter({ limit: 2, windowMs: 1_000, now: () => t });
    expect([limiter.hit('a'), limiter.hit('a'), limiter.hit('a')]).toEqual([true, true, false]);
    expect(limiter.hit('b')).toBe(true);
    t = 999;
    expect(limiter.hit('a')).toBe(false);
    t = 1_000;
    expect(limiter.hit('a')).toBe(true); // a fresh window; 'b' ended, so it is pruned
    expect(limiter.size()).toBe(1);
    t = 1_500;
    limiter.hit('b');
    expect(limiter.size()).toBe(2);
    t = 5_000;
    limiter.hit('c');
    expect(limiter.size()).toBe(1);
  });

  it('reads no clock until the first hit', () => {
    let reads = 0;
    const limiter = createRateLimiter({ limit: 1, windowMs: 1_000, now: () => { reads += 1; return 0; } });
    expect(reads).toBe(0);
    limiter.hit('a');
    expect(reads).toBe(1);
  });

  it('counts down to the end of the window for a key over the limit, and answers 0 for any other', () => {
    let t = 0;
    const limiter = createRateLimiter({ limit: 2, windowMs: 1_000, now: () => t });
    expect(limiter.retryAfterMs('a')).toBe(0);
    limiter.hit('a');
    t = 300;
    limiter.hit('a');
    expect(limiter.retryAfterMs('a')).toBe(0); // at the limit, not over it
    limiter.hit('a');
    expect(limiter.retryAfterMs('a')).toBe(700);
    t = 1_000;
    expect(limiter.retryAfterMs('a')).toBe(0);
  });

  it('forgets a key on reset', () => {
    const limiter = createRateLimiter({ limit: 1, windowMs: 1_000, now: () => 0 });
    limiter.hit('a');
    limiter.hit('b');
    expect(limiter.hit('a')).toBe(false);
    limiter.reset('a');
    expect(limiter.hit('a')).toBe(true);
    expect(limiter.hit('b')).toBe(false);
  });

  it('with maxKeys, never tracks more: a new key pushes out the one whose window started first', () => {
    let t = 0;
    const limiter = createRateLimiter({ limit: 1, windowMs: 1_000, maxKeys: 2, now: () => t });
    limiter.hit('a');
    t = 500;
    limiter.hit('b');
    t = 1_000;
    limiter.hit('a'); // a's first window ended, so b's is now the oldest
    t = 1_100;
    limiter.hit('c');
    expect(limiter.size()).toBe(2);
    expect(limiter.hit('a')).toBe(false); // still counted
    expect(limiter.hit('c')).toBe(false);
    for (let i = 0; i < 100; i += 1) limiter.hit(`flood-${i}`);
    expect(limiter.size()).toBe(2);
  });
});
