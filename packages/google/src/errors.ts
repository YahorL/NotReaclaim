/** The user has not connected Google (no stored refresh token). */
export class GoogleNotConnectedError extends Error {
  constructor(userId: string) {
    super(`User ${userId} has not connected Google`);
    this.name = 'GoogleNotConnectedError';
  }
}

/** Google returned HTTP 410: the sync token expired and a full resync is needed. */
export class SyncTokenExpiredError extends Error {
  constructor(message = 'Sync token expired (HTTP 410)') {
    super(message);
    this.name = 'SyncTokenExpiredError';
  }
}

/**
 * A non-2xx response from the Google Calendar API. `reason` and `domain` are Google's own error
 * classification (`error.errors[0]` of a JSON body, e.g. reason "rateLimitExceeded" in domain
 * "usageLimits"); undefined when the body did not carry them. `message` goes to the server log, so
 * it says no more than these: never Google's body.
 */
export class GoogleApiError extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly reason?: string,
    public readonly domain?: string,
  ) {
    super(`Google API error ${status}: ${message}`);
    this.name = 'GoogleApiError';
  }
}

/**
 * A Calendar API request, or a sign-in's code exchange, got no complete answer within the
 * client's timeout. It is a failed Google call like any other GoogleApiError (the server answers
 * 502; a poll cycle logs it and the next cycle retries) — never a revoked grant or an expired sync
 * token. `status` is the conventional 504 (gateway timeout); Google itself sent nothing.
 */
export class GoogleTimeoutError extends GoogleApiError {
  constructor(public readonly timeoutMs: number) {
    super(504, `no response within ${timeoutMs} ms`);
    this.name = 'GoogleTimeoutError';
  }
}

/**
 * A Calendar API request, or a sign-in's code exchange, that never reached Google, or got no
 * usable answer (DNS, TLS, a refused or reset connection, an unreadable body). `cause` is `fetch`'s
 * own error, or for a sign-in only the network code. Raised only at the client boundary, so a
 * TypeError thrown by our own code is never taken for one. Like a timeout it is not an answer
 * about one event: it says Google cannot be reached right now (see isGoogleNoAnswer). `status` is
 * the conventional 503.
 */
export class GoogleNetworkError extends GoogleApiError {
  constructor(public readonly cause: unknown) {
    super(503, `no answer: ${cause instanceof Error ? cause.message : String(cause)}`);
    this.name = 'GoogleNetworkError';
  }
}

/**
 * OAuth/token failure. May be transient (outage, timeout) — see GoogleGrantRevokedError. `message`
 * goes to the server log: our own words, never the library's (it can be Google's whole answer).
 */
export class GoogleAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GoogleAuthError';
  }
}

/**
 * Google refused the stored refresh token itself (`invalid_grant`): the user revoked access,
 * changed their password, or the grant expired. Unlike a plain GoogleAuthError this is
 * permanent, so it — and only it — may flag the connection as broken and ask for a re-consent.
 */
export class GoogleGrantRevokedError extends GoogleAuthError {
  constructor(message = 'Google refresh token was revoked or has expired') {
    super(message);
    this.name = 'GoogleGrantRevokedError';
  }
}

/**
 * Google's documented 403 usage limits (domain "usageLimits"): the two rate limits ("use
 * exponential backoff") and `quotaExceeded`, an anti-abuse limit that can last longer — a later
 * attempt retries all three either way. A listed reason counts even without its domain. Every
 * other 403 (`forbiddenForNonOrganizer`, an unknown or unparsed reason) is a real refusal of
 * that one event.
 */
const USAGE_LIMIT_REASONS: ReadonlySet<string> = new Set(['rateLimitExceeded', 'userRateLimitExceeded', 'quotaExceeded']);
export function isGoogleUsageLimit(err: unknown): boolean {
  return err instanceof GoogleApiError && err.status === 403
    && (err.domain === 'usageLimits' || (err.reason != null && USAGE_LIMIT_REASONS.has(err.reason)));
}

/**
 * Google gave NO answer at all: the request timed out or never reached it. Not about one event
 * (unlike any answer, even a 5xx): Google cannot be reached right now.
 */
export function isGoogleNoAnswer(err: unknown): boolean {
  return err instanceof GoogleTimeoutError || err instanceof GoogleNetworkError;
}

/**
 * Google cannot be used for this cycle, so the plan is made without it (deferred) instead of the
 * cycle failing: no answer at all (a timeout, a network failure), a failed token refresh —
 * including a revoked grant, which then waits for the user to reconnect — a rejected access token
 * (401), or Google saying it is struggling (429, any 5xx, a 403 usage limit). Never a bare
 * TypeError or an unknown error (a bug must stay loud), nor an answer about the request itself
 * (another 4xx, an expired sync token, a missing Google account).
 */
export function isGoogleUnusable(err: unknown): boolean {
  if (isGoogleNoAnswer(err) || err instanceof GoogleAuthError) return true;
  if (!(err instanceof GoogleApiError)) return false;
  return err.status === 401 || err.status === 429 || err.status >= 500 || isGoogleUsageLimit(err);
}
