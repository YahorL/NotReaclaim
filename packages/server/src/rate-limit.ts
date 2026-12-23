export interface RateLimiter {
  /** Count one request for `key`; false once the key is over the limit in its current window. */
  hit(key: string): boolean;
  /** How long until a key that is over the limit is accepted again; 0 for one that is not. */
  retryAfterMs(key: string): number;
  /** Forget `key`: its next hit starts a new window. */
  reset(key: string): void;
  /** Keys currently tracked (for tests). */
  size(): number;
}

/**
 * A fixed-window counter per key: a key's window starts at its first hit and lasts `windowMs`.
 * Keys whose window has ended are pruned at most once per window, so memory stays bounded by
 * the keys seen in roughly the last two windows. `maxKeys` is a hard cap on top, for keys a
 * stranger can make up: a new key then pushes out the one whose window started first.
 */
export function createRateLimiter(opts: { limit: number; windowMs: number; maxKeys?: number; now: () => number }): RateLimiter {
  // In order of window start: a new window is always (re)inserted at the end.
  const windows = new Map<string, { start: number; count: number }>();
  let lastPrune: number | undefined; // from the first hit: creating a limiter reads no clock

  function prune(t: number): void {
    lastPrune ??= t;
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
        windows.delete(key);
        if (opts.maxKeys !== undefined && windows.size >= opts.maxKeys) {
          const [oldest] = windows.keys();
          if (oldest !== undefined) windows.delete(oldest);
        }
        windows.set(key, w);
      }
      w.count += 1;
      return w.count <= opts.limit;
    },
    retryAfterMs(key) {
      const w = windows.get(key);
      return w && w.count > opts.limit ? Math.max(0, w.start + opts.windowMs - opts.now()) : 0;
    },
    reset(key) {
      windows.delete(key);
    },
    size: () => windows.size,
  };
}
