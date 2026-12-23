import { posix } from 'node:path';

/** Everything before the first `?`: the raw path the public-host gate matches exactly. Never throws. */
export function pathOf(url: string): string {
  const q = url.indexOf('?');
  return q === -1 ? url : url.slice(0, q);
}

/**
 * The URL without its query string, as the router splits it: Fastify's semicolon delimiter is on
 * (the default), so `/oauth/token;code=x` routes to `/oauth/token` with `code` in its query.
 */
export function withoutQuery(url: string): string {
  const i = url.search(/[?;]/);
  return i === -1 ? url : url.slice(0, i);
}

/**
 * The percent-decoded, normalized route path a request is classified by (redaction, rate
 * limits), so an alias such as `/%6Fauth/...` counts as `/oauth/...`. Over-normalizing (dot
 * segments, duplicate slashes) only classifies more requests as sensitive. Undefined (treat as
 * sensitive) when the path does not decode, or for an absolute-form target (`GET http://h/...`):
 * the router strips its scheme and host with its own lazy pattern, which no parser here mirrors
 * reliably.
 */
export function classifyPath(url: string): string | undefined {
  if (!url.startsWith('/')) return undefined;
  try {
    return posix.normalize(decodeURIComponent(withoutQuery(url)));
  } catch {
    return undefined;
  }
}

/**
 * Paths whose query strings may carry OAuth codes, state or client details, or (on `/mcp` and
 * `/mcp/...`, which take no query parameters) a misplaced `access_token`: never logged.
 */
function carriesSecrets(path: string): boolean {
  return path.startsWith('/oauth/') || path === '/auth/google/callback' || path === '/mcp' || path.startsWith('/mcp/');
}

/**
 * Replace the value of every query param whose decoded key is `name` (or whose key does not
 * decode) with `[redacted]`. Keys are decoded the way Fastify's query parser decodes them, so
 * `tok%65n=` is caught too.
 */
function redactParam(url: string, name: string): string {
  const cut = withoutQuery(url).length;
  if (cut === url.length) return url;
  const pairs = url.slice(cut + 1).split('&').map((pair) => {
    const eq = pair.indexOf('=');
    const key = eq === -1 ? pair : pair.slice(0, eq);
    let decoded: string | undefined;
    try {
      decoded = decodeURIComponent(key.replace(/\+/g, ' '));
    } catch {
      decoded = undefined;
    }
    return decoded === undefined || decoded === name ? `${key}=[redacted]` : pair;
  });
  return `${url.slice(0, cut + 1)}${pairs.join('&')}`;
}

/**
 * The request-log serializer: Fastify's default fields minus the version/port.
 * - `/oauth/*`, `/auth/google/callback`, `/mcp` and `/mcp/*` (or a path that does not decode): query string
 *   (and `;` params) dropped.
 * - `/ws`: the `token` param (a 30-day session JWT) redacted.
 * - `/auth/google`: the `invite` param (a code that may still be unspent) redacted.
 * Always on, independent of the MCP flag.
 */
export function redactReq(req: { method: string; url: string; host?: string; ip?: string }): {
  method: string;
  url: string;
  hostname?: string;
  remoteAddress?: string;
} {
  const path = classifyPath(req.url);
  let url = req.url;
  if (path === undefined || carriesSecrets(path)) url = withoutQuery(req.url);
  else if (path === '/ws') url = redactParam(req.url, 'token');
  else if (path === '/auth/google') url = redactParam(req.url, 'invite');
  // Logged as `hostname` with the port, as on Fastify 4: Fastify 5's `req.hostname` drops the
  // port, and `req.host` holds what `req.hostname` held.
  return { method: req.method, url, hostname: req.host, remoteAddress: req.ip };
}
