import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import formbody from '@fastify/formbody';
import cookie from '@fastify/cookie';
import type { AppDeps, McpDeps } from '../app.js';
import type { ServiceContext } from '../services/context.js';
import { classifyPath, withoutQuery } from '../log-redaction.js';
import { firstHeaderValue, forwardingHeaders, isPublicPath, isPublicRequest } from './host-gate.js';
import { authorizationServerMetadata, protectedResourceMetadata } from './metadata.js';
import { createRateLimiter } from '../rate-limit.js';
import { createCimdResolver } from './oauth/cimd.js';
import { registerAuthorizeRoutes } from './oauth/authorize-routes.js';
import { registerTokenRoute } from './oauth/token-route.js';
import { makeIpAllowlist } from './ip-allowlist.js';
import { registerMcpEndpoint } from './endpoint.js';

const OAUTH_WINDOW_MS = 60_000;
/**
 * Global ceiling shared by every client, on the browser legs only (authorize, Google callback,
 * consent). `/oauth/token` is exempt: it is guarded by 256-bit secrets, and a shared ceiling would
 * let an anonymous sender break Duet's token refresh.
 */
const OAUTH_GLOBAL_LIMIT = 120;
const OAUTH_BROWSER_LEGS = ['/oauth/authorize', '/oauth/google/callback', '/oauth/consent'];
/** Per client IP on every `/oauth/*` path, token included; only once `MCP_CLIENT_IP_HEADER` names a verified header. */
const OAUTH_PER_IP_LIMIT = 30;

/** The legs Claude calls from Anthropic's servers: the only ones `MCP_IP_ALLOWLIST` applies to. */
const IP_ALLOWLISTED_PATHS = ['/mcp', '/oauth/token'];

/**
 * Which `/oauth/*` limits a request counts toward. Classified by the same `classifyPath` as log
 * redaction; an unclassifiable request (undecodable or absolute-form) counts toward both.
 */
function oauthLimits(url: string): { perIp: boolean; global: boolean } {
  const path = classifyPath(url);
  if (path === undefined) return { perIp: true, global: true };
  if (!path.startsWith('/oauth/')) return { perIp: false, global: false };
  return { perIp: true, global: OAUTH_BROWSER_LEGS.includes(path) };
}

/**
 * Answer from a root `onRequest` hook. A WebSocket upgrade's socket is detached from the HTTP
 * server, and the websocket plugin closes it only when its own later hook has run; these hooks
 * run first, so close it here once the reply is flushed, or it stays open.
 */
export function replyEarly(request: FastifyRequest, reply: FastifyReply, status: number, body: object): FastifyReply {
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
 * - IP allowlist (only with `MCP_CLIENT_IP_HEADER`): `/mcp` and `/oauth/token` from outside
 *   `MCP_IP_ALLOWLIST` → 403, before any limiter counts the request.
 * - `/oauth/*` limits (also on paths with no route): per IP on all of them, the global ceiling on
 *   the browser legs only. Then the metadata documents and an
 *   encapsulated scope (formbody, cookie) for the OAuth and MCP routes.
 */
export function registerPublicSurface(app: FastifyInstance, deps: AppDeps & { mcp: McpDeps }, ctx: ServiceContext): void {
  const { config } = deps.mcp;

  app.addHook('onRequest', async (request, reply) => {
    if (!isPublicRequest(request, config)) return;
    request.log.info(forwardingHeaders(request), 'public surface request');
    if (!isPublicPath(request.url)) return replyEarly(request, reply, 404, { code: 'not_found' });
  });

  const inIpAllowlist = makeIpAllowlist(config);
  if (inIpAllowlist) {
    app.addHook('onRequest', async (request, reply) => {
      // On the decoded path; an unclassifiable target (undecodable, absolute-form) is covered too.
      const path = classifyPath(request.url);
      if (path !== undefined && !IP_ALLOWLISTED_PATHS.includes(path)) return;
      if (inIpAllowlist(request)) return;
      request.log.warn({ path: withoutQuery(request.url) }, 'client ip outside MCP_IP_ALLOWLIST');
      return replyEarly(request, reply, 403, { error: 'forbidden' });
    });
  }

  const global = createRateLimiter({ limit: OAUTH_GLOBAL_LIMIT, windowMs: OAUTH_WINDOW_MS, now: deps.now });
  const perIp = config.clientIpHeader
    ? {
      header: config.clientIpHeader,
      limiter: createRateLimiter({ limit: OAUTH_PER_IP_LIMIT, windowMs: OAUTH_WINDOW_MS, now: deps.now }),
    }
    : undefined;
  app.addHook('onRequest', async (request, reply) => {
    // On the decoded path, so `/%6Fauth/...` counts too.
    const limits = oauthLimits(request.url);
    if (!limits.perIp && !limits.global) return;
    // Per IP first, so an IP over its own limit never spends the shared ceiling.
    const ipAllowed = !perIp || !limits.perIp || perIp.limiter.hit(clientIpKey(request, perIp.header));
    if (ipAllowed && (!limits.global || global.hit('global'))) return;
    request.log.warn({ path: withoutQuery(request.url), scope: ipAllowed ? 'global' : 'ip' }, 'oauth rate limit exceeded');
    return replyEarly(request, reply, 429, { error: 'rate_limited' });
  });

  // Fastify's default 404 logs and echoes the full URL, query string included (an OAuth code on
  // /oauth/*). This one echoes nothing and logs only the path.
  app.setNotFoundHandler((request, reply) => {
    request.log.info({ method: request.method, path: withoutQuery(request.url) }, 'route not found');
    return reply.code(404).send({ code: 'not_found' });
  });

  // App-lifetime, so its cache outlives a single request.
  const cimdResolver = createCimdResolver({ allowedHosts: config.allowedClientHosts, fetch: deps.mcp.fetch, now: deps.now });

  app.register(async (scope) => {
    await scope.register(formbody);
    await scope.register(cookie);

    const resourceMetadata = protectedResourceMetadata(config);
    scope.get('/.well-known/oauth-protected-resource', async () => resourceMetadata);
    scope.get('/.well-known/oauth-protected-resource/mcp', async () => resourceMetadata);
    const asMetadata = authorizationServerMetadata(config);
    scope.get('/.well-known/oauth-authorization-server', async () => asMetadata);

    registerAuthorizeRoutes(scope, deps, config, cimdResolver);
    registerTokenRoute(scope, deps, config);
    registerMcpEndpoint(scope, ctx, config);
  });
}
