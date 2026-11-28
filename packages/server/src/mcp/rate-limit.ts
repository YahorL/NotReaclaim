export interface RateLimiter {
  /** Count one request for `key`; false once the key is over the limit in its current window. */
  hit(key: string): boolean;
  /** Keys currently tracked (for tests). */
  size(): number;
}

/**
 * A fixed-window counter per key: a key's window starts at its first hit and lasts `windowMs`.
 * Keys whose window has ended are pruned at most once per window, so memory stays bounded by
 * the keys seen in roughly the last two windows.
 */
export function createRateLimiter(opts: { limit: number; windowMs: number; now: () => number }): RateLimiter {
  const windows = new Map<string, { start: number; count: number }>();
  let lastPrune = opts.now();

  function prune(t: number): void {
    if (t - lastPrune < opts.windowMs) return;
    lastPrune = t;
    for (const [key, w] of windows) if (t - w.start >= opts.windowMs) windows.delete(key);
  }

  return {
    hit(key) {
      const t = opts.now();
      prune(t);
      let w = windows.get(key);
      if (!w || t - w.start >= opts.windowMs) {
        w = { start: t, count: 0 };
        windows.set(key, w);
      }
      w.count += 1;
      return w.count <= opts.limit;
    },
    size: () => windows.size,
  };
}
