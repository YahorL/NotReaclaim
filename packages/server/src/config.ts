import { BlockList, isIP } from 'node:net';

export type RegistrationMode = 'closed' | 'invite' | 'open';

export interface ServerConfig {
  /** Address the API binds to (`HOST`). Loopback unless set; the Docker image sets `0.0.0.0`. */
  host: string;
  port: number;
  jwtSecret: string;
  pollIntervalMs: number;
  webClientUrl?: string;
  registrationMode: RegistrationMode;
}

const DEFAULT_HOST = '127.0.0.1';

/** Read and validate server-specific env (Google/encryption come from loadGoogleConfig). */
export function loadServerConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const jwtSecret = env.JWT_SECRET;
  if (!jwtSecret) throw new Error('JWT_SECRET is not set');
  // Loopback by default so a local `node dist/server.js` is not reachable from the LAN. The
  // container must listen on all its interfaces for Caddy to reach `server:3000`: the Dockerfile
  // and docker-compose.yml set HOST=0.0.0.0 (the port is only `expose`d, never published).
  const host = optionalEnv(env, 'HOST') ?? DEFAULT_HOST;
  const port = env.PORT ? Number(env.PORT) : 3000;
  if (!Number.isFinite(port)) throw new Error(`Invalid PORT: ${env.PORT}`);
  const pollIntervalMs = env.POLL_INTERVAL_MS ? Number(env.POLL_INTERVAL_MS) : 300000;
  if (!Number.isFinite(pollIntervalMs) || pollIntervalMs <= 0) {
    throw new Error(`Invalid POLL_INTERVAL_MS: ${env.POLL_INTERVAL_MS}`);
  }
  const webClientUrl = env.WEB_CLIENT_URL ? env.WEB_CLIENT_URL.replace(/\/$/, '') : undefined;
  const registrationMode = (env.REGISTRATION_MODE ?? 'closed') as RegistrationMode;
  if (!['closed', 'invite', 'open'].includes(registrationMode)) {
    throw new Error(`Invalid REGISTRATION_MODE: ${env.REGISTRATION_MODE}`);
  }
  return { host, port, jwtSecret, pollIntervalMs, webClientUrl, registrationMode };
}

export interface McpConfig {
  /** Origin the public MCP surface is served from, without a trailing slash. */
  publicUrl: string;
  /** OAuth protected-resource identifier: `publicUrl + '/mcp'`. */
  resource: string;
  /** Lowercased `host[:port]` of `publicUrl`. */
  publicHost: string;
  secure: boolean;
  allowedClientHosts: string[];
  allowedRedirectUris: string[];
  staticClientId?: string;
  clientIpHeader?: string;
  ipAllowlist: string[];
}

const MCP_DEFAULT_CLIENT_HOSTS = ['claude.ai'];
const MCP_DEFAULT_REDIRECT_URIS = ['https://claude.ai/api/mcp/auth_callback'];
const MCP_DEFAULT_IP_ALLOWLIST = ['160.79.104.0/21'];
const LOOPBACK_HOSTNAMES = new Set(['localhost', '127.0.0.1']);

/** A trimmed env value, or undefined when it is unset or blank (compose always passes `${VAR:-}`). */
function optionalEnv(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name]?.trim();
  return value ? value : undefined;
}

/** A comma-separated list (entries trimmed, empty ones dropped); the default when it has no entries. */
function listEnv(env: NodeJS.ProcessEnv, name: string, fallback: string[]): string[] {
  const entries = (env[name] ?? '').split(',').map((e) => e.trim()).filter((e) => e.length > 0);
  return entries.length > 0 ? entries : [...fallback];
}

function parsePublicUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`Invalid MCP_PUBLIC_URL: ${raw}`);
  }
  const loopbackHttp = url.protocol === 'http:' && LOOPBACK_HOSTNAMES.has(url.hostname);
  if (url.protocol !== 'https:' && !loopbackHttp) {
    throw new Error(`MCP_PUBLIC_URL must be https (http only on localhost/127.0.0.1): ${raw}`);
  }
  // `href` keeps a bare `?` or `#` that `search`/`hash` report as empty, so test it directly.
  if (url.pathname !== '/' || /[?#]/.test(url.href) || url.username || url.password) {
    throw new Error(`MCP_PUBLIC_URL must be an origin without a path, query, hash or credentials: ${raw}`);
  }
  return url;
}

function assertAbsoluteUrl(raw: string): void {
  try {
    new URL(raw);
  } catch {
    throw new Error(`MCP_ALLOWED_REDIRECT_URIS entry is not an absolute URL: ${raw}`);
  }
}

/** Throws unless `raw` is `address/prefix` with an IPv4 or IPv6 address and an in-range integer prefix. */
function assertCidr(raw: string): void {
  const [, address = '', prefix = ''] = /^([^/]+)\/(\d{1,3})$/.exec(raw) ?? [];
  const family = isIP(address);
  if (family === 0 || prefix === '') throw new Error(`Invalid CIDR in MCP_IP_ALLOWLIST: ${raw}`);
  try {
    new BlockList().addSubnet(address, Number(prefix), family === 4 ? 'ipv4' : 'ipv6');
  } catch {
    throw new Error(`Invalid CIDR in MCP_IP_ALLOWLIST: ${raw}`);
  }
}

/**
 * Read and validate the MCP connector env. Undefined (feature off) unless `MCP_PUBLIC_URL` is set.
 * Every `MCP_*` var that is blank after trimming counts as unset, so its default applies.
 */
export function loadMcpConfig(env: NodeJS.ProcessEnv = process.env): McpConfig | undefined {
  const rawPublicUrl = optionalEnv(env, 'MCP_PUBLIC_URL');
  if (!rawPublicUrl) return undefined;
  const url = parsePublicUrl(rawPublicUrl);
  const publicUrl = url.origin;

  const allowedRedirectUris = listEnv(env, 'MCP_ALLOWED_REDIRECT_URIS', MCP_DEFAULT_REDIRECT_URIS);
  allowedRedirectUris.forEach(assertAbsoluteUrl);
  const ipAllowlist = listEnv(env, 'MCP_IP_ALLOWLIST', MCP_DEFAULT_IP_ALLOWLIST);
  ipAllowlist.forEach(assertCidr);

  return {
    publicUrl,
    resource: `${publicUrl}/mcp`,
    publicHost: url.host.toLowerCase(),
    secure: url.protocol === 'https:',
    allowedClientHosts: listEnv(env, 'MCP_ALLOWED_CLIENT_HOSTS', MCP_DEFAULT_CLIENT_HOSTS).map((h) => h.toLowerCase()),
    allowedRedirectUris,
    staticClientId: optionalEnv(env, 'MCP_STATIC_CLIENT_ID'),
    clientIpHeader: optionalEnv(env, 'MCP_CLIENT_IP_HEADER')?.toLowerCase(),
    ipAllowlist,
  };
}
