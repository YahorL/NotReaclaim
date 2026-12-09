import { describe, it, expect, afterEach, vi } from 'vitest';
import Fastify from 'fastify';
import fastifyJwt from '@fastify/jwt';
import { WebSocket } from 'ws';
import { buildTestApp, tokenFor } from './fakes.js';
import { createConnectionRegistry } from '../src/connection-registry.js';
import { registerWebSocket } from '../src/ws.js';

type App = Awaited<ReturnType<typeof buildTestApp>>['app'];

const apps: Pick<App, 'close'>[] = [];

afterEach(async () => {
  while (apps.length) await apps.pop()!.close();
});

async function listen() {
  const built = buildTestApp();
  apps.push(built.app);
  await built.app.listen({ port: 0, host: '127.0.0.1' });
  const addr = built.app.server.address();
  const port = typeof addr === 'object' && addr ? addr.port : 0;
  return { ...built, port };
}

describe('/ws (localhost smoke)', () => {
  it('a valid token connects and receives a forwarded event', async () => {
    const { app, events, port } = await listen();
    const token = await tokenFor(app, 'u1');
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${token}`);
    await new Promise<void>((resolve, reject) => {
      ws.on('open', resolve);
      ws.on('error', reject);
    });

    const received = new Promise<string>((resolve, reject) => {
      ws.on('message', (d) => resolve(d.toString()));
      ws.on('error', reject);
    });
    events.emit({ type: 'schedule.updated', userId: 'u1', counts: { created: 1, updated: 0, deleted: 0, pinned: 0, removed: 0, pinnedSynced: 0, pinnedFailed: 0 } });
    const msg = JSON.parse(await received);

    expect(msg).toMatchObject({ type: 'schedule.updated', userId: 'u1' });
    await new Promise<void>((resolve) => {
      ws.once('close', () => resolve());
      ws.close();
    });
  });

  it('a bad token is rejected (socket closes)', async () => {
    const { port } = await listen();
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=garbage`);
    const code = await new Promise<number>((resolve) => {
      ws.on('close', (c) => resolve(c));
      ws.on('error', () => {});
    });
    expect(code).toBe(1008);
  });

  // The handler gets the ws socket itself (@fastify/websocket >= 10): the close carries its reason.
  it('a missing token closes with 1008 "unauthorized" after the handshake', async () => {
    const { port } = await listen();
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    let opened = false;
    ws.on('open', () => { opened = true; });
    const [code, reason] = await new Promise<[number, string]>((resolve) => {
      ws.on('close', (c, r) => resolve([c, r.toString()]));
      ws.on('error', () => {});
    });
    expect(opened).toBe(true);
    expect([code, reason]).toEqual([1008, 'unauthorized']);
  });

  // Over the app's own registry (ws.ts's close listener), not ws's client list: the registry is
  // what forward() reads, so a socket left in it would be sent every later event.
  it('a client that disconnects is removed from the connection registry', async () => {
    const app = Fastify({ logger: false });
    app.register(fastifyJwt, { secret: 'test-secret' });
    const registry = createConnectionRegistry();
    registerWebSocket(app, registry);
    apps.push(app);
    await app.listen({ port: 0, host: '127.0.0.1' });
    const addr = app.server.address();
    const port = typeof addr === 'object' && addr ? addr.port : 0;
    const token = app.jwt.sign({ sub: 'u1' });
    const open = (ws: WebSocket) => new Promise<void>((resolve, reject) => { ws.on('open', resolve); ws.on('error', reject); });

    const first = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${token}`);
    const second = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${token}`);
    await Promise.all([open(first), open(second)]);
    await vi.waitFor(() => expect(registry.countForUser('u1')).toBe(2));

    await new Promise<void>((resolve) => { first.once('close', () => resolve()); first.close(); });
    await vi.waitFor(() => expect(registry.countForUser('u1')).toBe(1));

    const received = new Promise<string>((resolve) => second.on('message', (d) => resolve(d.toString())));
    registry.forward({ type: 'data.changed', userId: 'u1', resources: ['tasks'] });
    expect(JSON.parse(await received)).toEqual({ type: 'data.changed', userId: 'u1', resources: ['tasks'] });

    second.terminate();
    await vi.waitFor(() => expect(registry.countForUser('u1')).toBe(0));
  });
});
