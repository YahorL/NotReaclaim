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
 * Every attempt at a Google request is cut off after this long. A Calendar request makes one
 * attempt; an OAuth request (google-auth-library) retries a timed-out attempt twice, so a hung
 * token or certificate endpoint takes about three times this (see createGoogleClient).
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
    throw error;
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
    throw new GoogleApiError(res.status, body, reason, domain);
  }
  return { status: res.status, json: <T>() => JSON.parse(body) as T };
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

/**
 * Google's classification of an error answer, `error.errors[0].reason` / `.domain` of its JSON
 * body (see "Handle API errors" in the Calendar docs). Any other body — not JSON, another shape,
 * non-string fields — yields undefined: the status alone then decides.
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
    ...(typeof entry?.reason === 'string' ? { reason: entry.reason } : {}),
    ...(typeof entry?.domain === 'string' ? { domain: entry.domain } : {}),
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
  // unanswered attempt twice more, a 429/5xx three times more, with backoff. So a hung token or
  // certificate endpoint fails after about 3 × timeoutMs (≈ 45 s at the default), not timeoutMs.
  // A timed-out refresh surfaces as a plain (transient) GoogleAuthError — it has no invalid_grant
  // response, so it is never taken for a revocation.
  const oauth = (redirectUri?: string) =>
    new OAuth2Client({
      clientId: config.clientId,
      clientSecret: config.clientSecret,
      redirectUri,
      transporterOptions: { timeout: timeoutMs },
    });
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
      const client = oauth(redirectUri);
      const { tokens } = await client.getToken(code);
      if (!tokens.refresh_token || !tokens.access_token || !tokens.id_token) {
        throw new GoogleAuthError('Incomplete token response from Google');
      }
      const ticket = await client.verifyIdToken({ idToken: tokens.id_token, audience: config.clientId });
      const payload = ticket.getPayload();
      if (!payload?.sub || !payload.email) {
        throw new GoogleAuthError('Missing identity in id_token');
      }
      return {
        refreshToken: tokens.refresh_token,
        accessToken: tokens.access_token,
        expiresAt: tokens.expiry_date ?? 0,
        googleUserId: payload.sub,
        email: payload.email,
        emailVerified: payload.email_verified === true,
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
      const client = oauth(redirectUri);
      const { tokens } = await client.getToken(code);
      if (!tokens.id_token) {
        throw new GoogleAuthError('No id_token in the sign-in response from Google');
      }
      const ticket = await client.verifyIdToken({ idToken: tokens.id_token, audience: config.clientId });
      const payload = ticket.getPayload();
      if (!payload?.sub || !payload.email) {
        throw new GoogleAuthError('Missing identity in id_token');
      }
      return {
        googleUserId: payload.sub,
        email: payload.email,
        emailVerified: payload.email_verified === true,
      };
    },

    async refreshAccessToken(refreshToken) {
      const client = oauth();
      client.setCredentials({ refresh_token: refreshToken });
      try {
        const { credentials } = await client.refreshAccessToken();
        if (!credentials.access_token) throw new GoogleAuthError('No access token after refresh');
        return { accessToken: credentials.access_token, expiresAt: credentials.expiry_date ?? 0 };
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Token refresh failed';
        throw isRevokedGrant(error) ? new GoogleGrantRevokedError(message) : new GoogleAuthError(message);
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
