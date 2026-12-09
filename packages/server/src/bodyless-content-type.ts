import type { FastifyRequest } from 'fastify';

/**
 * Fastify 4's rule for DELETE and OPTIONS: the body was parsed only when a content-type came with
 * a Content-Length or Transfer-Encoding; a bare content-type (no body framing) skipped the parser.
 * Fastify 5 parses whenever a content-type is present, so a bodyless `DELETE` that still sends
 * `Content-Type: application/json` fails as an empty JSON body. Dropping that content-type keeps
 * Fastify 4's behaviour. `Content-Length: 0` with a content-type was parsed (and refused) on
 * Fastify 4 too, so it is left alone.
 */
export function dropBodylessContentType(request: FastifyRequest): void {
  const method = request.raw.method;
  if (method !== 'DELETE' && method !== 'OPTIONS') return;
  const headers = request.raw.headers;
  if (headers['content-type'] === undefined) return;
  if (headers['content-length'] !== undefined || headers['transfer-encoding'] !== undefined) return;
  delete headers['content-type'];
}
