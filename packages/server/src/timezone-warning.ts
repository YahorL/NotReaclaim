/**
 * A replan of a user whose stored `settings.timezone` is not a valid IANA zone plans in UTC
 * (core's ComputeHooks.onTimezoneFallback says so). That runs on every mutation and every poll,
 * so the warning is given once per user and stored zone for the life of the process; a different
 * invalid zone warns again. In memory only: one entry per user, at most one line per user per
 * process start for an unchanged zone.
 */
export function createTimezoneFallbackWarner(
  warn: (fields: Record<string, unknown>, message: string) => void,
): (userId: string, storedTimezone: string) => void {
  const warnedZone = new Map<string, string>();
  return (userId, storedTimezone) => {
    if (warnedZone.get(userId) === storedTimezone) return;
    warnedZone.set(userId, storedTimezone);
    warn({ userId, storedTimezone }, 'stored time zone is invalid; planning in UTC');
  };
}
