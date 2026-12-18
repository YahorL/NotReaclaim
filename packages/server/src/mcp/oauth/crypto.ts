import { createHash } from 'node:crypto';
import { safeEqual } from '../../crypto.js';

const VERIFIER = /^[A-Za-z0-9\-._~]{43,128}$/;

/** PKCE S256 (RFC 7636): a well-formed verifier whose base64url SHA-256 is the challenge. */
export function verifyPkce(verifier: string, challenge: string): boolean {
  if (!VERIFIER.test(verifier)) return false;
  return safeEqual(createHash('sha256').update(verifier).digest('base64url'), challenge);
}
