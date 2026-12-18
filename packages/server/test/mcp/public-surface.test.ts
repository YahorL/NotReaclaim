import { describe, it, expect } from 'vitest';
import { Writable } from 'node:stream';
import { connect } from 'node:net';
import { WebSocket } from 'ws';
import { buildTestApp, tokenFor, TEST_MCP_PUBLIC_URL } from '../fakes.js';
import { createRateLimiter } from '../../src/mcp/rate-limit.js';
import { PUBLIC_PATHS } from '../../src/mcp/host-gate.js';
import { redactReq } from '../../src/log-redaction.js';

const PUBLIC_HOST = 'nr-mcp.t.ts.net';
const SURFACES = [
  ['the surface header', { 'x-notreclaim-surface': 'public' }],
  ['the public Host', { host: PUBLIC_HOST }],
] as const;

const PROTECTED_RESOURCE = {
  resource: `${TEST_MCP_PUBLIC_URL}/mcp`,
  authorization_servers: [TEST_MCP_PUBLIC_URL],
  bearer_methods_supported: ['header'],
};

const AUTHORIZATION_SERVER = {
  issuer: TEST_MCP_PUBLIC_URL,
  authorization_endpoint: `${TEST_MCP_PUBLIC_URL}/oauth/authorize`,
  token_endpoint: `${TEST_MCP_PUBLIC_URL}/oauth/token`,
  response_types_supported: ['code'],
  grant_types_supported: ['authorization_code', 'refresh_token'],
  code_challenge_methods_supported: ['S256'],
  token_endpoint_auth_methods_supported: ['none'],
  client_id_metadata_document_supported: true,
};

function captureLogs() {
  const lines: string[] = [];
  const stream = new Writable({
    write(chunk, _encoding, done) {
      lines.push(String(chunk));
      done();
    },
  });
  return { stream, text: () => lines.join('') };
}

