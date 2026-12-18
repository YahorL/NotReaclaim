import { describe, it, expect, vi } from 'vitest';
import { Writable } from 'node:stream';
import { WebSocket } from 'ws';
import * as z from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { NotFoundError } from '@notreclaim/db';
import { GoogleApiError } from '@notreclaim/google';
import type { FastifyInstance } from 'fastify';
import { buildTestApp, tokenFor, TEST_MCP_PUBLIC_URL } from '../fakes.js';
import { signTx } from '../../src/mcp/oauth/tx.js';
import { sha256Hex } from '../../src/crypto.js';
import { defineTool } from '../../src/mcp/tools/define.js';
import { buildOAuthTestApp, issueTokens, PUBLIC, tokenRequest } from './oauth-flow.js';
import { callMcp, initialize, MCP_PROTOCOL_VERSION } from './mcp-client.js';

const CHALLENGE = `Bearer resource_metadata="${TEST_MCP_PUBLIC_URL}/.well-known/oauth-protected-resource/mcp", error="invalid_token"`;
const IP_HEADER = 'x-notreclaim-client-ip';
/** Inside the default MCP_IP_ALLOWLIST (160.79.104.0/21). */
const ANTHROPIC_IP = '160.79.104.10';
const OUTSIDE_IP = '203.0.113.7';

type Built = ReturnType<typeof buildOAuthTestApp>;

function captureLogs() {
  const logs: string[] = [];
  const logStream = new Writable({ write(chunk, _e, done) { logs.push(String(chunk)); done(); } });
  return { logs, logStream };
}

function expectInvalidToken(res: { status: number; body: unknown; headers: Record<string, unknown> }) {
  expect(res.status).toBe(401);
  expect(res.headers['www-authenticate']).toBe(CHALLENGE);
  expect(res.body).toEqual({ error: 'invalid_token' });
}

/** A raw request to /mcp on the public surface, any method and headers. */
function rawMcp(built: Built, opts: { method?: 'GET' | 'POST' | 'DELETE'; token?: string; headers?: Record<string, string> } = {}) {
  return built.app.inject({
    method: opts.method ?? 'POST',
    url: '/mcp',
    headers: {
      ...PUBLIC,
      ...(opts.token === undefined ? {} : { authorization: `Bearer ${opts.token}` }),
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': MCP_PROTOCOL_VERSION,
      ...opts.headers,
    },
    payload: opts.method === 'GET' || opts.method === 'DELETE' ? undefined : { jsonrpc: '2.0', id: 1, method: 'ping' },
  });
}

