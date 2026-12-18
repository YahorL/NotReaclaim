import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

/**
 * The web Google sign-in's OAuth `state` (`/auth/google`, `/auth/google/link` → Google →
 * `/auth/google/callback`): a JWT signed with JWT_SECRET under `st`, bound to the browser that
 * started the flow by a nonce cookie (double submit). The callback trusts it only when the cookie
 * holds the same nonce, so a code and state started by someone else (login CSRF) are refused.
 * - `purpose`: `login` (sign in or sign up) or `link` (Google onto the signed-in `userId`).
 * - `inviteCode`: the invite a sign-up carries (REGISTRATION_MODE=invite).
 * - `n`: the nonce, also in the cookie.
 */
export type GoogleState =
  | { purpose: 'login'; n: string; inviteCode?: string }
  | { purpose: 'link'; n: string; userId: string };

const stateSchema = z.discriminatedUnion('purpose', [
  z.object({ purpose: z.literal('login'), n: z.string().min(1), inviteCode: z.string().min(1).optional() }).strict(),
  z.object({ purpose: z.literal('link'), n: z.string().min(1), userId: z.string().min(1) }).strict(),
]);

/** Lifetime of the state and of its nonce cookie. */
export const GOOGLE_STATE_TTL_S = 600;

export function signGoogleState(app: FastifyInstance, state: GoogleState): string {
  return app.jwt.sign({ st: state }, { expiresIn: `${GOOGLE_STATE_TTL_S}s` });
}

/**
 * The claims of a valid, unexpired state; null otherwise (never throws). A good signature is not
 * enough, other tokens are signed with the same secret: a payload that could be anything else (a
 * session's `sub`, the MCP tx's `mt`, an `aud` or `typ`) is refused, and `st` must parse exactly.
 */
export function readGoogleState(app: FastifyInstance, raw: string | undefined): GoogleState | null {
  if (!raw) return null;
  let payload: Record<string, unknown>;
  try {
    payload = app.jwt.verify<Record<string, unknown>>(raw);
  } catch {
    return null;
  }
  if ('sub' in payload || 'mt' in payload || 'aud' in payload || 'typ' in payload) return null;
  const parsed = stateSchema.safeParse(payload.st);
  return parsed.success ? parsed.data : null;
}

/**
 * Whether the nonce cookie must be Secure: when Google sends the browser back over https (the
 * callback is the request the cookie has to reach). Local dev runs over http, where a Secure
 * cookie would not be sent back.
 */
export function googleStateCookieSecure(redirectUri: string): boolean {
  try {
    return new URL(redirectUri).protocol === 'https:';
  } catch {
    return false;
  }
}

/**
 * `__Host-` when Secure. A sibling host under the same registrable domain (any other node of
 * `<tailnet>.ts.net`, a Funnel-exposed app included: the Public Suffix List lists only `ts.net`
 * and `*.c.ts.net`) can set a cookie for this host with `Domain=` and a longer Path, which the
 * browser would send first: a planted nonce matching the attacker's state is login CSRF. Browsers
 * accept a `__Host-` cookie only from the host itself, Secure, with Path=/ and no Domain, so no
 * sibling can plant one; the callback trusts no other name. Plain over http (local dev), where a
 * Secure cookie would not come back.
 */
export function googleStateCookieName(secure: boolean): string {
  return secure ? '__Host-nr_google_oauth' : 'nr_google_oauth';
}

/**
 * Attributes for setting and clearing the nonce cookie (a clear must repeat Path and Secure).
 * Path=/ and no Domain, as `__Host-` requires (the same over http, for one set of attributes): the
 * cookie also rides along on the app's other same-origin requests while it lives (10 minutes at
 * most, cleared by the callback). SameSite=Lax still sends it on Google's top-level redirect back.
 */
export function googleStateCookieOptions(secure: boolean) {
  return { path: '/', httpOnly: true, sameSite: 'lax' as const, secure };
}

/**
 * Every value the request's Cookie header carries under exactly `name`, in order. The cookie
 * plugin keeps only the first, which is how a planted cookie would win, so the callback counts
 * them itself and trusts the nonce only when there is exactly one.
 */
export function cookieValues(header: string | undefined, name: string): string[] {
  if (!header) return [];
  const values: string[] = [];
  for (const pair of header.split(';')) {
    const eq = pair.indexOf('=');
    if (eq < 0 || pair.slice(0, eq).trim() !== name) continue;
    let value = pair.slice(eq + 1).trim();
    if (value.length >= 2 && value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    try {
      values.push(decodeURIComponent(value));
    } catch {
      values.push(value);
    }
  }
  return values;
}

/**
 * Nonces whose callback has already been accepted, kept until their state would have expired, so
 * a state and cookie are good for one callback even if a browser kept the cookie. In memory: the
 * server is one process, and a restart can only re-open a state for what is left of its 10 minutes.
 */
export function createUsedNonces() {
  const used = new Map<string, number>();
  return {
    /** Mark `nonce` used; false when it already was. */
    consume(nonce: string, nowMs: number): boolean {
      for (const [n, until] of used) if (until <= nowMs) used.delete(n);
      if (used.has(nonce)) return false;
      used.set(nonce, nowMs + GOOGLE_STATE_TTL_S * 1000);
      return true;
    },
  };
}
