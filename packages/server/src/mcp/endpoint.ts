import type { ServerResponse } from 'node:http';
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { McpConfig } from '../config.js';
import type { ServiceContext } from '../services/context.js';
import { makeMcpAuth } from './bearer.js';
import { DEFAULT_REPLAN_WAIT_MS } from './context.js';
import { createRateLimiter } from '../rate-limit.js';
import { createMcpServer } from './server.js';

/** Bearer failures counted (for logging only; always answered 401) per client IP or one global key: 30 a minute. */
const BEARER_FAILURE_LIMIT = 30;
const BEARER_FAILURE_WINDOW_MS = 60_000;

/** A JSON-RPC error with no request id, for failures outside any one message. */
function jsonRpcError(code: number, message: string) {
  return { jsonrpc: '2.0', error: { code, message }, id: null };
}

/** At most this much of an error response body is kept to read its JSON-RPC error for the log. */
const ERROR_BODY_CAP = 4096;
/** Client-controlled values are cut to this length in the log. */
const LOG_VALUE_CAP = 200;
/** At most this many JSON-RPC methods of a batch are logged. */
const LOG_METHODS_CAP = 10;

const cut = (value: string, cap = LOG_VALUE_CAP) => (value.length > cap ? `${value.slice(0, cap)}…` : value);
const headerValue = (value: string | string[] | undefined) =>
  value === undefined ? undefined : cut(Array.isArray(value) ? value.join(', ') : value);

/**
 * The request headers that decide how the SDK transport answers, for a rejection's log line: never
 * the Authorization header, and only whether an `mcp-session-id` was sent (not its value).
 */
function requestShape(request: FastifyRequest) {
  return {
    protocolVersion: headerValue(request.headers['mcp-protocol-version']),
    accept: headerValue(request.headers.accept),
    contentType: headerValue(request.headers['content-type']),
    sessionIdSent: request.headers['mcp-session-id'] !== undefined,
  };
}

/** The JSON-RPC method names in a parsed body (one message or a batch): never params or arguments. */
function methodsOf(body: unknown): string[] {
  const messages = Array.isArray(body) ? body : [body];
  return messages.slice(0, LOG_METHODS_CAP).flatMap((m) =>
    m !== null && typeof m === 'object' && typeof (m as { method?: unknown }).method === 'string'
      ? [cut((m as { method: string }).method, 64)]
      : []);
}

/**
 * Keeps the first ERROR_BODY_CAP bytes the SDK writes to `res` while its status is 4xx/5xx (an
 * error response is one small JSON-RPC error), and returns a reader of its `error.code` and
 * `error.message` — never `error.data`. A 2xx body is never kept.
 */
function captureErrorBody(res: ServerResponse): () => { code?: unknown; message?: string } | undefined {
  const chunks: Buffer[] = [];
  let size = 0;
  const keep = (chunk: unknown) => {
    if (res.statusCode < 400 || size >= ERROR_BODY_CAP) return;
    if (typeof chunk !== 'string' && !(chunk instanceof Uint8Array)) return;
    const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
    const part = bytes.subarray(0, ERROR_BODY_CAP - size);
    chunks.push(Buffer.from(part));
    size += part.length;
  };
  const write = res.write.bind(res) as (...args: unknown[]) => boolean;
  const end = res.end.bind(res) as (...args: unknown[]) => ServerResponse;
  res.write = ((...args: unknown[]) => { keep(args[0]); return write(...args); }) as typeof res.write;
  res.end = ((...args: unknown[]) => { keep(args[0]); return end(...args); }) as typeof res.end;
  return () => {
    if (chunks.length === 0) return undefined;
    try {
      const error = (JSON.parse(Buffer.concat(chunks).toString('utf8')) as { error?: { code?: unknown; message?: unknown } }).error;
      if (!error) return undefined;
      return { code: error.code, ...(typeof error.message === 'string' ? { message: cut(error.message, 500) } : {}) };
    } catch {
      return undefined; // cut off or not JSON: the status and the request shape still say a lot
    }
  };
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
      request.log.info({ errName: error.name, errCode: error.code, ...requestShape(request) }, 'mcp request rejected');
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
    // A 4xx/5xx the SDK transport answers (unsupported protocol version, Accept or Content-Type,
    // an invalid JSON-RPC message, ...) is logged once the response is sent, with the JSON-RPC
    // error it sent, the request headers that decide it and the method names — never the
    // Authorization header, the session id's value or any params (tool arguments).
    const sentError = captureErrorBody(reply.raw);
    reply.raw.once('finish', () => {
      const status = reply.raw.statusCode;
      if (status < 400) return;
      const fields = { status, rpcError: sentError(), ...requestShape(request), methods: methodsOf(request.body) };
      if (status >= 500) request.log.warn(fields, 'mcp transport failed request');
      else request.log.info(fields, 'mcp transport rejected request');
    });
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
