import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * Generic secret and comparison helpers shared by the web sign-in (auth-routes.ts) and the MCP
 * OAuth surface (mcp/oauth/), so neither depends on the other.
 */

/** A 256-bit random secret in base64url, after `prefix`. */
export function newSecret(prefix: '' | 'nra_' | 'nrr_'): string {
  return prefix + randomBytes(32).toString('base64url');
}

export function sha256Hex(s: string): string {
  return createHash('sha256').update(s).digest('hex');
}

/**
 * Constant-time string equality. Both sides are hashed first, so unequal lengths neither throw
 * (`timingSafeEqual` does) nor leak through timing.
 */
export function safeEqual(a: string, b: string): boolean {
  const digest = (s: string) => createHash('sha256').update(s).digest();
  return timingSafeEqual(digest(a), digest(b));
}
