import { describe, it, expect } from 'vitest';
import { connect, type AddressInfo } from 'node:net';
import { Writable } from 'node:stream';
import { isAbortedUpload } from '../src/errors.js';
import { buildTestApp, tokenFor } from './fakes.js';

// A body Fastify cannot read is refused before any route handler runs: the client's mistake, so a
// 4xx in the app's `{ code, message }` shape, quoting nothing of the request, with no error logged.

const JSON_CT = 'application/json';
const MIB = 1024 * 1024;

async function send(method: 'POST' | 'PATCH' | 'DELETE', url: string, contentType: string, payload: string | undefined, extra: Record<string, string> = {}) {
  const logs: string[] = [];
  const logStream = new Writable({ write(chunk, _enc, done) { logs.push(String(chunk)); done(); } });
  const { app } = buildTestApp({ logStream, mcp: true });
  const headers = { authorization: `Bearer ${await tokenFor(app)}`, 'content-type': contentType, ...extra };
  const res = await app.inject({ method, url, headers, payload });
  return { res, levels: logs.map((l) => (JSON.parse(l) as { level: number }).level), logs: logs.join('') };
}

describe('a request body that cannot be read', () => {
  it.each([
    ['malformed JSON', JSON_CT, '{"title":"PRIVATE', {}, 400, 'bad_request', 'The request body is not valid JSON'],
    ['JSON that would poison a prototype', JSON_CT, '{"__proto__":{"PRIVATE":1}}', {}, 400, 'bad_request', 'The request body is not valid JSON'],
    ['an empty body sent as JSON', JSON_CT, undefined, {}, 400, 'bad_request', 'The request body is empty'],
    ['a body shorter than its Content-Length', JSON_CT, '{"a":1}', { 'content-length': '9' }, 400, 'bad_request', 'The request body does not match its Content-Length'],
    ['a body over the limit', JSON_CT, `{"title":"PRIVATE${'a'.repeat(MIB)}"}`, {}, 413, 'payload_too_large', 'The request body is too large'],
    ['another content type', 'text/PRIVATE', '<PRIVATE/>', {}, 415, 'unsupported_media_type', "The request body's content type is not supported"],
  ] as const)('%s', async (_label, contentType, payload, extra, status, code, message) => {
    const { res, levels, logs } = await send('POST', '/tasks', contentType, payload, extra);
    expect(res.statusCode).toBe(status);
    expect(res.json()).toEqual({ code, message });
    expect(levels.filter((l) => l >= 40)).toEqual([]);
    expect(logs).not.toContain('PRIVATE');
  });

  it('is refused the same way on the other writes, signed in or not', async () => {
    for (const [method, url] of [['PATCH', '/settings'], ['DELETE', '/tasks/x'], ['POST', '/auth/login'], ['POST', '/schedule/replan'], ['POST', '/oauth/consent']] as const) {
      expect((await send(method, url, JSON_CT, '{oops')).res.json()).toEqual({ code: 'bad_request', message: 'The request body is not valid JSON' });
    }
  });

  it('keeps the OAuth shape on /oauth/token', async () => {
    const { res } = await send('POST', '/oauth/token', JSON_CT, '{oops');
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ error: 'invalid_request' });
  });
});

/** What Node reports for a connection that closed mid-message, on either side; Fastify adds the 400 to its own. */
const aborted = (fields: object = {}) => Object.assign(new Error('aborted'), { code: 'ECONNRESET', statusCode: 400, ...fields });

describe('a client that goes away in the middle of its upload', () => {
  it('is not logged as a server error', async () => {
    const lines: Array<{ level: number; msg: string }> = [];
    let ended = () => {};
    const gone = new Promise<void>((resolve) => { ended = resolve; });
    const logStream = new Writable({ write(chunk, _enc, done) { lines.push(JSON.parse(String(chunk))); done(); } });
    const { app } = buildTestApp({ logStream });
    app.addHook('onError', async () => { setImmediate(ended); });
    const token = await tokenFor(app);
    await app.listen({ port: 0, host: '127.0.0.1' });
    try {
      const socket = connect((app.server.address() as AddressInfo).port, '127.0.0.1', () => {
        socket.write(`POST /tasks HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${token}\r\nContent-Type: application/json\r\nContent-Length: 500\r\n\r\n{"title":"PRI`);
      });
      app.server.once('request', () => setTimeout(() => socket.destroy(), 50));
      await gone;
      expect(lines.filter((l) => l.level >= 40)).toEqual([]);
    } finally {
      await app.close();
    }
  });

  it('the same error from an upstream call, on a request that arrived whole, stays a logged 500', async () => {
    const levels: number[] = [];
    const logStream = new Writable({ write(chunk, _enc, done) { levels.push((JSON.parse(String(chunk)) as { level: number }).level); done(); } });
    const { app } = buildTestApp({ logStream, reconcileError: aborted() });
    const res = await app.inject({ method: 'POST', url: '/schedule/replan', headers: { authorization: `Bearer ${await tokenFor(app)}` } });
    expect(res.statusCode).toBe(500);
    expect(levels).toContain(50);
  });

  it('is recognised by the code, the message and a request cut short, all three', () => {
    const cut = { complete: false, destroyed: true };
    expect(isAbortedUpload(aborted(), cut)).toBe(true);
    expect(isAbortedUpload(aborted({ statusCode: undefined }), cut)).toBe(true);
    expect(isAbortedUpload(aborted({ code: 'EPIPE' }), cut)).toBe(false);
    expect(isAbortedUpload(aborted({ message: 'read ECONNRESET' }), cut)).toBe(false);
    expect(isAbortedUpload(aborted(), { complete: true, destroyed: true })).toBe(false); // left after its body arrived
    expect(isAbortedUpload(aborted(), { complete: false, destroyed: false })).toBe(false);
    expect(isAbortedUpload(null, cut)).toBe(false);
  });
});
