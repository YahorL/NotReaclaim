import type { OAuthPurgeCounts } from '@notreclaim/db';

/** How often the OAuth housekeeping runs (and once at start). */
export const OAUTH_PURGE_INTERVAL_MS = 24 * 3_600_000;

export interface OAuthPurgeDeps {
  /** OAuthRepository.purgeExpired. */
  purgeExpired: (now: Date) => Promise<OAuthPurgeCounts>;
  now: () => number;
  log: {
    info: (fields: object, message: string) => void;
    warn: (fields: object, message: string) => void;
  };
}

/**
 * One best-effort OAuth housekeeping run (oauth-repository.ts purgeExpired): expired codes and
 * tokens, revoked grants, and grants with no valid refresh token for over 30 days. Never throws:
 * a failure logs the error's name and code only (a repository error can quote its query
 * arguments, i.e. token hashes) and the next run tries again.
 */
export async function runOAuthPurge(deps: OAuthPurgeDeps): Promise<void> {
  try {
    const counts = await deps.purgeExpired(new Date(deps.now()));
    deps.log.info(counts, 'oauth housekeeping: expired rows purged');
  } catch (err) {
    const e = err as { name?: unknown; code?: unknown } | null;
    deps.log.warn({ errName: e?.name, errCode: e?.code }, 'oauth housekeeping: purge failed (retried in 24 h)');
  }
}

/**
 * Thin impure shell, like startPoller: one run now, then one every OAUTH_PURGE_INTERVAL_MS, never
 * two at a time; the timer does not keep the process alive. Used by server.ts.
 */
export function startOAuthPurge(deps: OAuthPurgeDeps): { stop: () => void } {
  let running = false;
  const run = () => {
    if (running) return;
    running = true;
    void runOAuthPurge(deps).finally(() => {
      running = false;
    });
  };
  run();
  const timer = setInterval(run, OAUTH_PURGE_INTERVAL_MS);
  timer.unref?.();
  return { stop: () => clearInterval(timer) };
}
