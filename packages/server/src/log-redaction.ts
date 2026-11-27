/** The path of a raw request URL: everything before the first `?`. Plain slicing, so a malformed URL never throws. */
export function pathOf(url: string): string {
  const q = url.indexOf('?');
  return q === -1 ? url : url.slice(0, q);
}

/** Paths whose query strings may carry OAuth codes, state or client details: never logged. */
function carriesSecrets(path: string): boolean {
  return path.startsWith('/oauth/') || path === '/auth/google/callback';
}

/**
 * The request-log serializer: Fastify's default fields minus the version/port, with the query
 * string dropped on `/oauth/*` and `/auth/google/callback`. Always on, independent of the MCP flag.
 */
export function redactReq(req: { method: string; url: string; hostname?: string; ip?: string }): {
  method: string;
  url: string;
  hostname?: string;
  remoteAddress?: string;
} {
  const path = pathOf(req.url);
  return {
    method: req.method,
    url: carriesSecrets(path) ? path : req.url,
    hostname: req.hostname,
    remoteAddress: req.ip,
  };
}
