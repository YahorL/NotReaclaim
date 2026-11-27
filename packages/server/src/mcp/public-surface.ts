import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import formbody from '@fastify/formbody';
import cookie from '@fastify/cookie';
import type { AppDeps, McpDeps } from '../app.js';
import type { ServiceContext } from '../services/context.js';
import { classifyPath, withoutQuery } from '../log-redaction.js';
import { firstHeaderValue, forwardingHeaders, isPublicPath, isPublicRequest } from './host-gate.js';
import { authorizationServerMetadata, protectedResourceMetadata } from './metadata.js';
import { createRateLimiter } from './rate-limit.js';

const OAUTH_WINDOW_MS = 60_000;
/** Global ceiling on `/oauth/*`, shared by every client. */
const OAUTH_GLOBAL_LIMIT = 120;
/** Per client IP on `/oauth/*`; only once `MCP_CLIENT_IP_HEADER` names a verified header. */
const OAUTH_PER_IP_LIMIT = 30;

/**
 * Answer from a root `onRequest` hook. A WebSocket upgrade's socket is detached from the HTTP
 * server, and the websocket plugin closes it only when its own later hook has run; these hooks
 * run first, so close it here once the reply is flushed, or it stays open.
 */
function replyEarly(request: FastifyRequest, reply: FastifyReply, status: number, body: object): FastifyReply {
  if (request.headers.upgrade) reply.raw.once('finish', () => request.raw.socket.destroy());
  return reply.code(status).send(body);
}

/** The first value of the configured client-IP header; one shared key when it is missing. */
function clientIpKey(req: FastifyRequest, header: string): string {
  return firstHeaderValue(req.headers[header]) ?? 'unknown';
}

/**
 * The MCP public surface, registered only when MCP_PUBLIC_URL is set. Call it before any other
 * route is registered: its root hooks then cover every route and the not-found handler.
 * - Gate: a public-host request outside PUBLIC_PATHS → 404 before any auth.
 * - `/oauth/*` limits (also on paths with no route), then the metadata documents and an
 *   encapsulated scope (formbody, cookie) for the OAuth and MCP routes.
 */
export function registerPublicSurface(app: FastifyInstance, deps: AppDeps & { mcp: McpDeps }, _ctx: ServiceContext): void {
  const { config } = deps.mcp;

  app.addHook('onRequest', async (request, reply) => {
    if (!isPublicRequest(request, config)) return;
    request.log.info(forwardingHeaders(request), 'public surface request');
    if (!isPublicPath(request.url)) return replyEarly(request, reply, 404, { code: 'not_found' });
  });

  const global = createRateLimiter({ limit: OAUTH_GLOBAL_LIMIT, windowMs: OAUTH_WINDOW_MS, now: deps.now });
  const perIp = config.clientIpHeader
    ? {
      header: config.clientIpHeader,
      limiter: createRateLimiter({ limit: OAUTH_PER_IP_LIMIT, windowMs: OAUTH_WINDOW_MS, now: deps.now }),
    }
    : undefined;
  app.addHook('onRequest', async (request, reply) => {
    // Classified on the decoded path, so `/%6Fauth/...` counts too; a path that does not decode counts.
    const path = classifyPath(request.url);
    if (path !== undefined && !path.startsWith('/oauth/')) return;
    // Per IP first, so an IP over its own limit never spends the shared ceiling.
    const ipAllowed = !perIp || perIp.limiter.hit(clientIpKey(request, perIp.header));
    if (ipAllowed && global.hit('global')) return;
    request.log.warn({ path: withoutQuery(request.url), scope: ipAllowed ? 'global' : 'ip' }, 'oauth rate limit exceeded');
    return replyEarly(request, reply, 429, { error: 'rate_limited' });
  });

  // Fastify's default 404 logs and echoes the full URL, query string included (an OAuth code on
  // /oauth/*). This one echoes nothing and logs only the path.
  app.setNotFoundHandler((request, reply) => {
    request.log.info({ method: request.method, path: withoutQuery(request.url) }, 'route not found');
    return reply.code(404).send({ code: 'not_found' });
  });

  app.register(async (scope) => {
    await scope.register(formbody);
    await scope.register(cookie);

    const resourceMetadata = protectedResourceMetadata(config);
    scope.get('/.well-known/oauth-protected-resource', async () => resourceMetadata);
    scope.get('/.well-known/oauth-protected-resource/mcp', async () => resourceMetadata);
    const asMetadata = authorizationServerMetadata(config);
    scope.get('/.well-known/oauth-authorization-server', async () => asMetadata);

    // Tasks 8–10 register the OAuth and /mcp routes here.
  });
}
