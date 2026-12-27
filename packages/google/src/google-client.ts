import { OAuth2Client } from 'google-auth-library';
import type {
  GoogleClient,
  GoogleEvent,
  GoogleEventWrite,
  GoogleIdentity,
  GoogleTokens,
  ListEventsArgs,
  ListEventsResult,
} from './client.js';
import { GoogleApiError, GoogleAuthError, GoogleNetworkError, GoogleGrantRevokedError, GoogleTimeoutError, SyncTokenExpiredError } from './errors.js';

const SCOPES = ['openid', 'email', 'https://www.googleapis.com/auth/calendar'];
/** The public MCP sign-in only learns who the owner is: never calendar access. */
const IDENTITY_SCOPES = ['openid', 'email'];
const CALENDAR_API = 'https://www.googleapis.com/calendar/v3';
/**
 * Every attempt at a Google request is cut off after this long. A Calendar request and the
 * exchange of a sign-in code make one attempt; the other OAuth requests (google-auth-library:
 * token refresh, id_token certificates) retry a timed-out attempt twice, so a hung endpoint takes
 * about three times this (see createGoogleClient).
 */
const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;

export interface GoogleClientConfig {
  clientId: string;
  clientSecret: string;
  /** Per-attempt timeout; defaults to 15 s. Injectable so tests need not wait for it. */
  requestTimeoutMs?: number;
}

interface RawGoogleEvent {
  id: string;
  status?: string;
  summary?: string;
  start?: { dateTime?: string; date?: string };
  end?: { dateTime?: string; date?: string };
  updated?: string;
}

/** OAuth error bodies are JSON, but read a raw string body too rather than miss a revocation. */
function oauthErrorCode(data: unknown): string | undefined {
  let body = data;
  if (typeof body === 'string') {
    try { body = JSON.parse(body); } catch { return undefined; }
  }
  if (typeof body !== 'object' || body === null) return undefined;
  const code = (body as { error?: unknown }).error;
  return typeof code === 'string' ? code : undefined;
}

/**
 * Distinguish a dead grant from a bad day at Google. google-auth-library rejects an HTTP
 * refusal with a GaxiosError carrying `status`, `response.status` and `response.data` (parsed
 * JSON for a JSON answer, a string for a text one); a DNS failure, refused or reset connection
 * or timeout rejects with a GaxiosError that has no response at all (its `code` is the network
 * code, or "TimeoutError"). Only HTTP 400/401 + `error: "invalid_grant"` means the refresh
 * token is gone — 5xx, 429 and network errors are transient and must not raise a "reconnect"
 * alert.
 */
function isRevokedGrant(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const { response, status } = error as { response?: { status?: number; data?: unknown }; status?: number };
  const httpStatus = response?.status ?? status;
  if (httpStatus !== 400 && httpStatus !== 401) return false;
  return oauthErrorCode(response?.data) === 'invalid_grant';
}

/** Google's one-word OAuth error when the body carries one shaped like it: any other text could be a secret. */
function safeOauthError(data: unknown): string | undefined {
  const word = oauthErrorCode(data);
  return word !== undefined && /^[a-z_]{1,40}$/.test(word) ? word : undefined;
}

/** A failed request's network code, only when shaped like a system error code. */
const safeNetworkCode = (code: unknown) => (typeof code === 'string' && /^[A-Z][A-Z0-9_]{1,59}$/.test(code) ? code : undefined);

/** The library's error for a request it made (a GaxiosError): the only kind that carries the request's config. */
const isFailedRequest = (error: unknown) => typeof error === 'object' && error !== null && 'config' in error;

/** A sign-in request got an answer that says nothing about the code: Google is struggling, ask again later. */
const isTransientStatus = (status: number) => status === 408 || status === 429 || status >= 500;

/**
 * What a failed sign-in request (the code exchange, the id_token certificates) becomes. The
 * library's own error never leaves this module, not even as a `cause`: it holds the request (the
 * code, the client secret) and Google's answer, so a log line of it can carry tokens and the
 * user's email. Ours keep the HTTP status, Google's one-word OAuth error or the network code.
 * - No answer: GoogleTimeoutError / GoogleNetworkError. An answer that Google is struggling, or
 *   any refusal of the certificates: GoogleApiError. So a GoogleApiError means "Google could not
 *   be used", and the sign-in may work later.
 * - Any other answer to the code exchange (`invalid_grant`: an expired, reused or made-up code; a
 *   wrong client secret), or an error of no known kind: GoogleAuthError.
 */
