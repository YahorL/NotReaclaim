import type { FastifyInstance } from 'fastify';
import { NotFoundError } from '@notreclaim/db';
import type { AppDeps } from './app.js';
import { idParamSchema } from './schemas.js';

/** One row of Settings → Connected apps. */
export interface ConnectedApp {
  id: string;
  clientName: string;
  clientHost: string;
  createdAt: string;
  lastUsedAt: string | null;
  /** No valid refresh token left (idle past 30 days): the client must reconnect; removed by the purge later (oauth-purge.ts). */
  expired: boolean;
}

/** The host of a CIMD client id (`https://claude.ai/...` → `claude.ai`); a static client id, which is no URL, as is. */
export function clientHostOf(clientId: string): string {
  try {
    return new URL(clientId).host || clientId;
  } catch {
    return clientId;
  }
}

/**
 * Settings → Connected apps: the owner's OAuth grants (MCP connectors), expired ones flagged, and
 * Revoke. Web session
 * only, and always registered — with MCP off the list is just empty. These sit under `/auth/`,
 * never `/oauth/`, so the public-host gate 404s them on the MCP host.
 */
export function registerConnectedAppsRoutes(app: FastifyInstance, deps: AppDeps): void {
  const guard = { onRequest: [app.authenticate] };

  app.get('/auth/connected-apps', guard, async (request): Promise<ConnectedApp[]> => {
    const grants = await deps.repos.oauth.listActiveGrants(request.userId, new Date(deps.now()));
    return grants.map((g) => ({
      id: g.id,
      clientName: g.clientName,
      clientHost: clientHostOf(g.clientId),
      createdAt: g.createdAt.toISOString(),
      lastUsedAt: g.lastUsedAt?.toISOString() ?? null,
      expired: g.expired,
    }));
  });

  // Revoking stamps the grant and deletes its tokens, so its access token fails on /mcp at once. The
  // web's Remove on an expired grant is this same call.
  // Unknown, already revoked and another user's grant all answer the same 404.
  app.delete('/auth/connected-apps/:id', guard, async (request, reply) => {
    const { id } = idParamSchema.parse(request.params);
    const revoked = await deps.repos.oauth.revokeGrantForUser(request.userId, id, new Date(deps.now()));
    if (!revoked) throw new NotFoundError('Connected app not found');
    return reply.code(204).send();
  });
}
