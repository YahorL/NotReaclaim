import { describe, it, expect, vi } from 'vitest';
import type { RateLimiter } from '../src/rate-limit.js';
import { buildTestApp } from './fakes.js';

/**
 * The login limiter's memory cap where it is used (rate-limit.test.ts covers the mechanism). The
 * real cap takes 100,000 sign-ins to reach, so a cap the app asks for is made here with room for 3
 * addresses; an app that asked for none would get none.
 */
const created = vi.hoisted(() => [] as Array<{ maxKeys: number | undefined; limiter: RateLimiter }>);
vi.mock('../src/rate-limit.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../src/rate-limit.js')>();
  return {
    ...real,
    createRateLimiter: (opts: Parameters<typeof real.createRateLimiter>[0]) => {
      const limiter = real.createRateLimiter(opts.maxKeys === undefined ? opts : { ...opts, maxKeys: 3 });
      created.push({ maxKeys: opts.maxKeys, limiter });
      return limiter;
    },
  };
});

describe('POST /auth/login under a flood of made-up addresses', () => {
  it('counts a bounded number of addresses, and still answers new ones', async () => {
    const { app } = buildTestApp();
    expect(created.map((c) => c.maxKeys)).toEqual([100_000]);
    for (let i = 0; i < 10; i += 1) {
      const res = await app.inject({ method: 'POST', url: '/auth/login', payload: { email: `made-up-${i}@example.com`, password: 'x' } });
      expect(res.statusCode).toBe(401);
    }
    expect(created[0]!.limiter.size()).toBe(3);
  });
});
