import { describe, it, expect } from 'vitest';
import { loadMcpConfig, loadServerConfig } from '../src/config.js';

describe('loadServerConfig', () => {
  it('defaults pollIntervalMs to 300000', () => {
    const cfg = loadServerConfig({ JWT_SECRET: 's' } as NodeJS.ProcessEnv);
    expect(cfg.pollIntervalMs).toBe(300000);
    expect(cfg.port).toBe(3000);
  });

  it('reads POLL_INTERVAL_MS from the environment', () => {
    const cfg = loadServerConfig({ JWT_SECRET: 's', POLL_INTERVAL_MS: '60000' } as NodeJS.ProcessEnv);
    expect(cfg.pollIntervalMs).toBe(60000);
  });

  it('rejects a non-positive POLL_INTERVAL_MS', () => {
    expect(() => loadServerConfig({ JWT_SECRET: 's', POLL_INTERVAL_MS: '0' } as NodeJS.ProcessEnv)).toThrow();
  });

  it('rejects a non-numeric POLL_INTERVAL_MS', () => {
    expect(() => loadServerConfig({ JWT_SECRET: 's', POLL_INTERVAL_MS: 'abc' } as NodeJS.ProcessEnv)).toThrow();
  });

  it('reads WEB_CLIENT_URL when set and defaults it to undefined', () => {
    expect(loadServerConfig({ JWT_SECRET: 's' } as NodeJS.ProcessEnv).webClientUrl).toBeUndefined();
    const cfg = loadServerConfig({ JWT_SECRET: 's', WEB_CLIENT_URL: 'http://localhost:5173' } as NodeJS.ProcessEnv);
    expect(cfg.webClientUrl).toBe('http://localhost:5173');
  });

  it('strips a trailing slash from WEB_CLIENT_URL', () => {
    expect(loadServerConfig({ JWT_SECRET: 's', WEB_CLIENT_URL: 'http://localhost:5173/' } as NodeJS.ProcessEnv).webClientUrl).toBe('http://localhost:5173');
  });

  it('binds to loopback unless HOST is set', () => {
    expect(loadServerConfig({ JWT_SECRET: 's' } as NodeJS.ProcessEnv).host).toBe('127.0.0.1');
  });

  it('treats a blank HOST as unset', () => {
    expect(loadServerConfig({ JWT_SECRET: 's', HOST: '' } as NodeJS.ProcessEnv).host).toBe('127.0.0.1');
    expect(loadServerConfig({ JWT_SECRET: 's', HOST: '   ' } as NodeJS.ProcessEnv).host).toBe('127.0.0.1');
  });

  it('reads HOST (trimmed) when set, e.g. 0.0.0.0 inside the container', () => {
    expect(loadServerConfig({ JWT_SECRET: 's', HOST: '0.0.0.0' } as NodeJS.ProcessEnv).host).toBe('0.0.0.0');
    expect(loadServerConfig({ JWT_SECRET: 's', HOST: ' :: ' } as NodeJS.ProcessEnv).host).toBe('::');
  });

  it('defaults REGISTRATION_MODE to closed and validates the value', () => {
    expect(loadServerConfig({ JWT_SECRET: 's' } as NodeJS.ProcessEnv).registrationMode).toBe('closed');
    expect(loadServerConfig({ JWT_SECRET: 's', REGISTRATION_MODE: 'open' } as NodeJS.ProcessEnv).registrationMode).toBe('open');
    expect(() => loadServerConfig({ JWT_SECRET: 's', REGISTRATION_MODE: 'bogus' } as NodeJS.ProcessEnv)).toThrow();
  });
});

