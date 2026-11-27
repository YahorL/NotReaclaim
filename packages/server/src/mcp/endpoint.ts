import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { McpConfig } from '../config.js';
import type { ServiceContext } from '../services/context.js';
import { makeMcpAuth } from './bearer.js';
import { DEFAULT_REPLAN_WAIT_MS } from './context.js';
import { createRateLimiter } from './rate-limit.js';
import { createMcpServer } from './server.js';

/** Bearer failures counted (for logging only; always answered 401) per client IP or one global key: 30 a minute. */
const BEARER_FAILURE_LIMIT = 30;
const BEARER_FAILURE_WINDOW_MS = 60_000;

/** A JSON-RPC error with no request id, for failures outside any one message. */
function jsonRpcError(code: number, message: string) {
  return { jsonrpc: '2.0', error: { code, message }, id: null };
}

/**
 * `/mcp`, behind the bearer check. A stateless Streamable HTTP server with JSON responses: every
 * `POST` gets a new transport and a new `McpServer` bound to the token's user (the SDK refuses to
 * reuse a stateless transport). There is no session and no SSE stream, so `GET` (the
 * server-to-client stream) and `DELETE` (session end) answer 405 `Allow: POST` once
 * authenticated — the spec's answer for a server that offers no stream.
 */
export function registerMcpEndpoint(scope: FastifyInstance, ctx: ServiceContext, config: McpConfig): void {
  const failures = createRateLimiter({ limit: BEARER_FAILURE_LIMIT, windowMs: BEARER_FAILURE_WINDOW_MS, now: ctx.deps.now });
  const auth = makeMcpAuth(ctx.deps, config, failures);
  const replanWaitMs = ctx.deps.mcp?.replanWaitMs ?? DEFAULT_REPLAN_WAIT_MS;

  /**
   * A body Fastify cannot read (malformed JSON, unsupported media type, too large) is the
   * client's error: answer it in JSON-RPC, not as the app's 500. A server-side failure (e.g. the
   * token lookup) logs only the error's name and code: a repository error can quote its query
   * arguments (token hashes).
   */
  function errorHandler(error: FastifyError, request: FastifyRequest, reply: FastifyReply) {
    const status = error.statusCode ?? 500;
    if (status >= 400 && status < 500) {
      request.log.info({ errName: error.name, errCode: error.code }, 'mcp request rejected');
      return reply.code(status).send(status === 400 ? jsonRpcError(-32700, 'Parse error') : jsonRpcError(-32600, 'Invalid Request'));
    }
    request.log.error({ errName: error.name, errCode: error.code }, 'mcp request failed');
    return reply.code(500).send(jsonRpcError(-32603, 'Internal error'));
  }

  scope.post('/mcp', {
    // onRequest: the token is checked before the body is parsed.
    onRequest: auth,
    errorHandler,
  }, async (request, reply) => {
    const server = createMcpServer({ ...ctx, userId: request.userId, replanWaitMs });
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    reply.raw.on('close', () => {
      transport.close().catch((err) => request.log.warn(err));
      server.close().catch((err) => request.log.warn(err));
    });
    await server.connect(transport);
    // From here the SDK writes the response; Fastify must not.
    reply.hijack();
    try {
      await transport.handleRequest(request.raw, reply.raw, request.body);
    } catch (err) {
      request.log.error(err);
      if (!reply.raw.headersSent) {
        reply.raw.writeHead(500, { 'content-type': 'application/json' });
        reply.raw.end(JSON.stringify(jsonRpcError(-32603, 'Internal error')));
      } else {
        reply.raw.end();
      }
    }
  });

  for (const method of ['GET', 'DELETE'] as const) {
    scope.route({
      method,
      url: '/mcp',
      onRequest: auth,
      errorHandler,
      handler: async (_request, reply) => reply.code(405).header('allow', 'POST').send(jsonRpcError(-32000, 'Method not allowed.')),
    });
  }
}
