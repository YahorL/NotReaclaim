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

/** `__Secure-` when Secure. Not `__Host-`, which requires Path=/. */
export function googleStateCookieName(secure: boolean): string {
  return secure ? '__Secure-nr_google_oauth' : 'nr_google_oauth';
}

/**
 * Attributes for setting and clearing the nonce cookie (a clear must repeat Path and Secure).
 * Path=/auth/google covers the start routes and the callback only; SameSite=Lax still sends it on
 * Google's top-level redirect back.
 */
export function googleStateCookieOptions(secure: boolean) {
  return { path: '/auth/google', httpOnly: true, sameSite: 'lax' as const, secure };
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
