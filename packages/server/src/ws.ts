import type { FastifyInstance } from 'fastify';
import websocket from '@fastify/websocket';
import type { ConnectionRegistry, Client } from './connection-registry.js';
import { verifySession } from './auth/token.js';

/** Verify the JWT carried in the WS handshake query (?token=...). Returns the userId or null; never throws. */
export function parseWsAuth(app: FastifyInstance, query: unknown): { userId: string } | null {
  const token = (query as { token?: unknown } | null | undefined)?.token;
  if (typeof token !== 'string' || token.length === 0) return null;
  const userId = verifySession(app, token);
  return userId ? { userId } : null;
}

/** Register @fastify/websocket and the authenticated /ws route. Connections that fail auth are closed immediately. */
export function registerWebSocket(app: FastifyInstance, registry: ConnectionRegistry): void {
  app.register(websocket);
  app.register(async (instance) => {
    // @fastify/websocket >= 10 hands the handler the ws WebSocket itself (no duplex `connection`).
    instance.get('/ws', { websocket: true }, (socket, request) => {
      const auth = parseWsAuth(instance, request.query);
      if (!auth) {
        socket.close(1008, 'unauthorized');
        return;
      }
      const client: Client = {
        userId: auth.userId,
        send: (data) => socket.send(data),
      };
      registry.add(client);
      socket.on('close', () => registry.remove(client));
    });
  });
}
