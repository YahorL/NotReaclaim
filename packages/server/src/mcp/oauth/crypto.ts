import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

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

const VERIFIER = /^[A-Za-z0-9\-._~]{43,128}$/;

/** PKCE S256 (RFC 7636): a well-formed verifier whose base64url SHA-256 is the challenge. */
export function verifyPkce(verifier: string, challenge: string): boolean {
  if (!VERIFIER.test(verifier)) return false;
  return safeEqual(createHash('sha256').update(verifier).digest('base64url'), challenge);
}
