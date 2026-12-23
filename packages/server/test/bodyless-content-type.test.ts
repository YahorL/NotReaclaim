import { describe, it, expect, afterEach } from 'vitest';
import { connect } from 'node:net';
import { buildTestApp, tokenFor } from './fakes.js';

// Fastify 4's rule, kept on Fastify 5 by bodyless-content-type.ts: a DELETE/OPTIONS body is parsed
// only when its content-type comes with a Content-Length or Transfer-Encoding. app.inject adds no
// Content-Length when there is no payload, so these requests really are the no-length case.

const taskBody = {
  title: 'Write report', priority: 1, durationMs: 3600000,
  dueBy: '2026-01-09T17:00:00.000Z', minChunkMs: 900000, maxChunkMs: 1800000,
};
const JSON_CT = { 'content-type': 'application/json' };

async function withTask() {
  const built = buildTestApp();
  const token = await tokenFor(built.app);
  const auth = { authorization: `Bearer ${token}` };
  const created = await built.app.inject({ method: 'POST', url: '/tasks', headers: auth, payload: taskBody });
  expect(created.statusCode).toBe(201);
  return { ...built, auth, token, id: created.json().id as string };
}

const apps: { close(): Promise<unknown> }[] = [];
afterEach(async () => {
  while (apps.length) await apps.pop()!.close();
});

describe('a JSON content-type on a bodyless DELETE / OPTIONS', () => {
  it('DELETE /tasks/:id with the header and no body → 204, and the task is gone', async () => {
    const { app, auth, id } = await withTask();
    const del = await app.inject({ method: 'DELETE', url: `/tasks/${id}`, headers: { ...auth, ...JSON_CT } });
    expect(del.statusCode).toBe(204);
    expect((await app.inject({ method: 'GET', url: `/tasks/${id}`, headers: auth })).statusCode).toBe(404);
  });

  it('OPTIONS with the header and no body is routed as without it (404, no body parse)', async () => {
    const { app } = buildTestApp();
    const res = await app.inject({ method: 'OPTIONS', url: '/tasks', headers: JSON_CT });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({ statusCode: 404, error: 'Not Found' });
  });

  it('Content-Length 0 with the header is still parsed and refused, as on Fastify 4; the task stays', async () => {
    const { app, auth, id } = await withTask();
    const del = await app.inject({ method: 'DELETE', url: `/tasks/${id}`, headers: { ...auth, ...JSON_CT, 'content-length': '0' } });
    expect(del.statusCode).toBe(400);
    expect((await app.inject({ method: 'GET', url: `/tasks/${id}`, headers: auth })).statusCode).toBe(200);
  });

  it('a POST with the header and no body is untouched (still refused)', async () => {
    const { app, auth } = await withTask();
    const res = await app.inject({ method: 'POST', url: '/tasks', headers: { ...auth, ...JSON_CT } });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({ code: 'bad_request', message: 'The request body is empty' });
  });

  it('over a real socket: DELETE /tasks/:id with the header, no Content-Length, no body → 204', async () => {
    const { app, auth, token, id } = await withTask();
    apps.push(app);
    await app.listen({ port: 0, host: '127.0.0.1' });
    const addr = app.server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const response = await new Promise<string>((resolve, reject) => {
      const socket = connect(port, '127.0.0.1', () => {
        socket.write(
          `DELETE /tasks/${id} HTTP/1.1\r\nHost: 127.0.0.1\r\nAuthorization: Bearer ${token}\r\n`
          + 'Content-Type: application/json\r\nConnection: close\r\n\r\n',
        );
      });
      let data = '';
      socket.on('data', (chunk) => { data += String(chunk); });
      socket.on('end', () => resolve(data));
      socket.on('error', reject);
    });
    expect(response.split('\r\n')[0]).toBe('HTTP/1.1 204 No Content');
    expect((await app.inject({ method: 'GET', url: `/tasks/${id}`, headers: auth })).statusCode).toBe(404);
  });
});
