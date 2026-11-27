import type { FastifyInstance } from 'fastify';

const TOKEN_TTL = '30d';

/** Sign a 30-day session token for a user id. */
export function signSession(app: FastifyInstance, userId: string): string {
  return app.jwt.sign({ sub: userId }, { expiresIn: TOKEN_TTL });
}

/**
 * The user id of a verified JWT payload, or null when it is not a session. A good signature is
 * not enough: other tokens are signed with the same secret. OAuth state tokens carry `st`, not
 * `sub`, so the `sub` check stops them. The MCP tx token (`mt`) and any token naming an audience
 * (`aud`) or a type (`typ`) is never a session, whatever its `sub`, so their mere presence (not
 * their truthiness) rejects the payload. Always on, independent of the MCP feature flag.
 */
export function sessionUserId(payload: Record<string, unknown>): string | null {
  if ('aud' in payload || 'typ' in payload || 'mt' in payload) return null;
  const sub = payload.sub;
  return typeof sub === 'string' && sub.length > 0 ? sub : null;
}

/** Verify a raw session token (e.g. from the WS handshake); null when invalid, never throws. */
export function verifySession(app: FastifyInstance, token: string): string | null {
  try {
    return sessionUserId(app.jwt.verify<Record<string, unknown>>(token));
  } catch {
    return null;
  }
}
