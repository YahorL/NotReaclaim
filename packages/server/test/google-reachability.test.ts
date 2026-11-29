import { describe, it, expect, vi } from 'vitest';
import { createGoogleReachability, GOOGLE_BACKOFF_MS } from '../src/google-reachability.js';

describe('google reachability (per user, in memory)', () => {
  it('backs a user off for about two minutes after Google could not be used; a later failure extends it', () => {
    const r = createGoogleReachability();
    expect(GOOGLE_BACKOFF_MS).toBe(120_000);
    expect(r.isBackedOff('u1', 1000)).toBe(false);
    r.markUnusable('u1', 1000);
    expect(r.isBackedOff('u1', 1000 + GOOGLE_BACKOFF_MS - 1)).toBe(true);
    expect(r.isBackedOff('u1', 1000 + GOOGLE_BACKOFF_MS)).toBe(false);
    r.markUnusable('u1', 50_000);
    expect(r.isBackedOff('u1', 50_000 + GOOGLE_BACKOFF_MS - 1)).toBe(true);
    expect(r.isBackedOff('u2', 50_000)).toBe(false); // users never affect each other
  });

  it('reports transitions only — one change each way, never per cycle — and since when', () => {
    const onChange = vi.fn();
    const r = createGoogleReachability({ onChange });
    const cause = new Error('timeout');
    r.markUnusable('u1', 1000, cause);
    r.markUnusable('u1', 2000);
    r.markUnusable('u1', 3000);
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith('u1', true, cause);
    expect(r.unreachableSince('u1')).toBe(1000); // the first, not the latest
    r.markUsable('u1');
    r.markUsable('u1');
    expect(onChange).toHaveBeenCalledTimes(2);
    expect(onChange).toHaveBeenLastCalledWith('u1', false, undefined);
    expect(r.unreachableSince('u1')).toBeNull();
    expect(r.isBackedOff('u1', 1500)).toBe(false);
  });

  it('a throwing reporter never breaks the bookkeeping', () => {
    const r = createGoogleReachability({ onChange: () => { throw new Error('logger down'); } });
    expect(() => r.markUnusable('u1', 1)).not.toThrow();
    expect(r.isBackedOff('u1', 2)).toBe(true);
  });
});

describe('allowRetry and forget (Review B, 2026-11-29)', () => {
  it('allowRetry lifts the back-off silently and keeps "unreachable since"; forget drops the state silently', () => {
    const onChange = vi.fn();
    const r = createGoogleReachability({ onChange });
    r.markUnusable('u1', 1000);
    r.allowRetry('u1');
    expect(r.isBackedOff('u1', 1001)).toBe(false);
    expect(r.unreachableSince('u1')).toBe(1000);
    r.markUnusable('u1', 5000); // still unreachable: no second transition
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(r.unreachableSince('u1')).toBe(1000);
    r.forget('u1');
    expect(r.unreachableSince('u1')).toBeNull();
    expect(onChange).toHaveBeenCalledTimes(1);
    r.allowRetry('u2'); // unknown user: nothing
    expect(r.unreachableSince('u2')).toBeNull();
  });
});

describe('a lasting outage is reported again at a low rate (Review A, 2026-11-29)', () => {
  it('while the state lasts, at most one "still" report per hour, carrying the cause; never a transition', () => {
    const onChange = vi.fn();
    const onStill = vi.fn();
    const r = createGoogleReachability({ onChange, onStill });
    const HOUR = 60 * 60_000;
    const cause = new Error('401');
    r.markUnusable('u1', 0, cause);
    r.markUnusable('u1', HOUR - 1, cause);
    expect(onStill).not.toHaveBeenCalled();
    r.markUnusable('u1', HOUR, cause);
    expect(onStill).toHaveBeenCalledWith('u1', cause, 0);
    r.markUnusable('u1', HOUR + 1000, cause);
    r.markUnusable('u1', 2 * HOUR - 1, cause);
    expect(onStill).toHaveBeenCalledTimes(1);
    r.markUnusable('u1', 2 * HOUR, cause);
    expect(onStill).toHaveBeenCalledTimes(2);
    expect(onChange).toHaveBeenCalledTimes(1);
  });
});
