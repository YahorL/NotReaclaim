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

/** Every comma-separated value of a header that may repeat, trimmed and lowercased. */
function headerValues(value: string | string[] | undefined): string[] {
  const raw = Array.isArray(value) ? value : value === undefined ? [] : [value];
  return raw.flatMap((v) => v.split(',')).map((v) => v.trim().toLowerCase()).filter((v) => v.length > 0);
}

/**
 * A canonical `host[:port]` for comparison: lowercased, one trailing dot dropped from the name,
 * and the scheme's default port (443 for https, 80 for http) dropped. A non-default port is kept
 * (as a plain number), so an explicit port in MCP_PUBLIC_URL still has to match.
 */
export function canonicalHost(value: string, secure: boolean): string {
  const match = /^(\[[^\]]*\]|[^:]*)(?::(\d*))?$/.exec(value.trim().toLowerCase());
  if (!match) return value.trim().toLowerCase();
  const name = match[1]!.endsWith('.') ? match[1]!.slice(0, -1) : match[1]!;
  const port = match[2];
  if (port === undefined || port === '' || Number(port) === (secure ? 443 : 80)) return name;
  return `${name}:${Number(port)}`;
}

/** True when the ingress stamped the request `X-NotReclaim-Surface: public` (any value of the header, any case). */
export function hasPublicSurfaceStamp(req: FastifyRequest): boolean {
  return headerValues(req.headers['x-notreclaim-surface']).includes('public');
}

/**
 * True when the request may have come in through the public host. Fails closed: ANY signal makes
 * it public — the ingress's `X-NotReclaim-Surface: public` stamp, a `Host` naming the public host,
 * or any `X-Forwarded-Host` value naming it (compared in `canonicalHost` form).
 */
export function isPublicRequest(req: FastifyRequest, config: McpConfig): boolean {
  if (hasPublicSurfaceStamp(req)) return true;
  const publicHost = canonicalHost(config.publicHost, config.secure);
  const hosts = [...headerValues(req.headers.host), ...headerValues(req.headers['x-forwarded-host'])];
  return hosts.some((h) => canonicalHost(h, config.secure) === publicHost);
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