describe('POST /mcp', () => {
  it('initialize and tools/list work over app.inject (hijack under inject)', async () => {
    const built = buildOAuthTestApp();
    const { accessToken } = await issueTokens(built);

    const init = await initialize(built, accessToken);
    expect(init.status).toBe(200);
    expect(init.body.result.serverInfo.name).toBe('notreclaim');
    expect(init.body.result.protocolVersion).toBe(MCP_PROTOCOL_VERSION);
    // Stateless: no session is handed out.
    expect(init.headers['mcp-session-id']).toBeUndefined();

    // The read tools are registered on every per-request server (read-tools.test.ts checks them in detail).
    const list = await callMcp(built, accessToken, 'tools/list');
    expect(list.status).toBe(200);
    expect(list.body.error).toBeUndefined();
    expect(list.body.result.tools.map((t: { name: string }) => t.name)).toEqual(
      expect.arrayContaining(['list_tasks', 'get_task', 'get_calendar']),
    );
  });

  it('initialize returns the instructions (auto-schedules, get_calendar, timezone)', async () => {
    const built = buildOAuthTestApp();
    const { accessToken } = await issueTokens(built);
    const { instructions } = (await initialize(built, accessToken)).body.result;
    expect(instructions).toContain('auto-schedules');
    expect(instructions).toContain('get_calendar');
    expect(instructions).toContain('settings.timezone');
    expect(instructions).toMatch(/without a UTC offset is read as wall-clock time/);
    expect(instructions).toContain('minutes');
    expect(instructions).toContain('critical, high, medium or low');
  });

  it('no bearer → 401 with the exact WWW-Authenticate header', async () => {
    const built = buildOAuthTestApp();
    expectInvalidToken(await callMcp(built, undefined, 'initialize'));
    // Neither a non-Bearer scheme nor a bearer without the nra_ prefix is looked up.
    const lookups = vi.spyOn(built.oauth, 'findActiveAccessToken');
    for (const authorization of ['Basic dXNlcjpwYXNz', 'Bearer', 'Bearer nrr_refresh', 'Bearer  ', 'nra_bare']) {
      const res = await rawMcp(built, { headers: { authorization } });
      expectInvalidToken({ status: res.statusCode, body: res.json(), headers: res.headers });
    }
    expect(lookups).not.toHaveBeenCalled();
  });

  it.each([
    ['a web session JWT', (app: FastifyInstance) => tokenFor(app, 'u1')],
    ['an OAuth `st` state JWT', async (app: FastifyInstance) => app.jwt.sign({ st: { purpose: 'login', userId: 'u1' } })],
    ['an `mt` tx JWT', async (app: FastifyInstance) => signTx(app, {
      ph: 'consent', cid: 'https://claude.ai/c', cn: 'Claude', ru: 'https://claude.ai/api/mcp/auth_callback',
      cc: 'x'.repeat(43), rs: `${TEST_MCP_PUBLIC_URL}/mcp`, n: 'nonce', uid: 'u1', em: 'a@example.com',
    })],
  ])('%s on /mcp → 401 with WWW-Authenticate', async (_name, sign) => {
    const built = buildOAuthTestApp();
    await built.app.ready();
    const jwt = await sign(built.app);
    expectInvalidToken(await initialize(built, jwt));
    // The same JWT behind the nra_ prefix is just an unknown token.
    expectInvalidToken(await initialize(built, `nra_${jwt}`));
  });

  it('an expired token, a revoked grant, a token for another resource and a deleted user → 401', async () => {
    let t = Date.parse('2026-11-27T12:00:00Z');
    const built = buildOAuthTestApp({ now: () => t });

    const expiring = await issueTokens(built);
    t += 3_600_000 - 1;
    expect((await initialize(built, expiring.accessToken)).status).toBe(200);
    t += 1;
    expectInvalidToken(await initialize(built, expiring.accessToken));

    // Revoke takes effect on the very next request.
    const revoked = await issueTokens(built);
    expect((await initialize(built, revoked.accessToken)).status).toBe(200);
    expect(await built.oauth.revokeGrantForUser('u1', revoked.grantId, new Date(t))).toBe(true);
    expectInvalidToken(await initialize(built, revoked.accessToken));

    const otherResource = await issueTokens(built);
    built.oauth.accessTokens.find((a) => a.grantId === otherResource.grantId)!.resource = 'https://elsewhere.example/mcp';
    expectInvalidToken(await initialize(built, otherResource.accessToken));

    const orphan = await issueTokens(built);
    built.oauth.grants.find((g) => g.id === orphan.grantId)!.userId = 'deleted-user';
    expectInvalidToken(await initialize(built, orphan.accessToken));
  });

  it('an MCP access token on GET /tasks → 401, and on the WS handshake the socket closes with 1008', async () => {
    const built = buildOAuthTestApp();
    const { accessToken } = await issueTokens(built);
    // On the tailnet host (no public stamp), where those routes are served.
    const tasks = await built.app.inject({ method: 'GET', url: '/tasks', headers: { authorization: `Bearer ${accessToken}` } });
    expect(tasks.statusCode).toBe(401);

    await built.app.listen({ port: 0, host: '127.0.0.1' });
    try {
      const addr = built.app.server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${encodeURIComponent(accessToken)}`);
      const code = await new Promise<number>((resolve) => {
        ws.on('close', (c) => resolve(c));
        ws.on('error', () => {});
      });
      expect(code).toBe(1008);
    } finally {
      await built.app.close();
    }
  });

  it('more than 30 bearer failures a minute from one client IP are still 401 (logged overLimit, never 429), and a valid token still gets 200', async () => {
    let t = Date.parse('2026-11-27T12:00:00Z');
    const { logs, logStream } = captureLogs();
    const built = buildOAuthTestApp({ now: () => t, mcp: { clientIpHeader: IP_HEADER }, logStream });
    const { accessToken } = await issueTokens(built, { tokenHeaders: { [IP_HEADER]: ANTHROPIC_IP } });
    const from = async (ip: string, token: string) => {
      const res = await rawMcp(built, { token, headers: { [IP_HEADER]: ip } });
      return { status: res.statusCode, body: res.body === '' ? undefined : res.json(), headers: res.headers };
    };
    const failureLines = () => logs.map((l) => JSON.parse(l)).filter((l) => l.msg === 'mcp bearer auth failed');

    for (let i = 0; i < 40; i++) expectInvalidToken(await from(ANTHROPIC_IP, 'nra_junk'));
    // Ruling T10-M1: counted per IP, but only to flag the flood in the log.
    expect(failureLines()).toHaveLength(40);
    expect(failureLines().filter((l) => l.overLimit)).toHaveLength(10);
    expect(failureLines()[0]).toMatchObject({ reason: 'unknown', scope: 'ip' });
    expect((await from(ANTHROPIC_IP, accessToken)).status).toBe(200);
    // Another client IP has its own count.
    expectInvalidToken(await from('160.79.104.11', 'nra_junk'));
    expect(failureLines().at(-1)).toMatchObject({ overLimit: false });

    t += 60_000;
    expectInvalidToken(await from(ANTHROPIC_IP, 'nra_junk'));
    expect(failureLines().at(-1)).toMatchObject({ overLimit: false });
  });

  it('without a client-IP header, bearer failures are counted but always answer 401 (junk cannot lock Duet out)', async () => {
    const { logs, logStream } = captureLogs();
    const built = buildOAuthTestApp({ logStream });
    const { accessToken } = await issueTokens(built);

    for (let i = 0; i < 60; i++) expectInvalidToken(await initialize(built, 'nra_junk'));
    expect((await initialize(built, accessToken)).status).toBe(200);

    const failures = logs.map((l) => JSON.parse(l)).filter((l) => l.msg === 'mcp bearer auth failed');
    expect(failures).toHaveLength(60);
    expect(failures.filter((l) => l.overLimit)).toHaveLength(30);
    expect(failures[0]).toMatchObject({ reason: 'unknown', scope: 'global' });
    expect(logs.join('')).not.toContain('nra_junk');
    expect(logs.join('')).not.toContain(accessToken);
  });

  it('IP allowlist: with MCP_CLIENT_IP_HEADER set, an outside IP → 403 on /mcp and /oauth/token, never on /oauth/authorize; unset → not applied', async () => {
    const on = buildOAuthTestApp({ mcp: { clientIpHeader: IP_HEADER } });
    const { accessToken } = await issueTokens(on, { tokenHeaders: { [IP_HEADER]: ANTHROPIC_IP } });
    const ip = (value: string) => ({ [IP_HEADER]: value });

    const forbidden = await rawMcp(on, { token: accessToken, headers: ip(OUTSIDE_IP) });
    expect(forbidden.statusCode).toBe(403);
    expect(forbidden.json()).toEqual({ error: 'forbidden' });
    // Before the limiters: 40 outside requests to /oauth/token are all 403, never 429.
    for (let i = 0; i < 40; i++) {
      expect((await tokenRequest(on, { grant_type: 'refresh_token' }, ip(OUTSIDE_IP))).statusCode).toBe(403);
    }
    // ...and the allowlist runs before the bearer check: no 401 from outside.
    expect((await rawMcp(on, { headers: ip(OUTSIDE_IP) })).statusCode).toBe(403);
    // Missing, unparseable or IPv6-outside values fail closed.
    expect((await rawMcp(on, { token: accessToken })).statusCode).toBe(403);
    expect((await rawMcp(on, { token: accessToken, headers: ip('not-an-ip') })).statusCode).toBe(403);
    expect((await rawMcp(on, { token: accessToken, headers: ip('2001:db8::1') })).statusCode).toBe(403);
    // Inside the list, both legs answer normally.
    expect((await rawMcp(on, { token: accessToken, headers: ip(ANTHROPIC_IP) })).statusCode).toBe(200);
    expect((await rawMcp(on, { token: accessToken, headers: ip(`::ffff:${ANTHROPIC_IP}`) })).statusCode).toBe(200);
    expect((await tokenRequest(on, { grant_type: 'refresh_token' }, ip(ANTHROPIC_IP))).statusCode).toBe(400);
    // The owner's browser legs are never IP-checked.
    expect((await on.app.inject({ method: 'GET', url: '/oauth/authorize', headers: { ...PUBLIC, ...ip(OUTSIDE_IP) } })).statusCode).toBe(400);

    const off = buildOAuthTestApp();
    const offToken = (await issueTokens(off)).accessToken;
    expect((await rawMcp(off, { token: offToken, headers: ip(OUTSIDE_IP) })).statusCode).toBe(200);
    expect((await tokenRequest(off, { grant_type: 'refresh_token' }, ip(OUTSIDE_IP))).statusCode).toBe(400);
  });

  it('lastUsedAt is touched at most once a minute', async () => {
    let t = Date.parse('2026-11-27T12:00:00Z');
    const built = buildOAuthTestApp({ now: () => t });
    const { accessToken, grantId } = await issueTokens(built);
    const touchGrant = vi.spyOn(built.oauth, 'touchGrant');
    const lastUsedAt = () => built.oauth.grants.find((g) => g.id === grantId)!.lastUsedAt?.getTime();

    expect(lastUsedAt()).toBeUndefined();
    const first = t;
    await initialize(built, accessToken);
    expect(lastUsedAt()).toBe(first);
    t += 59_999;
    await initialize(built, accessToken);
    await callMcp(built, accessToken, 'ping');
    expect(lastUsedAt()).toBe(first);
    t += 1;
    await initialize(built, accessToken);
    expect(lastUsedAt()).toBe(t);
    expect(touchGrant).toHaveBeenCalledTimes(2);
  });

  it('a failing lastUsedAt write does not fail the request', async () => {
    const built = buildOAuthTestApp();
    const { accessToken } = await issueTokens(built);
    vi.spyOn(built.oauth, 'touchGrant').mockRejectedValue(new Error('db down'));
    expect((await initialize(built, accessToken)).status).toBe(200);
  });

  it('GET /mcp → 405 with Allow: POST (after auth); DELETE too', async () => {
    const built = buildOAuthTestApp();
    const { accessToken } = await issueTokens(built);
    for (const method of ['GET', 'DELETE'] as const) {
      const res = await rawMcp(built, { method, token: accessToken });
      expect(res.statusCode, method).toBe(405);
      expect(res.headers.allow).toBe('POST');
      const anonymous = await rawMcp(built, { method });
      expect(anonymous.statusCode, method).toBe(401);
      expect(anonymous.headers['www-authenticate']).toBe(CHALLENGE);
    }
  });

  // A JSON content-type with no body framing is not parsed (bodyless-content-type.ts, Fastify 4's
  // rule); `Content-Length: 0` with that content-type was parsed and refused on Fastify 4 too.
  it('an authenticated DELETE with a JSON content-type: no length → 405; Content-Length 0 → 400 parse error', async () => {
    const built = buildOAuthTestApp();
    const { accessToken } = await issueTokens(built);
    const bare = await rawMcp(built, { method: 'DELETE', token: accessToken });
    expect([bare.statusCode, bare.headers.allow]).toEqual([405, 'POST']);
    const empty = await rawMcp(built, { method: 'DELETE', token: accessToken, headers: { 'content-length': '0' } });
    expect(empty.statusCode).toBe(400);
    expect(empty.json()).toEqual({ jsonrpc: '2.0', error: { code: -32700, message: 'Parse error' }, id: null });
  });

  it('a malformed JSON body from an authenticated client → 400 JSON-RPC parse error, not a 500', async () => {
    const built = buildOAuthTestApp();
    const { accessToken } = await issueTokens(built);
    const res = await built.app.inject({
      method: 'POST', url: '/mcp', payload: '{not json',
      headers: { ...PUBLIC, authorization: `Bearer ${accessToken}`, 'content-type': 'application/json' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ jsonrpc: '2.0', error: { code: -32700 }, id: null });
  });

  it('a failing token lookup → 500 JSON-RPC internal error, logged without the token or its hash', async () => {
    const { logs, logStream } = captureLogs();
    const built = buildOAuthTestApp({ logStream });
    const { accessToken } = await issueTokens(built);
    vi.spyOn(built.oauth, 'findActiveAccessToken').mockRejectedValue(new Error(`query failed for tokenHash ${sha256Hex(accessToken)}`));
    const res = await initialize(built, accessToken);
    expect(res.status).toBe(500);
    expect(res.body).toMatchObject({ jsonrpc: '2.0', error: { code: -32603 } });
    expect(logs.join('')).toContain('mcp request failed');
    expect(logs.join('')).not.toContain(sha256Hex(accessToken));
    expect(logs.join('')).not.toContain(accessToken);
  });

  it('over a real socket: initialize, notifications/initialized and ping on one keep-alive connection; a rejection logs its JSON-RPC error', async () => {
    const { logs, logStream } = captureLogs();
    const built = buildOAuthTestApp({ logStream });
    const { accessToken } = await issueTokens(built);
    await built.app.listen({ port: 0, host: '127.0.0.1' });
    try {
      const addr = built.app.server.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      const post = (message: object, extra: Record<string, string> = {}) => fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: {
          ...PUBLIC,
          authorization: `Bearer ${accessToken}`,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          'mcp-protocol-version': MCP_PROTOCOL_VERSION,
          ...extra,
        },
        body: JSON.stringify(message),
      });
      const init = await post({
        jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { protocolVersion: MCP_PROTOCOL_VERSION, capabilities: {}, clientInfo: { name: 'c', version: '0' } },
      });
      expect(init.status).toBe(200);
      expect((await init.json()).result.serverInfo.name).toBe('notreclaim');
      const initialized = await post({ jsonrpc: '2.0', method: 'notifications/initialized' });
      expect(initialized.status).toBe(202);
      expect(await initialized.text()).toBe('');
      const ping = await post({ jsonrpc: '2.0', id: 2, method: 'ping' });
      expect(ping.status).toBe(200);
      expect(await ping.json()).toEqual({ jsonrpc: '2.0', id: 2, result: {} });
      // A transport rejection over a real ServerResponse: its JSON-RPC error reaches the log line.
      const rejected = await post({ jsonrpc: '2.0', id: 3, method: 'tools/list' }, { 'mcp-protocol-version': '2099-01-01' });
      expect(rejected.status).toBe(400);
      await rejected.text();
    } finally {
      await built.app.close();
    }
    const levels = logs.map((l) => JSON.parse(l).level as number);
    expect(levels.filter((level) => level >= 40)).toEqual([]);
    const line = logs.map((l) => JSON.parse(l)).find((l) => l.msg === 'mcp transport rejected request');
    expect(line).toMatchObject({
      status: 400, protocolVersion: '2099-01-01', methods: ['tools/list'],
      rpcError: { code: -32000, message: expect.stringContaining('Unsupported protocol version: 2099-01-01') },
    });
  });

  it('a bearer token in the query string is never looked up or logged (? and ; forms)', async () => {
    const { logs, logStream } = captureLogs();
    const built = buildOAuthTestApp({ logStream });
    const { accessToken } = await issueTokens(built);
    const lookups = vi.spyOn(built.oauth, 'findActiveAccessToken');
    const send = (url: string, headers: Record<string, string>) => built.app.inject({
      method: 'POST', url, payload: { jsonrpc: '2.0', id: 1, method: 'ping' },
      headers: { ...headers, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    });
    const asResult = (res: Awaited<ReturnType<typeof send>>) => ({ status: res.statusCode, body: res.json(), headers: res.headers });
    expectInvalidToken(asResult(await send(`/mcp?access_token=${accessToken}`, PUBLIC)));
    // The `;` form misses the public gate's exact path (404); on the tailnet host it routes to /mcp.
    expect((await send(`/mcp;access_token=${accessToken}`, PUBLIC)).statusCode).toBe(404);
    expectInvalidToken(asResult(await send(`/mcp;access_token=${accessToken}`, {})));
    expect(lookups).not.toHaveBeenCalled();
    expect(logs.join('')).toContain('"url":"/mcp"');
    expect(logs.join('')).not.toContain(accessToken);
  });

  it('with MCP off there is no /mcp', async () => {
    const { app } = buildTestApp();
    expect((await app.inject({ method: 'POST', url: '/mcp', payload: {} })).statusCode).toBe(404);
  });
});

describe('MCP transport error logging', () => {
  const SECRET_ARG = 'secret-tool-argument-value';
  const SESSION_ID = 'session-id-value-from-client';
  const rejectedLines = (logs: string[]) => logs.map((l) => JSON.parse(l)).filter((l) => l.msg === 'mcp transport rejected request');

  it('a 4xx from the SDK transport logs its JSON-RPC error, the request headers that matter and the methods — never the token, arguments or session id', async () => {
    const { logs, logStream } = captureLogs();
    const built = buildOAuthTestApp({ logStream });
    const { accessToken } = await issueTokens(built);

    // A non-initialize request with a protocol version the SDK does not list (e.g. a client
    // probing a newer revision before falling back to initialize).
    const res = await built.app.inject({
      method: 'POST', url: '/mcp',
      headers: {
        ...PUBLIC, authorization: `Bearer ${accessToken}`, 'content-type': 'application/json',
        accept: 'application/json, text/event-stream', 'mcp-protocol-version': '2099-01-01', 'mcp-session-id': SESSION_ID,
      },
      payload: { jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'get_task', arguments: { taskId: SECRET_ARG } } },
    });

    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: { code: -32000, message: expect.stringContaining('Unsupported protocol version: 2099-01-01') } });
    const lines = rejectedLines(logs);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      level: 30,
      status: 400,
      rpcError: { code: -32000, message: expect.stringContaining('Unsupported protocol version: 2099-01-01') },
      protocolVersion: '2099-01-01',
      accept: 'application/json, text/event-stream',
      contentType: 'application/json',
      sessionIdSent: true,
      methods: ['tools/call'],
    });
    const all = logs.join('');
    expect(all).not.toContain(SECRET_ARG);
    expect(all).not.toContain(SESSION_ID);
    expect(all).not.toContain(accessToken);
  });

  it('a batch lists every method; a missing header is logged as absent', async () => {
    const { logs, logStream } = captureLogs();
    const built = buildOAuthTestApp({ logStream });
    const { accessToken } = await issueTokens(built);

    // No text/event-stream in Accept: the SDK answers 406.
    const res = await built.app.inject({
      method: 'POST', url: '/mcp',
      headers: { ...PUBLIC, authorization: `Bearer ${accessToken}`, 'content-type': 'application/json', accept: 'application/json' },
      payload: [{ jsonrpc: '2.0', id: 1, method: 'ping' }, { jsonrpc: '2.0', method: 'notifications/initialized' }],
    });

    expect(res.statusCode).toBe(406);
    expect(rejectedLines(logs)).toEqual([expect.objectContaining({
      status: 406, rpcError: { code: -32000, message: expect.stringContaining('Not Acceptable') },
      accept: 'application/json', sessionIdSent: false, methods: ['ping', 'notifications/initialized'],
    })]);
    expect(rejectedLines(logs)[0].protocolVersion).toBeUndefined();
  });

  it('a request the transport answers 2xx logs no rejection', async () => {
    const { logs, logStream } = captureLogs();
    const built = buildOAuthTestApp({ logStream });
    const { accessToken } = await issueTokens(built);

    expect((await initialize(built, accessToken)).status).toBe(200);
    expect((await callMcp(built, accessToken, 'tools/list')).status).toBe(200);

    expect(rejectedLines(logs)).toEqual([]);
  });

  it('a body Fastify cannot read logs the same request headers with its rejection', async () => {
    const { logs, logStream } = captureLogs();
    const built = buildOAuthTestApp({ logStream });
    const { accessToken } = await issueTokens(built);

    const res = await built.app.inject({
      method: 'POST', url: '/mcp', payload: '{not json',
      headers: { ...PUBLIC, authorization: `Bearer ${accessToken}`, 'content-type': 'application/json', 'mcp-protocol-version': MCP_PROTOCOL_VERSION },
    });

    expect(res.statusCode).toBe(400);
    const line = logs.map((l) => JSON.parse(l)).find((l) => l.msg === 'mcp request rejected');
    expect(line).toMatchObject({ protocolVersion: MCP_PROTOCOL_VERSION, contentType: 'application/json', sessionIdSent: false });
    expect(logs.join('')).not.toContain(accessToken);
  });

  it('an unknown token on /mcp is still a 401 (no transport rejection logged)', async () => {
    const { logs, logStream } = captureLogs();
    const built = buildOAuthTestApp({ logStream });

    const res = await rawMcp(built, { token: 'nra_unknown', headers: { 'mcp-protocol-version': '2099-01-01' } });

    expect(res.statusCode).toBe(401);
    expect(rejectedLines(logs)).toEqual([]);
  });
});

describe('defineTool', () => {
  async function connect(register: (server: McpServer, log: { error: ReturnType<typeof vi.fn> }) => void) {
    const log = { error: vi.fn() };
    const server = new McpServer({ name: 't', version: '0' });
    register(server, log);
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'c', version: '0' });
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    return { client, log };
  }
  const annotations = { readOnlyHint: true, openWorldHint: false };

  it('returns the result as JSON text, and maps a thrown error to an isError result (500s logged)', async () => {
    const { client, log } = await connect((server, log) => {
      const ctx = { app: { log } as unknown as FastifyInstance };
      defineTool(server, ctx, 'echo', { title: 'Echo', description: 'echo', inputSchema: { n: z.number() }, annotations }, async ({ n }) => ({ doubled: n * 2 }));
      defineTool(server, ctx, 'void', { title: 'Void', description: 'x', inputSchema: {}, annotations }, async () => undefined);
      defineTool(server, ctx, 'missing', { title: 'Missing', description: 'x', inputSchema: {}, annotations }, async () => {
        throw new NotFoundError('Task t-1');
      });
      defineTool(server, ctx, 'broken', { title: 'Broken', description: 'x', inputSchema: {}, annotations }, async () => {
        throw new Error('secret internals');
      });
    });

    expect(await client.callTool({ name: 'echo', arguments: { n: 21 } })).toEqual({
      content: [{ type: 'text', text: JSON.stringify({ doubled: 42 }) }],
    });

    // Ruling T10-M3: a void result is serialized as null, not an undefined text.
    expect(await client.callTool({ name: 'void', arguments: {} })).toEqual({ content: [{ type: 'text', text: 'null' }] });

    const missing = await client.callTool({ name: 'missing', arguments: {} });
    expect(missing).toMatchObject({ isError: true, content: [{ type: 'text', text: expect.stringMatching(/^not_found: /) }] });
    expect(log.error).not.toHaveBeenCalled();

    const broken = await client.callTool({ name: 'broken', arguments: {} });
    expect(broken).toEqual({ isError: true, content: [{ type: 'text', text: 'internal_error: Internal Server Error' }] });
    expect(log.error).toHaveBeenCalledTimes(1);

    const listed = await client.listTools();
    expect(listed.tools.find((t) => t.name === 'echo')).toMatchObject({ title: 'Echo', annotations });
  });

  it('lists the input schema with additionalProperties: false, and still drops an unknown key rather than refusing it', async () => {
    const seen: unknown[] = [];
    const { client } = await connect((server, log) => {
      defineTool(server, { app: { log } as unknown as FastifyInstance }, 'echo', {
        title: 'Echo', description: 'echo', inputSchema: { n: z.number().int().describe('a number') }, annotations,
      }, async (input) => { seen.push(input); return null; });
    });

    const listed = await client.listTools();
    expect(listed.tools.find((t) => t.name === 'echo')?.inputSchema).toEqual({
      $schema: 'http://json-schema.org/draft-07/schema#',
      type: 'object',
      properties: { n: { type: 'integer', minimum: -9007199254740991, maximum: 9007199254740991, description: 'a number' } },
      required: ['n'],
      additionalProperties: false,
    });

    expect(await client.callTool({ name: 'echo', arguments: { n: 1, extra: 'x' } })).toEqual({ content: [{ type: 'text', text: 'null' }] });
    expect(seen).toEqual([{ n: 1 }]);
  });

  it('a failed Google call (502) answers a generic line — never Google\'s body — and is logged at warn, like the HTTP error handler', async () => {
    const failure = new GoogleApiError(500, '{"error":{"message":"private backend detail"}}');
    const log = { error: vi.fn(), warn: vi.fn() };
    const server = new McpServer({ name: 't', version: '0' });
    defineTool(server, { app: { log } as unknown as FastifyInstance }, 'google', { title: 'G', description: 'x', inputSchema: {}, annotations }, async () => {
      throw failure;
    });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'c', version: '0' });
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);

    expect(await client.callTool({ name: 'google', arguments: {} })).toEqual({
      isError: true, content: [{ type: 'text', text: 'google_api_error: Google Calendar request failed (HTTP 500)' }],
    });
    expect(log.warn.mock.calls).toEqual([[{ err: failure }, 'Google Calendar request failed']]);
    expect(log.error).not.toHaveBeenCalled();
  });
});
