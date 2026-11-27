import type { FastifyReply, FastifyRequest } from 'fastify';
import type { AppDeps } from '../app.js';
import type { McpConfig } from '../config.js';
import { firstHeaderValue } from './host-gate.js';
import { sha256Hex } from './oauth/crypto.js';
import type { RateLimiter } from './rate-limit.js';

/** `lastUsedAt` is written at most once per this long per grant. */
const TOUCH_INTERVAL_MS = 60_000;

const BEARER = /^bearer +(\S+)$/i;

type Failure = 'missing' | 'malformed' | 'unknown' | 'resource' | 'user';

/**
 * The `/mcp` bearer check (spec "`/mcp` auth"). Only an opaque `nra_` access token is looked up
 * (by SHA-256 hash): it must be unexpired, on an unrevoked grant, for this server's resource, and
 * its user must exist. Never calls `jwtVerify`, so no web session or OAuth state JWT can pass.
 *
 * A failure → 401 with the RFC 9728 `WWW-Authenticate` challenge, counted toward `failures`
 * (30/min). Only on a real client-IP key (`MCP_CLIENT_IP_HEADER` set and present) does a key over
 * the limit get 429 instead; on the shared global key every failure stays a 401, since Claude
 * refreshes on 401 and anyone could exhaust a shared key. The lookup always runs first and only
 * failures are throttled, so a valid token always passes.
 */
export function makeMcpAuth(
  deps: Pick<AppDeps, 'repos' | 'now'>,
  config: Pick<McpConfig, 'publicUrl' | 'resource' | 'clientIpHeader'>,
  failures: RateLimiter,
): (request: FastifyRequest, reply: FastifyReply) => Promise<void> {
  const challenge = `Bearer resource_metadata="${config.publicUrl}/.well-known/oauth-protected-resource/mcp", error="invalid_token"`;
  /** grantId → when this process last wrote its `lastUsedAt`. */
  const touched = new Map<string, number>();

  async function resolve(request: FastifyRequest): Promise<{ userId: string } | Failure> {
    const header = request.headers.authorization;
    if (header === undefined) return 'missing';
    const token = BEARER.exec(header)?.[1];
    if (!token?.startsWith('nra_')) return 'malformed';
    const now = deps.now();
    const active = await deps.repos.oauth.findActiveAccessToken(sha256Hex(token), new Date(now));
    if (!active) return 'unknown';
    if (active.resource !== config.resource) return 'resource';
    if (!(await deps.repos.users.findById(active.userId))) return 'user';
    await touch(request, active.grantId, active.lastUsedAt, now);
    return { userId: active.userId };
  }

  /** Write `lastUsedAt` unless this process or the row says it was written in the last minute. */
  async function touch(request: FastifyRequest, grantId: string, lastUsedAt: Date | null, now: number): Promise<void> {
    const last = Math.max(touched.get(grantId) ?? -Infinity, lastUsedAt?.getTime() ?? -Infinity);
    if (now - last < TOUCH_INTERVAL_MS) return;
    // Claimed before the write, so concurrent requests on one grant write once.
    touched.set(grantId, now);
    for (const [id, at] of touched) if (now - at >= TOUCH_INTERVAL_MS) touched.delete(id);
    try {
      await deps.repos.oauth.touchGrant(grantId, new Date(now));
    } catch (err) {
      // Bookkeeping only: never fail an authenticated request over it.
      request.log.warn({ grantId, errName: (err as Error)?.name }, 'mcp grant lastUsedAt update failed');
    }
  }

  return async (request, reply) => {
    const result = await resolve(request);
    if (typeof result === 'object') {
      request.userId = result.userId;
      return;
    }
    const ip = config.clientIpHeader ? firstHeaderValue(request.headers[config.clientIpHeader]) : undefined;
    const overLimit = !failures.hit(ip ?? 'global');
    // One line per failure, never the token; `overLimit` flags a flood.
    request.log.info({ reason: result, scope: ip === undefined ? 'global' : 'ip', overLimit }, 'mcp bearer auth failed');
    if (overLimit && ip !== undefined) {
      reply.code(429).send({ error: 'rate_limited' });
      return;
    }
    reply.code(401).header('www-authenticate', challenge).send({ error: 'invalid_token' });
  };
}
