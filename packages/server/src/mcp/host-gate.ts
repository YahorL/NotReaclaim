import type { FastifyRequest } from 'fastify';
import type { McpConfig } from '../config.js';
import { pathOf } from '../log-redaction.js';

/**
 * The only paths the public (Funnel) host serves. Keep in sync with the `@public` matcher of the
 * `:8081` site in docker/Caddyfile. `/oauth/revoke` is not built, so it is not listed.
 */
export const PUBLIC_PATHS: readonly string[] = [
  '/mcp',
  '/.well-known/oauth-protected-resource',
  '/.well-known/oauth-protected-resource/mcp',
  '/.well-known/oauth-authorization-server',
  '/oauth/authorize',
  '/oauth/google/callback',
  '/oauth/consent',
  '/oauth/token',
];

/** Exact match on the raw path (query dropped): no prefixes, no normalisation, so a near miss stays gated. */
export function isPublicPath(url: string): boolean {
  return PUBLIC_PATHS.includes(pathOf(url));
}

/** The first value of a header that may repeat or carry a comma-separated list, trimmed. */
export function firstHeaderValue(value: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  const first = raw?.split(',')[0]?.trim();
  return first ? first : undefined;
}

/**
 * True when the request came in through the public host: the ingress stamps
 * `X-NotReclaim-Surface: public` (the authoritative signal), or the first `X-Forwarded-Host`
 * value (else `Host`), lowercased, is the public host.
 */
export function isPublicRequest(req: FastifyRequest, config: McpConfig): boolean {
  if (firstHeaderValue(req.headers['x-notreclaim-surface'])?.toLowerCase() === 'public') return true;
  const host = firstHeaderValue(req.headers['x-forwarded-host']) ?? firstHeaderValue(req.headers.host);
  return host?.toLowerCase() === config.publicHost;
}

const FORWARDING_HEADERS = ['x-forwarded-for', 'x-forwarded-host', 'tailscale-funnel-request'];

/**
 * A fixed allowlist of forwarding headers (plus every `x-notreclaim-*` header) and the socket
 * address, logged for public requests so the owner can verify which header carries the public
 * host and the client IP. Never `authorization` or `cookie`.
 */
export function forwardingHeaders(req: FastifyRequest): Record<string, unknown> {
  const picked: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (FORWARDING_HEADERS.includes(name) || name.startsWith('x-notreclaim-')) picked[name] = value;
  }
  return { headers: picked, socketAddress: req.socket.remoteAddress };
}