function signInRequestError(error: unknown, step: 'code' | 'certificates', timeoutMs: number): GoogleApiError | GoogleAuthError {
  const { response, code } = (error ?? {}) as { response?: { status: number; data?: unknown }; code?: unknown };
  if (response) {
    const oauthError = safeOauthError(response.data);
    if (step === 'certificates' || isTransientStatus(response.status)) {
      return new GoogleApiError(response.status, `sign-in request failed${oauthError ? ` (${oauthError})` : ''}`, oauthError);
    }
    return new GoogleAuthError(`Google refused the sign-in code (HTTP ${response.status}${oauthError ? `, ${oauthError}` : ''})`);
  }
  if (code === 'TimeoutError') return new GoogleTimeoutError(timeoutMs);
  // Sent, but no usable answer: DNS, TLS, a lost connection, a body that cannot be decompressed. The
  // code says which.
  if (isFailedRequest(error)) return new GoogleNetworkError(safeNetworkCode(code) ?? 'unknown cause');
  return new GoogleAuthError(`Google sign-in failed (${error instanceof Error ? error.name : typeof error})`);
}

/**
 * What a failed token refresh becomes: GoogleGrantRevokedError for a dead grant, else a plain
 * (transient) GoogleAuthError, whatever went wrong. The message is ours, with the HTTP status and
 * Google's one-word error, or the network code: the library's own message can be Google's whole
 * answer or the request's URL, and this one reaches the server log.
 */
function refreshError(error: unknown, timeoutMs: number): GoogleAuthError {
  if (error instanceof GoogleAuthError) return error; // ours: an answer without an access token
  const { response, code } = (error ?? {}) as { response?: { status?: number; data?: unknown }; code?: unknown };
  if (isRevokedGrant(error)) return new GoogleGrantRevokedError(`Google refused the stored refresh token (HTTP ${response?.status}, invalid_grant)`);
  const oauthError = safeOauthError(response?.data);
  const why = response ? `HTTP ${response.status}${oauthError ? `, ${oauthError}` : ''}`
    : code === 'TimeoutError' ? `no response within ${timeoutMs} ms`
      : `no usable answer: ${safeNetworkCode(code) ?? 'unknown cause'}`;
  return new GoogleAuthError(`Google token refresh failed (${why})`);
}

/**
 * Why google-auth-library's verifyIdToken refused an id_token: the opening words of its messages,
 * the only part that is safe to keep — the rest quotes the JWT or its claims (email, Google id).
 */
const ID_TOKEN_REFUSALS = [
  'Wrong number of segments in token', "Can't parse token envelope", "Can't parse token payload", 'No pem found for envelope',
  'Invalid token signature', 'No issue time in token', 'No expiration time in token', 'Expiration time too far in future',
  'Token used too early', 'Token used too late', 'Invalid issuer', 'Wrong recipient',
];

function idTokenError(error: unknown, timeoutMs: number): GoogleApiError | GoogleAuthError {
  if (isFailedRequest(error)) return signInRequestError(error, 'certificates', timeoutMs);
  const message = error instanceof Error ? error.message : '';
  const reason = ID_TOKEN_REFUSALS.find((r) => message.startsWith(r)) ?? 'unknown reason';
  return new GoogleAuthError(`Google's id_token was refused: ${reason}`);
}

function mapEvent(item: RawGoogleEvent): GoogleEvent {
  return {
    id: item.id,
    status: item.status ?? 'confirmed',
    summary: item.summary ?? null,
    start: item.start ?? null,
    end: item.end ?? null,
    updated: item.updated,
  };
}

function eventsPath(calendarId: string): string {
  return `${CALENDAR_API}/calendars/${encodeURIComponent(calendarId)}/events`;
}

function eventPath(calendarId: string, googleEventId: string): string {
  return `${eventsPath(calendarId)}/${encodeURIComponent(googleEventId)}`;
}