describe('MCP public surface', () => {
  // Characterisation: this already holds before the surface exists; it guards the flag-off contract.
  it('with MCP off, no MCP/OAuth route exists and nothing is gated', async () => {
    const { app } = buildTestApp();
    for (const url of [
      '/.well-known/oauth-authorization-server', '/.well-known/oauth-protected-resource', '/oauth/token',
      '/oauth/authorize?response_type=code', '/oauth/google/callback?code=c',
    ]) {
      expect((await app.inject({ method: 'GET', url })).statusCode, url).toBe(404);
    }
    expect((await app.inject({ method: 'POST', url: '/oauth/consent', payload: { decision: 'approve' } })).statusCode).toBe(404);
    expect((await app.inject({
      method: 'POST', url: '/oauth/token', payload: 'grant_type=refresh_token&refresh_token=x&client_id=y',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
    })).statusCode).toBe(404);
    // With MCP off there is no public host to recognise, so only the ingress stamp can flag a request.
    expect((await app.inject({ method: 'GET', url: '/tasks' })).statusCode).toBe(401);
    expect((await app.inject({ method: 'GET', url: '/tasks', headers: { host: PUBLIC_HOST } })).statusCode).toBe(401);
  });

  // Ruling T17-I1b: the ingress sidecar may run while MCP_PUBLIC_URL is blank or mistyped. Fail closed.
  it('with MCP off, a request stamped by the ingress (X-NotReclaim-Surface: public) → quiet 404 before any auth', async () => {
    const { app } = buildTestApp();
    const token = await tokenFor(app, 'u1');
    for (const url of ['/tasks', '/settings', '/auth/login', '/auth/google', '/auth/google/callback?code=c', '/', '/mcp']) {
      for (const surface of ['public', 'PUBLIC', 'tailnet, public']) {
        const res = await app.inject({
          method: 'GET', url, headers: { 'x-notreclaim-surface': surface, authorization: `Bearer ${token}` },
        });
        expect(res.statusCode, `${url} ${surface}`).toBe(404);
        expect(res.json(), url).toEqual({ code: 'not_found' });
      }
    }
    expect((await app.inject({ method: 'GET', url: '/tasks', headers: { authorization: `Bearer ${token}` } })).statusCode).not.toBe(404);
  });

  it('PUBLIC_PATHS is exactly the spec set', () => {
    expect([...PUBLIC_PATHS].sort()).toEqual([
      '/.well-known/oauth-authorization-server',
      '/.well-known/oauth-protected-resource',
      '/.well-known/oauth-protected-resource/mcp',
      '/mcp',
      '/oauth/authorize',
      '/oauth/consent',
      '/oauth/google/callback',
      '/oauth/token',
    ]);
  });

  describe.each(SURFACES)('flagged by %s', (_label, surface) => {
    it.each(['/tasks', '/settings', '/auth/login', '/auth/google', '/auth/google/callback?code=c', '/ws', '/', '/schedule'])('on the public surface %s → 404', async (url) => {
      const { app } = buildTestApp({ mcp: true });
      // A valid session must not help: the gate runs before any auth.
      const token = await tokenFor(app);
      const res = await app.inject({ method: 'GET', url, headers: { ...surface, authorization: `Bearer ${token}` } });
      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual({ code: 'not_found' });
    });

    it('a query string or a near-miss path does not slip past the gate', async () => {
      const { app } = buildTestApp({ mcp: true });
      for (const url of ['/tasks?x=/mcp', '/mcp/', '/MCP', '/mcp;x', '/oauth/tokens']) {
        const res = await app.inject({ method: 'GET', url, headers: surface });
        expect(res.statusCode, url).toBe(404);
        expect(res.json(), url).toEqual({ code: 'not_found' });
      }
      // A malformed path never reaches routing or hooks: Fastify itself answers a bare 400 (unlogged).
      const bad = await app.inject({ method: 'GET', url: '/tasks%zz', headers: surface });
      expect(bad.statusCode).toBe(400);
      expect(bad.json()).toMatchObject({ code: 'FST_ERR_BAD_URL' });
    });

    it('an allowed but unrouted path is a bare 404 that echoes nothing', async () => {
      const { app } = buildTestApp({ mcp: true });
      const res = await app.inject({ method: 'GET', url: '/oauth/token?code=SECRETCODE', headers: surface });
      expect(res.statusCode).toBe(404);
      expect(res.body).toBe(JSON.stringify({ code: 'not_found' }));
    });
  });

  // The client never closes its side, so `app.close()` only returns if the server closed the
  // detached upgrade socket after the 404 (a leak shows up as a test timeout).
  it.each([['on', true], ['off', false]] as const)('with MCP %s, a real WebSocket upgrade on the public surface is refused with 404 and its socket closed', async (_label, mcp) => {
    const { app } = buildTestApp(mcp ? { mcp } : {});
    const token = await tokenFor(app);
    await app.listen({ port: 0, host: '127.0.0.1' });
    try {
      const addr = app.server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      const outcome = await new Promise<string>((resolve) => {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${token}`, { headers: { 'x-notreclaim-surface': 'public' } });
        ws.on('open', () => { ws.close(); resolve('open'); });
        ws.on('unexpected-response', (_req, res) => resolve(`status ${res.statusCode}`));
        ws.on('error', (err) => resolve(`error ${err.message}`));
      });
      expect(outcome).toBe('status 404');
    } finally {
      await app.close();
    }
  });

  it('the host check fails closed: the stamp, Host or any X-Forwarded-Host value naming the public host gates, case-insensitively', async () => {
    const { app } = buildTestApp({ mcp: true });
    const status = async (headers: Record<string, string>) => (await app.inject({ method: 'GET', url: '/tasks', headers })).statusCode;
    expect(await status({ host: 'NR-MCP.t.ts.net' })).toBe(404);
    expect(await status({ 'x-forwarded-host': 'NR-MCP.T.TS.NET, internal.example' })).toBe(404);
    expect(await status({ 'x-forwarded-host': 'internal.example, nr-mcp.t.ts.net' })).toBe(404);
    expect(await status({ 'x-notreclaim-surface': 'tailnet' })).toBe(401);
    expect(await status({ host: 'internal.example', 'x-forwarded-host': 'internal.example' })).toBe(401);
  });

  it('a public Host with a different X-Forwarded-Host is still gated', async () => {
    const { app } = buildTestApp({ mcp: true });
    const res = await app.inject({ method: 'GET', url: '/tasks', headers: { host: PUBLIC_HOST, 'x-forwarded-host': 'internal.example' } });
    expect(res.statusCode).toBe(404);
  });

  it('a public X-Forwarded-Host with a different Host is still gated', async () => {
    const { app } = buildTestApp({ mcp: true });
    const res = await app.inject({ method: 'GET', url: '/tasks', headers: { host: 'internal.example', 'x-forwarded-host': PUBLIC_HOST } });
    expect(res.statusCode).toBe(404);
  });

  it.each(['host', 'x-forwarded-host'])('equivalent spellings of the public host in %s are gated (:443, trailing dot)', async (header) => {
    const { app } = buildTestApp({ mcp: true });
    for (const value of ['nr-mcp.t.ts.net:443', 'nr-mcp.t.ts.net.', 'NR-MCP.t.ts.net.:443', 'nr-mcp.t.ts.net:0443']) {
      const headers = header === 'host' ? { host: value } : { host: 'internal.example', 'x-forwarded-host': value };
      expect((await app.inject({ method: 'GET', url: '/tasks', headers })).statusCode, value).toBe(404);
    }
  });

  it('an explicit non-default port in MCP_PUBLIC_URL must match', async () => {
    const { app } = buildTestApp({ mcp: { publicHost: 'nr-mcp.t.ts.net:8443' } });
    const status = async (host: string) => (await app.inject({ method: 'GET', url: '/tasks', headers: { host } })).statusCode;
    expect(await status('nr-mcp.t.ts.net:8443')).toBe(404);
    expect(await status('nr-mcp.t.ts.net.:8443')).toBe(404);
    expect(await status('nr-mcp.t.ts.net')).toBe(401);
  });

  it('with MCP on, the tailnet app is not gated', async () => {
    const { app } = buildTestApp({ mcp: true });
    expect((await app.inject({ method: 'GET', url: '/tasks' })).statusCode).toBe(401);
    const token = await tokenFor(app);
    const res = await app.inject({ method: 'GET', url: '/tasks', headers: { authorization: `Bearer ${token}` } });
    expect(res.statusCode).toBe(200);
  });

  it('protected-resource metadata is exact at both paths', async () => {
    const { app } = buildTestApp({ mcp: true });
    for (const url of ['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/mcp']) {
      const res = await app.inject({ method: 'GET', url, headers: { host: PUBLIC_HOST } });
      expect(res.statusCode, url).toBe(200);
      expect(res.json(), url).toEqual(PROTECTED_RESOURCE);
    }
  });

  it('AS metadata: S256, auth method "none", CIMD flag true, no registration_endpoint, URLs from MCP_PUBLIC_URL even with Host: evil.example', async () => {
    const { app } = buildTestApp({ mcp: true });
    const res = await app.inject({
      method: 'GET',
      url: '/.well-known/oauth-authorization-server',
      headers: { host: 'evil.example', 'x-forwarded-host': 'evil.example', 'x-notreclaim-surface': 'public' },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toEqual(AUTHORIZATION_SERVER);
    expect(body).not.toHaveProperty('registration_endpoint');
    expect(body).not.toHaveProperty('revocation_endpoint');
    expect(res.body).not.toContain('evil.example');
  });

  it('the /oauth/* browser legs beyond 120 requests a minute → 429; the window resets', async () => {
    let t = Date.parse('2026-11-27T12:00:00Z');
    const { app } = buildTestApp({ mcp: true, now: () => t });
    const hit = (url = '/oauth/authorize') => app.inject({ method: 'GET', url, headers: { 'x-notreclaim-surface': 'public' } });
    // Unauthenticated GETs: authorize and the callback answer their 400 error page, consent is POST-only (404).
    const legs = [['/oauth/authorize', 400], ['/oauth/google/callback', 400], ['/oauth/consent', 404]] as const;

    for (let i = 0; i < 120; i++) {
      const [url, status] = legs[i % 3]!;
      expect((await hit(url)).statusCode, url).toBe(status);
    }
    const limited = await hit();
    expect(limited.statusCode).toBe(429);
    expect(limited.json()).toEqual({ error: 'rate_limited' });
    // The ceiling covers neither the token endpoint nor non-OAuth paths.
    expect((await hit('/oauth/token')).statusCode).toBe(404);
    expect((await hit('/.well-known/oauth-authorization-server')).statusCode).toBe(200);

    t += 60_000;
    expect((await hit()).statusCode).toBe(400);
  });

  it('flooding /oauth/token past 120 a minute never yields a 429 from the global key', async () => {
    const { app } = buildTestApp({ mcp: true });
    for (let i = 0; i < 200; i++) {
      // The route answers (an empty body is invalid_request), so the limiter let it through.
      expect((await app.inject({ method: 'POST', url: '/oauth/token', headers: { 'x-notreclaim-surface': 'public' } })).statusCode).toBe(400);
    }
    // ...and spent none of the browser legs' ceiling.
    expect((await app.inject({ method: 'GET', url: '/oauth/authorize' })).statusCode).toBe(400);
  });

  it('with a client-IP header: 30/min per IP (token included), and a limited IP does not burn the global ceiling', async () => {
    const { app } = buildTestApp({ mcp: { clientIpHeader: 'x-notreclaim-client-ip' } });
    const from = (ip: string, url = '/oauth/authorize') =>
      app.inject({ method: 'GET', url, headers: { 'x-notreclaim-surface': 'public', 'x-notreclaim-client-ip': ip } });

    // Inside the default MCP_IP_ALLOWLIST, which /oauth/token is also checked against (Task 10).
    for (let i = 0; i < 30; i++) expect((await from('160.79.104.1', '/oauth/token')).statusCode).toBe(404);
    expect((await from('160.79.104.1', '/oauth/token')).statusCode).toBe(429);

    for (let i = 0; i < 30; i++) expect((await from('203.0.113.7')).statusCode).toBe(400);
    for (let i = 0; i < 120; i++) expect((await from('203.0.113.7')).statusCode).toBe(429);
    // 150 requests from one IP, but only its 30 allowed ones count toward the 120 ceiling.
    expect((await from('198.51.100.9')).statusCode).toBe(400);
  });

  it('the /oauth/* limiter counts percent-encoded and semicolon aliases', async () => {
    const { app } = buildTestApp({ mcp: true });
    // Tailnet requests (the public gate already 404s non-exact paths before the limiter).
    for (let i = 0; i < 120; i++) {
      // GET on the POST-only consent route is a 404; authorize without its params is a 400 page.
      const [url, status] = i % 2 ? ['/%6Fauth/consent', 404] : ['/oauth/authorize;x=1', 400];
      expect((await app.inject({ method: 'GET', url })).statusCode, url).toBe(status);
    }
    expect((await app.inject({ method: 'GET', url: '/%6Fauth/google/callback' })).statusCode).toBe(429);
  });

  // app.inject normalises URLs, so an absolute-form target needs a real socket.
  it('an absolute-form request target is neither logged with its query nor exempt from the limiter', async () => {
    const logs = captureLogs();
    const { app } = buildTestApp({ mcp: true, logStream: logs.stream });
    for (let i = 0; i < 120; i++) expect((await app.inject({ method: 'GET', url: '/oauth/authorize' })).statusCode).toBe(400);
    await app.listen({ port: 0, host: '127.0.0.1' });
    try {
      const addr = app.server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      const response = await new Promise<string>((resolve, reject) => {
        const socket = connect(port, '127.0.0.1', () => {
          socket.write('GET http://h/oauth/google/callback?code=SECRETCODE HTTP/1.1\r\nHost: h\r\nConnection: close\r\n\r\n');
        });
        let data = '';
        socket.on('data', (chunk) => { data += String(chunk); });
        socket.on('end', () => resolve(data));
        socket.on('error', reject);
      });
      expect(response.split('\r\n')[0]).toBe('HTTP/1.1 429 Too Many Requests');
    } finally {
      await app.close();
    }
    const text = logs.text();
    expect(text).toContain('http://h/oauth/google/callback');
    expect(text).not.toContain('SECRETCODE');
  });

  it('without a client-IP header there is no per-IP limit', async () => {
    const { app } = buildTestApp({ mcp: true });
    for (let i = 0; i < 31; i++) {
      expect((await app.inject({ method: 'POST', url: '/oauth/token', headers: { 'x-forwarded-for': '203.0.113.7' } })).statusCode).toBe(400);
    }
  });

  it('request logs never carry /oauth/* query strings', async () => {
    const logs = captureLogs();
    const { app } = buildTestApp({ mcp: true, logStream: logs.stream });
    await app.inject({ method: 'GET', url: '/oauth/google/callback?code=SECRETCODE&state=x' });
    await app.inject({ method: 'GET', url: '/oauth/google/callback?code=SECRETCODE&state=x', headers: { 'x-notreclaim-surface': 'public' } });
    // A malformed path (Fastify's own 400) and a malformed query (the not-found handler).
    await app.inject({ method: 'GET', url: '/oauth/google/callback%zz?code=SECRETCODE' });
    await app.inject({ method: 'GET', url: '/oauth/nope?code=SECRETCODE%zz' });
    const text = logs.text();
    expect(text).toContain('/oauth/google/callback');
    expect(text).not.toContain('SECRETCODE');
  });

  it('request logs never carry the code from an encoded or semicolon alias of /oauth/*', async () => {
    const logs = captureLogs();
    const { app } = buildTestApp({ mcp: true, logStream: logs.stream });
    await app.inject({ method: 'GET', url: '/%6Fauth/google/callback?code=SECRETCODE&state=x' });
    await app.inject({ method: 'GET', url: '/oauth/google/callback;code=SECRETCODE&state=x' });
    await app.inject({ method: 'GET', url: '/x/../oauth//google/callback?code=SECRETCODE' });
    const text = logs.text();
    expect(text).toContain('/%6Fauth/google/callback');
    expect(text).not.toContain('SECRETCODE');
  });

  // Fastify 5 would answer a param over maxParamLength with a raw 414 before any hook (app.ts
  // routerOptions.onMaxParamLength): it stays a 404 behind the gate and the not-found handler.
  it('a route param over 100 characters is a 404 through the hooks, gated on the public host', async () => {
    const logs = captureLogs();
    const { app } = buildTestApp({ mcp: true, logStream: logs.stream });
    const token = await tokenFor(app, 'u1');
    const url = `/tasks/${'a'.repeat(101)}`;
    const priv = await app.inject({ method: 'PATCH', url, headers: { authorization: `Bearer ${token}` }, payload: { title: 'x' } });
    expect([priv.statusCode, priv.json()]).toEqual([404, { code: 'not_found' }]);
    const pub = await app.inject({ method: 'GET', url, headers: { 'x-notreclaim-surface': 'public' } });
    expect([pub.statusCode, pub.json()]).toEqual([404, { code: 'not_found' }]);
    // Through the hooks: logged, and seen by the public-host gate.
    expect(logs.text()).toContain(`"path":"${url}","msg":"route not found"`);
    expect(logs.text()).toContain('public surface request');
    const off = buildTestApp();
    const res = await off.app.inject({ method: 'GET', url: `/tasks/${'a'.repeat(101)}`, headers: { authorization: `Bearer ${token}` } });
    expect(res.statusCode).toBe(404);
  });

  // Fastify 5's req.hostname drops the port; the logged `hostname` keeps it (req.host), as on Fastify 4.
  it('request logs keep the Host port in hostname', async () => {
    const logs = captureLogs();
    const { app } = buildTestApp({ logStream: logs.stream });
    await app.inject({ method: 'GET', url: '/tasks', headers: { host: 'h.example:1234' } });
    const incoming = logs.text().split('\n').filter(Boolean).map((l) => JSON.parse(l)).find((l) => l.msg === 'incoming request');
    expect(incoming.req).toEqual({ method: 'GET', url: '/tasks', hostname: 'h.example:1234', remoteAddress: '127.0.0.1' });
  });

  it('request logs never carry the /ws session token', async () => {
    const logs = captureLogs();
    const { app } = buildTestApp({ logStream: logs.stream });
    await app.inject({ method: 'GET', url: '/ws?token=SECRETJWT' });
    await app.inject({ method: 'GET', url: '/ws?tok%65n=SECRETJWT' });
    const text = logs.text();
    expect(text).toContain('/ws?token=[redacted]');
    expect(text).not.toContain('SECRETJWT');
  });

  it('request logs drop the /auth/google/callback query string, with MCP off too', async () => {
    const logs = captureLogs();
    const { app } = buildTestApp({ logStream: logs.stream });
    await app.inject({ method: 'GET', url: '/auth/google/callback?code=SECRETCODE&state=x' });
    const text = logs.text();
    expect(text).toContain('/auth/google/callback');
    expect(text).not.toContain('SECRETCODE');
  });

  it('a public request logs the forwarding headers, never credentials', async () => {
    const logs = captureLogs();
    const { app } = buildTestApp({ mcp: true, logStream: logs.stream });
    await app.inject({
      method: 'GET',
      url: '/.well-known/oauth-protected-resource',
      headers: {
        'x-notreclaim-surface': 'public',
        'x-notreclaim-client-ip': '160.79.104.10',
        'x-forwarded-for': '198.51.100.1, 10.0.0.2',
        'x-forwarded-host': PUBLIC_HOST,
        'tailscale-funnel-request': '?1',
        authorization: 'Bearer SECRETBEARER',
        cookie: '__Host-nr=SECRETCOOKIE',
      },
    });
    const text = logs.text();
    for (const value of ['160.79.104.10', '198.51.100.1, 10.0.0.2', 'tailscale-funnel-request', 'x-notreclaim-surface']) {
      expect(text).toContain(value);
    }
    expect(text).not.toContain('SECRETBEARER');
    expect(text).not.toContain('SECRETCOOKIE');
  });
});

describe('redactReq', () => {
  const req = (url: string) => ({ method: 'GET', url, host: 'h', ip: '127.0.0.1' });

  it('drops the query string on /oauth/*, /auth/google/callback and /mcp only', () => {
    expect(redactReq(req('/oauth/google/callback?code=c&state=s'))).toEqual({
      method: 'GET', url: '/oauth/google/callback', hostname: 'h', remoteAddress: '127.0.0.1',
    });
    expect(redactReq(req('/oauth/authorize?client_id=x')).url).toBe('/oauth/authorize');
    expect(redactReq(req('/auth/google/callback?code=c')).url).toBe('/auth/google/callback');
    expect(redactReq(req('/mcp?access_token=nra_SECRET')).url).toBe('/mcp');
    expect(redactReq(req('/mcp;access_token=nra_SECRET')).url).toBe('/mcp');
    expect(redactReq(req('/mcp/?access_token=x')).url).toBe('/mcp/');
    expect(redactReq(req('/%6Dcp?access_token=nra_SECRET')).url).toBe('/%6Dcp');
    expect(redactReq(req('/tasks?status=done')).url).toBe('/tasks?status=done');
    expect(redactReq(req('/oauthx?code=c')).url).toBe('/oauthx?code=c');
  });

  it('classifies the decoded, normalized path; an undecodable path loses its whole query', () => {
    expect(redactReq(req('/%6Fauth/token?code=c')).url).toBe('/%6Fauth/token');
    expect(redactReq(req('/oauth/token;code=c')).url).toBe('/oauth/token');
    expect(redactReq(req('/%2Fauth/google/callback?code=c')).url).toBe('/%2Fauth/google/callback');
    expect(redactReq(req('/tasks%zz?code=c')).url).toBe('/tasks%zz');
    expect(redactReq(req('http://h/oauth/google/callback?code=c')).url).toBe('http://h/oauth/google/callback');
    expect(redactReq(req('http://h/ws?token=t')).url).toBe('http://h/ws');
  });

  it('redacts only the token param on /ws, matching decoded keys', () => {
    expect(redactReq(req('/ws?token=abc&x=1')).url).toBe('/ws?token=[redacted]&x=1');
    expect(redactReq(req('/ws?x=1&tok%65n=abc')).url).toBe('/ws?x=1&tok%65n=[redacted]');
    expect(redactReq(req('/ws;token=abc')).url).toBe('/ws;token=[redacted]');
    expect(redactReq(req('/ws')).url).toBe('/ws');
    expect(redactReq(req('/wsx?token=abc')).url).toBe('/wsx?token=abc');
  });
});

describe('createRateLimiter', () => {
  it('is a fixed-window counter per key that resets and prunes stale keys', () => {
    let t = 0;
    const limiter = createRateLimiter({ limit: 2, windowMs: 1_000, now: () => t });
    expect([limiter.hit('a'), limiter.hit('a'), limiter.hit('a')]).toEqual([true, true, false]);
    expect(limiter.hit('b')).toBe(true);
    t = 999;
    expect(limiter.hit('a')).toBe(false);
    t = 1_000;
    expect(limiter.hit('a')).toBe(true); // a fresh window; 'b' ended, so it is pruned
    expect(limiter.size()).toBe(1);
    t = 1_500;
    limiter.hit('b');
    expect(limiter.size()).toBe(2);
    t = 5_000;
    limiter.hit('c');
    expect(limiter.size()).toBe(1);
  });
});
