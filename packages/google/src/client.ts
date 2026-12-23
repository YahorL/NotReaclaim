/** Tokens returned by an OAuth code exchange. */
export interface GoogleTokens {
  refreshToken: string;
  accessToken: string;
  expiresAt: number; // epoch ms
  googleUserId: string;
  email: string;
  emailVerified: boolean;
}

/**
 * Who signed in, from an identity-only exchange: a verified id_token and nothing else — no
 * refresh token, no calendar access. Used by the public MCP sign-in.
 */
export interface GoogleIdentity {
  googleUserId: string;
  email: string;
  emailVerified: boolean;
}

export interface GoogleEventTime {
  dateTime?: string; // RFC3339, for timed events
  date?: string; // YYYY-MM-DD, for all-day events
}

export interface GoogleEvent {
  id: string;
  status: string; // 'confirmed' | 'tentative' | 'cancelled'
  summary: string | null;
  start: GoogleEventTime | null;
  end: GoogleEventTime | null;
  /** RFC3339 last-modification time, Google's clock. Absent on some payloads/fixtures. */
  updated?: string;
}

export interface ListEventsArgs {
  accessToken: string;
  calendarId: string;
  syncToken?: string;
  pageToken?: string;
  timeMin?: string; // RFC3339, used only on the initial full sync
  timeMax?: string;
}

export interface ListEventsResult {
  events: GoogleEvent[];
  nextPageToken?: string;
  nextSyncToken?: string;
}

export interface GoogleEventWrite {
  summary: string;
  startDateTime: string; // RFC3339
  endDateTime: string;   // RFC3339
  /** Sent only by insertOrAdopt's adopting write: un-cancels an event if Google kept a deleted one. */
  status?: 'confirmed';
}

/** The seam everything mocks. */
export interface GoogleClient {
  getConsentUrl(redirectUri: string, state?: string): string;
  /**
   * Both exchanges reject with a GoogleApiError when Google could not be used (no answer, 429, 5xx)
   * and a GoogleAuthError when it refused the code or its answer cannot be trusted. Neither carries
   * the code, a token or the email, so both are safe to log.
   */
  exchangeCode(code: string, redirectUri: string): Promise<GoogleTokens>;
  /** Sign-in only: `openid email`, account chooser, never offline access or a calendar scope. */
  getIdentityConsentUrl(redirectUri: string, state: string): string;
  /** Verifies the id_token and returns who it names; never requires, returns or stores a refresh token. */
  exchangeIdentityCode(code: string, redirectUri: string): Promise<GoogleIdentity>;
  refreshAccessToken(refreshToken: string): Promise<{ accessToken: string; expiresAt: number }>;
  listEvents(args: ListEventsArgs): Promise<ListEventsResult>;
  createCalendar(accessToken: string, summary: string): Promise<{ calendarId: string }>;
  /**
   * Whether the calendar itself still exists (Calendars: get — the calendar resource, which a user
   * hiding it from their list does not affect): false on 404/410, true on 200; anything else throws.
   */
  calendarExists(accessToken: string, calendarId: string): Promise<boolean>;
  /**
   * Create an event. `opts.id` is a client-chosen event id (base32hex, 5-1024 characters, unique
   * per calendar — see eventIdFor); Google answers 409 when the calendar already holds it.
   */
  insertEvent(accessToken: string, calendarId: string, event: GoogleEventWrite, opts?: { id?: string }): Promise<{ googleEventId: string }>;
  /** Full replace — for events NotReclaim wholly owns (scheduled blocks). */
  updateEvent(accessToken: string, calendarId: string, googleEventId: string, event: GoogleEventWrite): Promise<void>;
  /** Merge — preserves Google-side fields we never send (description, location, attendees…). */
  patchEvent(accessToken: string, calendarId: string, googleEventId: string, event: GoogleEventWrite): Promise<void>;
  deleteEvent(accessToken: string, calendarId: string, googleEventId: string): Promise<void>;
}
