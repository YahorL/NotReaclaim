import { afterEach, describe, it, expect, vi } from 'vitest';
import { OAUTH_PURGE_INTERVAL_MS, runOAuthPurge, startOAuthPurge } from '../src/oauth-purge.js';
import { fakeOAuthRepo } from './fakes.js';

const NOW = Date.parse('2026-12-17T12:00:00.000Z');
const COUNTS = { grants: 1, authCodes: 2, accessTokens: 3, refreshTokens: 4 };

function logs() {
  return { info: vi.fn(), warn: vi.fn() };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('runOAuthPurge', () => {
  it('purges as of now and logs the counts', async () => {
    const purgeExpired = vi.fn().mockResolvedValue(COUNTS);
    const log = logs();

    await runOAuthPurge({ purgeExpired, now: () => NOW, log });

    expect(purgeExpired).toHaveBeenCalledWith(new Date(NOW));
    expect(log.info).toHaveBeenCalledWith(COUNTS, 'oauth housekeeping: expired rows purged');
    expect(log.warn).not.toHaveBeenCalled();
  });

  it('is best effort: a failing purge is logged (name and code only), never thrown', async () => {
    const err = Object.assign(new Error('query failed for tokenHash abc'), { code: 'P1001' });
    const purgeExpired = vi.fn().mockRejectedValue(err);
    const log = logs();

    await expect(runOAuthPurge({ purgeExpired, now: () => NOW, log })).resolves.toBeUndefined();

    expect(log.warn).toHaveBeenCalledWith({ errName: 'Error', errCode: 'P1001' }, 'oauth housekeeping: purge failed (retried in 24 h)');
  });

  it('runs against the in-memory repo with the Postgres semantics', async () => {
    const repo = fakeOAuthRepo({ now: () => NOW });
    const log = logs();

    await runOAuthPurge({ purgeExpired: (now) => repo.purgeExpired(now), now: () => NOW, log });

    expect(log.info).toHaveBeenCalledWith({ grants: 0, authCodes: 0, accessTokens: 0, refreshTokens: 0 }, 'oauth housekeeping: expired rows purged');
  });
});

describe('startOAuthPurge', () => {
  it('purges at once, then every 24 h, never two at a time; stop ends it', async () => {
    vi.useFakeTimers();
    let release!: () => void;
    const purgeExpired = vi.fn()
      .mockImplementationOnce(() => new Promise((resolve) => { release = () => resolve(COUNTS); }))
      .mockResolvedValue(COUNTS);
    const log = logs();

    const purge = startOAuthPurge({ purgeExpired, now: () => Date.now(), log });
    expect(OAUTH_PURGE_INTERVAL_MS).toBe(24 * 3_600_000);
    expect(purgeExpired).toHaveBeenCalledTimes(1);

    // The first run is still going when the interval fires: skipped.
    await vi.advanceTimersByTimeAsync(OAUTH_PURGE_INTERVAL_MS);
    expect(purgeExpired).toHaveBeenCalledTimes(1);
    release();
    await vi.advanceTimersByTimeAsync(0);

    await vi.advanceTimersByTimeAsync(OAUTH_PURGE_INTERVAL_MS);
    expect(purgeExpired).toHaveBeenCalledTimes(2);

    purge.stop();
    await vi.advanceTimersByTimeAsync(3 * OAUTH_PURGE_INTERVAL_MS);
    expect(purgeExpired).toHaveBeenCalledTimes(2);
  });
});
