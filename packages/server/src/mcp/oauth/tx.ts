import { createHmac } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import * as z from 'zod';
import type { McpConfig } from '../../config.js';
import { TX_TTL } from './constants.js';

/**
 * An authorization request in flight, signed with JWT_SECRET under the `mt` claim (never `sub`,
 * so it can never pass as a web session; `sessionUserId` rejects any payload with `mt`).
 * - `ph`: the phase, so an authorize tx (Google's `state`) can't be posted as consent.
 * - `cid`/`cn`: client id and name; `ru`: redirect URI; `cc`: PKCE S256 challenge;
 *   `st`: the client's state; `rs`: resource; `n`: the nonce bound to the browser by cookie.
 * - consent phase only: `uid`/`em`: the NotReclaim user and its email.
 */
export type TxClaims = {
  ph: 'authorize' | 'consent';
  cid: string;
  cn: string;
  ru: string;
  cc: string;
  st?: string;
  rs: string;
  n: string;
  uid?: string;
  em?: string;
};

const claimsSchema = z.object({
  ph: z.enum(['authorize', 'consent']),
  cid: z.string(),
  cn: z.string(),
  ru: z.string(),
  cc: z.string(),
  st: z.string().optional(),
  rs: z.string(),
  n: z.string().min(1),
  uid: z.string().min(1).optional(),
  em: z.string().optional(),
});

export function signTx(app: FastifyInstance, claims: TxClaims): string {
  return app.jwt.sign({ mt: claims }, { expiresIn: TX_TTL });
}

/** The claims of a valid, unexpired tx in `phase`; null otherwise (never throws). */
export function readTx(app: FastifyInstance, raw: string | undefined, phase: TxClaims['ph']): TxClaims | null {
  if (!raw) return null;
  let payload: Record<string, unknown>;
  try {
    payload = app.jwt.verify<Record<string, unknown>>(raw);
  } catch {
    return null;
  }
  if ('sub' in payload) return null;
  const parsed = claimsSchema.safeParse(payload.mt);
  if (!parsed.success || parsed.data.ph !== phase) return null;
  if (phase === 'consent' && (parsed.data.uid === undefined || parsed.data.em === undefined)) return null;
  return parsed.data;
}

/** `__Host-` (Secure, Path=/, no Domain) whenever the public URL is https. */
export function txCookieName(config: Pick<McpConfig, 'secure'>): string {
  return config.secure ? '__Host-nr_mcp_tx' : 'nr_mcp_tx';
}

/** Attributes for setting and clearing the nonce cookie; a clear must repeat Path and Secure. */
export function txCookieOptions(config: Pick<McpConfig, 'secure'>) {
  return { path: '/', httpOnly: true, sameSite: 'lax' as const, secure: config.secure };
}

/** Max-Age of the nonce cookie, matching TX_TTL. */
export const TX_COOKIE_MAX_AGE_S = 600;

/** The consent form's CSRF token, bound to the browser's nonce. */
export function csrfFor(jwtSecret: string, nonce: string): string {
  return createHmac('sha256', jwtSecret).update(`consent:${nonce}`).digest('base64url');
}