function toEventBody(event: GoogleEventWrite, id?: string) {
  return {
    ...(id ? { id } : {}),
    summary: event.summary,
    start: { dateTime: event.startDateTime },
    end: { dateTime: event.endDateTime },
    ...(event.status ? { status: event.status } : {}),
  };
}

/** A Calendar response whose body has already been read in full. */
interface CalendarResponse {
  status: number;
  json<T>(): T;
}

/**
 * One Calendar REST call with Bearer auth; `json`, when given, is sent as a JSON body.
 * A non-ok response throws GoogleApiError unless its status is in `handled`, in which case
 * it is returned for the caller to interpret. The whole exchange — headers AND body — must
 * finish within `timeoutMs`, else it throws GoogleTimeoutError: a hung request would otherwise
 * stall the poll cycle (and every later one, behind its re-entrancy guard) indefinitely.
 */
async function calendarFetch(
  timeoutMs: number,
  accessToken: string,
  url: string | URL,
  init: { method?: string; json?: unknown } = {},
  handled: number[] = [],
): Promise<CalendarResponse> {
  const hasBody = init.json !== undefined;
  const signal = AbortSignal.timeout(timeoutMs);
  let res: Response;
  let body: string;
  try {
    res = await fetch(url, {
      ...(init.method ? { method: init.method } : {}),
      headers: {
        Authorization: `Bearer ${accessToken}`,
        ...(hasBody ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(hasBody ? { body: JSON.stringify(init.json) } : {}),
      signal,
    });
  } catch (error) {
    if (signal.aborted) throw new GoogleTimeoutError(timeoutMs);
    // Node's fetch (undici) rejects a request that never got a response — refused or reset
    // connection, closed before the response, a malformed response, DNS, TLS — with
    // TypeError("fetch failed") (the network error as its cause); a reset can also surface under
    // another message with a network code on its cause. Anything else it throws before sending (an
    // invalid header value, a URL it cannot parse) is a bug of ours and is rethrown as it is, so it
    // stays loud instead of reading as "Google unreachable" (Review A and re-review, 2026-11-29).
    if (isNetworkFailure(error)) throw new GoogleNetworkError(error);
    throw withoutToken(error, accessToken);
  }
  try {
    body = await res.text();
  } catch (error) {
    if (signal.aborted) throw new GoogleTimeoutError(timeoutMs);
    // The headers arrived and the body was cut while it was read (undici: TypeError("terminated"),
    // cause UND_ERR_SOCKET): the connection failed, and a write may have landed — no answer.
    throw new GoogleNetworkError(error);
  }
  if (!res.ok && !handled.includes(res.status)) {
    const { reason, domain } = googleErrorDetail(body);
    // Google's body stays here: it is unbounded text of Google's, and the message reaches the log.
    throw new GoogleApiError(res.status, reason ? `${reason}${domain ? ` (${domain})` : ''}` : 'no usable reason', reason, domain);
  }
  return {
    status: res.status,
    json: <T>() => {
      try {
        return JSON.parse(body) as T;
      } catch {
        // The parser's own message quotes the start of the body.
        throw new SyntaxError(`Google Calendar answered HTTP ${res.status} with a body that is not JSON`);
      }
    },
  };
}

/** An error of ours as it is, unless it quotes the access token (fetch quotes a header value it refuses). */
function withoutToken(error: unknown, accessToken: string): unknown {
  const token = accessToken.trim(); // fetch trims the value before it quotes it
  if (!(error instanceof TypeError) || token === '' || !error.message.includes(token)) return error;
  return new TypeError(error.message.replaceAll(token, '[redacted]'));
}

/** Network error codes undici and Node put on a failed request's cause. */
const NETWORK_CODE = /^(UND_ERR_|E(CONN(RESET|REFUSED|ABORTED)|PIPE|TIMEDOUT|NOTFOUND|AI_AGAIN|HOSTUNREACH|NETUNREACH|NETDOWN|PROTO)|HPE_|ERR_SSL_|CERT_|UNABLE_TO_|DEPTH_ZERO_|SELF_SIGNED_)/;

/** fetch's own network failure ("fetch failed"), or a TypeError whose cause carries a network code. */
function isNetworkFailure(error: unknown): boolean {
  if (!(error instanceof TypeError)) return false;
  if (error.message === 'fetch failed') return true;
  const code = (error.cause as { code?: unknown } | undefined)?.code;
  return typeof code === 'string' && NETWORK_CODE.test(code);
}

const isClassification = (v: unknown): v is string => typeof v === 'string' && /^[A-Za-z][A-Za-z0-9._]{0,59}$/.test(v);

/**
 * Google's classification of an error answer, `error.errors[0].reason` / `.domain` of its JSON
 * body (see "Handle API errors" in the Calendar docs). Any other body — not JSON, another shape,
 * fields that are not one word (they reach the log) — yields undefined: the status alone then decides.
 */
function googleErrorDetail(body: string): { reason?: string; domain?: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return {};
  }
  const first = (parsed as { error?: { errors?: unknown } } | null)?.error?.errors;
  const entry = Array.isArray(first) ? (first[0] as { reason?: unknown; domain?: unknown } | undefined) : undefined;
  return {
    ...(isClassification(entry?.reason) ? { reason: entry.reason } : {}),
    ...(isClassification(entry?.domain) ? { domain: entry.domain } : {}),
  };
}

async function writeEvent(
  timeoutMs: number,
  method: 'PUT' | 'PATCH',
  accessToken: string,
  calendarId: string,
  googleEventId: string,
  event: GoogleEventWrite,
): Promise<void> {
  await calendarFetch(timeoutMs, accessToken, eventPath(calendarId, googleEventId), { method, json: toEventBody(event) });
}

/** Real GoogleClient backed by google-auth-library (OAuth) and fetch (Calendar REST). */
export function createGoogleClient(config: GoogleClientConfig): GoogleClient {
  const timeoutMs = config.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  // The OAuth calls (refresh, code exchange, id-token certs) go through google-auth-library's
  // own transport (gaxios), which applies `timeout` to each ATTEMPT and retries: a timed-out or
  // unanswered attempt twice more, a 429/5xx three times more, with backoff. So a hung refresh or
  // certificate request fails after about 3 × timeoutMs (≈ 45 s at the default), not timeoutMs.
  // A timed-out refresh surfaces as a plain (transient) GoogleAuthError — it has no invalid_grant
  // response, so it is never taken for a revocation.
  const oauth = (redirectUri?: string, transport: { retryConfig?: { retry: number } } = {}) =>
    new OAuth2Client({
      clientId: config.clientId,
      clientSecret: config.clientSecret,
      redirectUri,
      transporterOptions: { timeout: timeoutMs, ...transport },
    });

  /**
   * Trades a sign-in code for tokens, in ONE attempt: a code is single use, so when only the
   * answer was lost a retry is refused (`invalid_grant`), which would report a network problem as a
   * bad code — and the server may then revoke the tokens it gave out (RFC 6749 §4.1.2).
   */
  const redeemCode = async (code: string, redirectUri: string) => {
    try {
      // The library hands on whatever JSON a 200 carried, `null` included; the callers check the fields.
      return (await oauth(redirectUri, { retryConfig: { retry: 0 } }).getToken(code)).tokens ?? {};
    } catch (error) {
      throw signInRequestError(error, 'code', timeoutMs);
    }
  };

  /** Who a verified id_token says signed in. */
  const identityOf = async (idToken: string): Promise<GoogleIdentity> => {
    let payload;
    try {
      payload = (await oauth().verifyIdToken({ idToken, audience: config.clientId })).getPayload();
    } catch (error) {
      throw idTokenError(error, timeoutMs);
    }
    if (!payload?.sub || !payload.email) {
      throw new GoogleAuthError('Missing identity in id_token');
    }
    return { googleUserId: payload.sub, email: payload.email, emailVerified: payload.email_verified === true };
  };
  const call = (accessToken: string, url: string | URL, init?: { method?: string; json?: unknown }, handled?: number[]) =>
    calendarFetch(timeoutMs, accessToken, url, init, handled);

  return {
    getConsentUrl(redirectUri, state) {
      return oauth(redirectUri).generateAuthUrl({
        access_type: 'offline',
        prompt: 'consent',
        scope: SCOPES,
        ...(state ? { state } : {}),
      });
    },

    async exchangeCode(code, redirectUri): Promise<GoogleTokens> {
      const tokens = await redeemCode(code, redirectUri);
      if (!tokens.refresh_token || !tokens.access_token || !tokens.id_token) {
        throw new GoogleAuthError('Incomplete token response from Google');
      }
      return {
        refreshToken: tokens.refresh_token,
        accessToken: tokens.access_token,
        expiresAt: tokens.expiry_date ?? 0,
        ...(await identityOf(tokens.id_token)),
      };
    },

    // No access_type (so no refresh token is ever issued) and no calendar scope: this flow
    // must never touch — or be able to replace — the stored calendar grant.
    getIdentityConsentUrl(redirectUri, state) {
      return oauth(redirectUri).generateAuthUrl({
        prompt: 'select_account',
        scope: IDENTITY_SCOPES,
        state,
      });
    },

    async exchangeIdentityCode(code, redirectUri): Promise<GoogleIdentity> {
      const tokens = await redeemCode(code, redirectUri);
      if (!tokens.id_token) {
        throw new GoogleAuthError('No id_token in the sign-in response from Google');
      }
      return identityOf(tokens.id_token);
    },

    async refreshAccessToken(refreshToken) {
      const client = oauth();
      client.setCredentials({ refresh_token: refreshToken });
      try {
        const { credentials } = await client.refreshAccessToken();
        if (!credentials.access_token) throw new GoogleAuthError('No access token after refresh');
        return { accessToken: credentials.access_token, expiresAt: credentials.expiry_date ?? 0 };
      } catch (error) {
        throw refreshError(error, timeoutMs);
      }
    },

    async listEvents({ accessToken, calendarId, syncToken, pageToken, timeMin, timeMax }: ListEventsArgs): Promise<ListEventsResult> {
      const url = new URL(eventsPath(calendarId));
      url.searchParams.set('singleEvents', 'true');
      if (syncToken) {
        url.searchParams.set('syncToken', syncToken);
        url.searchParams.set('showDeleted', 'true');
      } else if (timeMin) {
        url.searchParams.set('timeMin', timeMin);
      }
      if (timeMax && !syncToken) url.searchParams.set('timeMax', timeMax);
      if (pageToken) url.searchParams.set('pageToken', pageToken);

      const res = await call(accessToken, url, {}, [410]);
      if (res.status === 410) throw new SyncTokenExpiredError();

      const data = res.json<{
        items?: RawGoogleEvent[];
        nextPageToken?: string;
        nextSyncToken?: string;
      }>();
      return {
        events: (data.items ?? []).map(mapEvent),
        nextPageToken: data.nextPageToken,
        nextSyncToken: data.nextSyncToken,
      };
    },

    async createCalendar(accessToken, summary) {
      const res = await call(accessToken, `${CALENDAR_API}/calendars`, { method: 'POST', json: { summary } });
      const data = res.json<{ id: string }>();
      return { calendarId: data.id };
    },

    async calendarExists(accessToken, calendarId) {
      const res = await call(accessToken, `${CALENDAR_API}/calendars/${encodeURIComponent(calendarId)}`, {}, [404, 410]);
      return res.status !== 404 && res.status !== 410;
    },

    async insertEvent(accessToken, calendarId, event: GoogleEventWrite, opts) {
      const res = await call(accessToken, eventsPath(calendarId), { method: 'POST', json: toEventBody(event, opts?.id) });
      const data = res.json<{ id: string }>();
      return { googleEventId: data.id };
    },

    /** Full replace (PUT): only for events NotReclaim wholly owns, e.g. scheduled blocks. */
    updateEvent(accessToken, calendarId, googleEventId, event: GoogleEventWrite) {
      return writeEvent(timeoutMs, 'PUT', accessToken, calendarId, googleEventId, event);
    },

    /**
     * Merge (PATCH): leaves Google-side fields we never send — description, location,
     * attendees, reminders — intact. Use this for events the user can also edit in Google.
     */
    patchEvent(accessToken, calendarId, googleEventId, event: GoogleEventWrite) {
      return writeEvent(timeoutMs, 'PATCH', accessToken, calendarId, googleEventId, event);
    },

    async deleteEvent(accessToken, calendarId, googleEventId) {
      // Already gone (404/410) counts as deleted.
      await call(accessToken, eventPath(calendarId, googleEventId), { method: 'DELETE' }, [404, 410]);
    },
  };
}