describe('loadMcpConfig', () => {
  const env = (vars: Record<string, string>) => vars as NodeJS.ProcessEnv;
  const URL_ = 'https://nr-mcp.t.ts.net';

  it('loadMcpConfig is undefined for an unset or empty MCP_PUBLIC_URL', () => {
    expect(loadMcpConfig(env({}))).toBeUndefined();
    expect(loadMcpConfig(env({ MCP_PUBLIC_URL: '' }))).toBeUndefined();
    expect(loadMcpConfig(env({ MCP_PUBLIC_URL: '   ' }))).toBeUndefined();
  });

  it('derives resource, host and the defaults', () => {
    const cfg = loadMcpConfig(env({ MCP_PUBLIC_URL: URL_ }));
    expect(cfg).toEqual({
      publicUrl: 'https://nr-mcp.t.ts.net',
      resource: 'https://nr-mcp.t.ts.net/mcp',
      publicHost: 'nr-mcp.t.ts.net',
      secure: true,
      allowedClientHosts: ['claude.ai'],
      allowedRedirectUris: ['https://claude.ai/api/mcp/auth_callback'],
      staticClientId: undefined,
      clientIpHeader: undefined,
      ipAllowlist: ['160.79.104.0/21'],
    });
    expect(cfg?.resource).toBe('https://nr-mcp.t.ts.net/mcp');
  });

  it('strips a trailing slash and keeps the port in a lowercased publicHost', () => {
    const cfg = loadMcpConfig(env({ MCP_PUBLIC_URL: ' https://NR-MCP.t.ts.net:8443/ ' }));
    expect(cfg?.publicUrl).toBe('https://nr-mcp.t.ts.net:8443');
    expect(cfg?.resource).toBe('https://nr-mcp.t.ts.net:8443/mcp');
    expect(cfg?.publicHost).toBe('nr-mcp.t.ts.net:8443');
  });

  it('splits, trims and drops empty entries in the lists; lowercases hosts and the IP header', () => {
    const cfg = loadMcpConfig(env({
      MCP_PUBLIC_URL: URL_,
      MCP_ALLOWED_CLIENT_HOSTS: ' claude.ai , ,Example.COM,',
      MCP_ALLOWED_REDIRECT_URIS: 'https://claude.ai/api/mcp/auth_callback, http://localhost:6274/oauth/callback ,',
      MCP_IP_ALLOWLIST: '10.0.0.0/8, ,2001:db8::/32',
      MCP_STATIC_CLIENT_ID: ' inspector ',
      MCP_CLIENT_IP_HEADER: ' X-Forwarded-For ',
    }));
    expect(cfg?.allowedClientHosts).toEqual(['claude.ai', 'example.com']);
    expect(cfg?.allowedRedirectUris).toEqual(['https://claude.ai/api/mcp/auth_callback', 'http://localhost:6274/oauth/callback']);
    expect(cfg?.ipAllowlist).toEqual(['10.0.0.0/8', '2001:db8::/32']);
    expect(cfg?.staticClientId).toBe('inspector');
    expect(cfg?.clientIpHeader).toBe('x-forwarded-for');
  });

  // Compose passes `${VAR:-}`, so every var is always present; blank (or entry-less) means "unset".
  it.each(['', '   ', ' , '])('a blank MCP_* value %j falls back to the default (unset)', (blank) => {
    const cfg = loadMcpConfig(env({
      MCP_PUBLIC_URL: URL_,
      MCP_ALLOWED_CLIENT_HOSTS: blank,
      MCP_ALLOWED_REDIRECT_URIS: blank,
      MCP_IP_ALLOWLIST: blank,
    }));
    expect(cfg?.allowedClientHosts).toEqual(['claude.ai']);
    expect(cfg?.allowedRedirectUris).toEqual(['https://claude.ai/api/mcp/auth_callback']);
    expect(cfg?.ipAllowlist).toEqual(['160.79.104.0/21']);
  });

  it.each(['', '   '])('a blank MCP_STATIC_CLIENT_ID / MCP_CLIENT_IP_HEADER %j is undefined', (blank) => {
    const cfg = loadMcpConfig(env({ MCP_PUBLIC_URL: URL_, MCP_STATIC_CLIENT_ID: blank, MCP_CLIENT_IP_HEADER: blank }));
    expect(cfg?.staticClientId).toBeUndefined();
    expect(cfg?.clientIpHeader).toBeUndefined();
  });

  it('rejects http on a non-loopback host, a URL with a path, query or hash, a non-absolute redirect URI and a bad CIDR', () => {
    for (const bad of [
      'http://nr-mcp.t.ts.net',
      'http://127.0.0.2:3000',
      'http://localhost.evil.com',
      'ftp://nr-mcp.t.ts.net',
      'not a url',
      'https://nr-mcp.t.ts.net/mcp',
      'https://nr-mcp.t.ts.net/?',
      'https://nr-mcp.t.ts.net/?x=1',
      'https://nr-mcp.t.ts.net/#',
      'https://nr-mcp.t.ts.net/#frag',
      'https://user:pw@nr-mcp.t.ts.net',
    ]) {
      expect(() => loadMcpConfig(env({ MCP_PUBLIC_URL: bad })), bad).toThrow(/MCP_PUBLIC_URL/);
    }
    for (const bad of ['/api/mcp/auth_callback', 'claude.ai/api/mcp/auth_callback', 'https://claude.ai/cb,relative']) {
      expect(() => loadMcpConfig(env({ MCP_PUBLIC_URL: URL_, MCP_ALLOWED_REDIRECT_URIS: bad })), bad).toThrow(/MCP_ALLOWED_REDIRECT_URIS/);
    }
    for (const bad of ['160.79.104.0', '160.79.104.0/', '160.79.104.0/33', '1.2.3/8', 'x/8', '160.79.104.0/2.5', '160.79.104.0/-1', '10.0.0.0/8/8', '2001:db8::/129']) {
      expect(() => loadMcpConfig(env({ MCP_PUBLIC_URL: URL_, MCP_IP_ALLOWLIST: bad })), bad).toThrow(/MCP_IP_ALLOWLIST/);
    }
  });

  it('accepts http://127.0.0.1:3000 and http://localhost:3000 as secure: false', () => {
    for (const url of ['http://127.0.0.1:3000', 'http://localhost:3000']) {
      const cfg = loadMcpConfig(env({ MCP_PUBLIC_URL: url }));
      expect(cfg?.secure).toBe(false);
      expect(cfg?.publicUrl).toBe(url);
      expect(cfg?.publicHost).toBe(new URL(url).host);
    }
  });
});
