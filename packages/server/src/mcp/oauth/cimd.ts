/**
 * Client ID Metadata Documents: the `client_id` is an https URL whose JSON document names the
 * client and its redirect URIs. The URL comes from an anonymous request, so it is fetched only
 * from allowlisted hosts (checked before any network I/O), with no redirects, a timeout and a
 * size cap, which keeps it from being an SSRF or a resource sink.
 */

export interface ClientMetadata {
  clientId: string;
  clientName: string;
  redirectUris: string[];
}

export class CimdError extends Error {
  override name = 'CimdError';
}

const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_BYTES = 65_536;
const DEFAULT_TTL_MS = 3_600_000;
/** The name travels in the tx token (Google's `state`) and on the consent page; keep it short. */
const MAX_CLIENT_NAME = 100;

/** The parsed client id, or a CimdError: https, an allowlisted `host[:port]`, no credentials or fragment. */
function parseClientId(clientId: string, allowedHosts: readonly string[]): URL {
  let url: URL;
  try {
    url = new URL(clientId);
  } catch {
    throw new CimdError('client_id is not a URL');
  }
  if (url.protocol !== 'https:') throw new CimdError('client_id must be an https URL');
  if (url.username || url.password || clientId.includes('#')) throw new CimdError('client_id must not carry credentials or a fragment');
  // `host`, not `hostname`: a non-default port is not the allowlisted host.
  if (!allowedHosts.includes(url.host.toLowerCase())) throw new CimdError('client_id host is not allowed');
  return url;
}

/** The body as text, reading no more than `maxBytes` whatever Content-Length says. */
async function readCapped(res: Response, maxBytes: number): Promise<string> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new CimdError('client metadata document is too large');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function parseDocument(text: string, clientId: string, host: string): ClientMetadata {
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new CimdError('client metadata document is not JSON');
  }
  if (typeof doc !== 'object' || doc === null || Array.isArray(doc)) throw new CimdError('client metadata document is not an object');
  const { client_id, client_name, redirect_uris } = doc as Record<string, unknown>;
  if (client_id !== clientId) throw new CimdError('client metadata client_id does not match');
  if (!Array.isArray(redirect_uris) || !redirect_uris.every((u): u is string => typeof u === 'string')) {
    throw new CimdError('client metadata redirect_uris must be a string array');
  }
  const name = typeof client_name === 'string' ? client_name.trim() : '';
  const clientName = name ? (name.length > MAX_CLIENT_NAME ? `${name.slice(0, MAX_CLIENT_NAME - 1)}…` : name) : host;
  return { clientId, clientName, redirectUris: [...redirect_uris] };
}

export function createCimdResolver(opts: {
  allowedHosts: string[];
  fetch: typeof fetch;
  now: () => number;
  timeoutMs?: number;
  maxBytes?: number;
  ttlMs?: number;
}): { resolve(clientId: string): Promise<ClientMetadata> } {
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
  const ttlMs = opts.ttlMs ?? DEFAULT_TTL_MS;
  const allowedHosts = opts.allowedHosts.map((h) => h.toLowerCase());
  // Successes only; keyed by the exact client id. Expired entries are pruned on each insert.
  const cache = new Map<string, { value: ClientMetadata; expiresAt: number }>();

  async function fetchDocument(url: URL, clientId: string): Promise<ClientMetadata> {
    try {
      // The signal also bounds the body read, not just the headers.
      const res = await opts.fetch(url, {
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
        headers: { accept: 'application/json' },
      });
      if (res.status !== 200) {
        await res.body?.cancel().catch(() => undefined);
        throw new CimdError(`client metadata fetch answered ${res.status}`);
      }
      return parseDocument(await readCapped(res, maxBytes), clientId, url.host);
    } catch (err) {
      if (err instanceof CimdError) throw err;
      throw new CimdError(`client metadata fetch failed: ${err instanceof Error ? err.name : 'unknown error'}`);
    }
  }

  return {
    async resolve(clientId) {
      const url = parseClientId(clientId, allowedHosts);
      const now = opts.now();
      const hit = cache.get(clientId);
      if (hit && hit.expiresAt > now) return hit.value;

      const value = await fetchDocument(url, clientId);
      for (const [key, entry] of cache) if (entry.expiresAt <= now) cache.delete(key);
      cache.set(clientId, { value, expiresAt: now + ttlMs });
      return value;
    },
  };
}
