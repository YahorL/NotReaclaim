import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest, type FastifyServerOptions } from 'fastify';
import fastifyJwt from '@fastify/jwt';
import type {
  SettingsRepository,
  TaskRepository,
  HabitRepository,
  ScheduledBlockRepository,
  CalendarEventRepository,
  CategoryRepository,
  SubtaskRepository,
  UserRepository,
  InviteCodeRepository,
  OAuthRepository,
  PendingGoogleDeleteRepository,
  NotHereSlotRepository,
} from '@notreclaim/db';
import type { McpConfig, RegistrationMode } from './config.js';
import type { GoogleClient, TokenService, ReconcileResult } from '@notreclaim/google';
import { isAbortedUpload, mapDomainError } from './errors.js';
import { registerAuthRoutes } from './auth-routes.js';
import { registerConnectedAppsRoutes } from './connected-apps-routes.js';
import { registerTaskRoutes } from './task-routes.js';
import { registerHabitRoutes } from './habit-routes.js';
import { registerSettingsRoutes } from './settings-routes.js';
import { registerScheduleRoutes } from './schedule-routes.js';
import { registerCalendarRoutes } from './calendar-routes.js';
import { registerCategoryRoutes } from './category-routes.js';
import { registerSubtaskRoutes } from './subtask-routes.js';
import type { GoogleReachability } from './google-reachability.js';
import type { EventBus } from './events.js';
import { createConnectionRegistry } from './connection-registry.js';
import { registerWebSocket } from './ws.js';
import { replanAfterMutation } from './replan.js';
import { sessionUserId } from './auth/token.js';
import type { WithUserLock } from './user-lock.js';
import { registerPublicSurface, replyEarly } from './mcp/public-surface.js';
import { hasPublicSurfaceStamp } from './mcp/host-gate.js';
import { redactReq } from './log-redaction.js';
import { dropBodylessContentType } from './bodyless-content-type.js';

/** What the MCP public surface needs; present only when MCP_PUBLIC_URL is set. */
export interface McpDeps {
  config: McpConfig;
  /** Used to fetch CIMD client metadata documents. */
  fetch: typeof fetch;
  /** How long a write tool waits for its replan; defaults to 8 000 ms (tests lower it). */
  replanWaitMs?: number;
}

export interface AppDeps {
  repos: {
    settings: SettingsRepository;
    tasks: TaskRepository;
    habits: HabitRepository;
    scheduledBlocks: Pick<ScheduledBlockRepository, 'listByUserInRange' | 'update' | 'create' | 'delete' | 'findById'>;
    calendarEvents: Pick<CalendarEventRepository, 'listByUserInRange' | 'create' | 'setGoogleIds' | 'clearGoogleIds' | 'findById' | 'update' | 'rewriteOwnEdit' | 'delete'>;
    categories: CategoryRepository;
    subtasks: SubtaskRepository;
    users: Pick<UserRepository, 'findById' | 'findByEmail' | 'findByGoogleId' | 'create' | 'update' | 'setGoogleAuthBroken' | 'setGoogleLink'>;
    invites: Pick<InviteCodeRepository, 'tryConsume'>;
    /**
     * Always present (Settings → Connected apps works with the MCP flag off). By consumer: the MCP
     * bearer check (findActiveAccessToken, touchGrant), /oauth/authorize (createAuthCode),
     * /oauth/token (redeemAuthCode, createGrant, rotateRefreshToken, revokeGrant) and Connected
     * apps (listActiveGrants, revokeGrantForUser). The housekeeping purge gets the repository
     * itself in server.ts.
     */
    oauth: Pick<
      OAuthRepository,
      | 'findActiveAccessToken' | 'touchGrant' | 'createAuthCode' | 'redeemAuthCode' | 'createGrant'
      | 'rotateRefreshToken' | 'revokeGrant' | 'listActiveGrants' | 'revokeGrantForUser'
    >;
    /** Google events whose row is gone but whose delete is unconfirmed (pending-deletes.ts). */
    pendingGoogleDeletes: Pick<PendingGoogleDeleteRepository, 'enqueue' | 'removeEvents'>;
    /** "Not here" markers (2026-12-01): written by DELETE /schedule/:id and Undo, read by planning. */
    notHere: Pick<NotHereSlotRepository, 'create' | 'remove' | 'listLive'>;
  };
  google: {
    client: Pick<
      GoogleClient,
      'getConsentUrl' | 'insertEvent' | 'deleteEvent' | 'patchEvent' | 'getIdentityConsentUrl' | 'exchangeIdentityCode'
    >;
    tokens: Pick<TokenService, 'exchangeCodeForLink' | 'getAccessToken'>;
  };
  replan: (userId: string, now: number) => Promise<ReconcileResult>;
  /**
   * The per-user lock the replan's compute + apply runs under (server.ts passes the SAME one
   * to both). Block routes hold it around their read-modify-write so a replan can never
   * write from a read taken before the user's edit. Never await a replan while holding it.
   */
  withUserLock: WithUserLock;
  events: EventBus;
  /**
   * Told when a compute planned in UTC because the stored time zone is invalid (server.ts: the
   * warn-once helper shared with both replan paths). Optional: tests leave it out.
   */
  onTimezoneFallback?: (userId: string, storedTimezone: string) => void;
  /** Whether Google is usable per user (google-reachability.ts), for GET /auth/google/status. Optional. */
  googleReachability?: Pick<GoogleReachability, 'unreachableSince'>;
  config: { jwtSecret: string; googleRedirectUri: string; webClientUrl?: string; registrationMode: RegistrationMode };
  now: () => number;
  /** The MCP connector; unset (MCP_PUBLIC_URL unset) → no MCP/OAuth route and no host gate. */
  mcp?: McpDeps;
}

/**
 * Announces a task change (when given) and replans. Returns the replan's promise: it resolves
 * once `replanAfterMutation` settles and never rejects (errors are logged). Routes ignore it; a
 * caller may await it, but only after any `withUserLock` section has returned — the replan
 * takes the same non-re-entrant lock.
 */
export type AfterMutation = (
  userId: string,
  change?: { taskId: string; action: 'created' | 'updated' | 'deleted' },
) => Promise<void>;

export function makeAfterMutation(app: FastifyInstance, deps: AppDeps): AfterMutation {
  return (userId, change) => {
    if (change) deps.events.emit({ type: 'task.changed', userId, ...change });
    return replanAfterMutation(
      { replan: deps.replan, bus: deps.events, now: deps.now, log: (err) => app.log.error(err) },
      userId,
    );
  };
}

declare module 'fastify' {
  interface FastifyInstance {
    authenticate: (request: FastifyRequest, reply: FastifyReply) => Promise<void>;
  }
  interface FastifyRequest {
    userId: string;
  }
}

export function buildApp(
  input: Omit<AppDeps, 'now'> & { now?: () => number; logger?: boolean; logStream?: NodeJS.WritableStream },
): FastifyInstance {
  const { logger, logStream, ...rest } = input;
  const deps: AppDeps = { ...rest, now: input.now ?? (() => Date.now()) };
  // The request serializer drops OAuth query strings; always on when logging, flag or not.
  const serializers = { req: redactReq };
  // Fastify 5 turned useSemicolonDelimiter off by default; kept on so `/path;a=b` still routes as
  // `/path?a=b`, as it did on Fastify 4 (log-redaction.ts `withoutQuery` and the /oauth/* limiter
  // assume it). Fastify reads it from routerOptions (the top-level option is deprecated,
  // FSTDEP022), but its routerOptions type omits the key, hence the widened type.
  // onMaxParamLength: Fastify 5 answers a route param over maxParamLength (100) with a raw 414
  // written by the router, before any hook: it would skip the public-host gate and the request
  // log. The key must be present: Fastify fills in its own handler only for an absent key, and
  // find-my-way turns undefined into no handler (`opts.onMaxParamLength || null`). That keeps
  // Fastify 4's path: no route matched, so the hooks run and the not-found handler answers.
  const routerOptions: FastifyServerOptions['routerOptions'] & { useSemicolonDelimiter: boolean } = {
    useSemicolonDelimiter: true,
    onMaxParamLength: undefined,
  };
  const app = Fastify({
    logger: logStream ? { stream: logStream, serializers } : logger ? { serializers } : false,
    routerOptions,
  });

  app.register(fastifyJwt, { secret: deps.config.jwtSecret });
  app.decorateRequest('userId', '');
  app.decorate('authenticate', async (request: FastifyRequest, reply: FastifyReply) => {
    try {
      const userId = sessionUserId(await request.jwtVerify<Record<string, unknown>>());
      if (!userId) {
        reply.code(401).send({ code: 'unauthorized', message: 'Invalid or missing token' });
        return;
      }
      request.userId = userId;
    } catch {
      reply.code(401).send({ code: 'unauthorized', message: 'Invalid or missing token' });
    }
  });

  app.setErrorHandler((error, request, reply) => {
    if (isAbortedUpload(error, request.raw)) {
      // Nobody is left to read this answer; it only ends the request.
      request.log.info('client went away during its upload');
      return reply.code(400).send({ code: 'bad_request', message: 'The request body did not arrive completely' });
    }
    const mapped = mapDomainError(error);
    if (mapped.status === 500) app.log.error(error);
    // A failed Google call (502): the reply carries a generic line only, so the detail (status,
    // Google's own body) is kept here.
    if (mapped.status === 502) app.log.warn({ err: error }, 'Google Calendar request failed');
    reply.code(mapped.status).send({ code: mapped.code, message: mapped.message });
  });

  const afterMutation = makeAfterMutation(app, deps);

  // The first root hook, so it covers every route and the not-found handler. It only drops a
  // content-type that Fastify would otherwise parse an absent body for (bodyless-content-type.ts);
  // the gate and the request log below read no content-type, so they behave as before.
  app.addHook('onRequest', (request, _reply, done) => {
    dropBodylessContentType(request);
    done();
  });

  // Before every route (the WebSocket included), so the public-host gate covers them all.
  if (deps.mcp) {
    registerPublicSurface(app, { ...deps, mcp: deps.mcp }, { app, deps, afterMutation });
  } else {
    // MCP off but the ingress sidecar may still be running (MCP_PUBLIC_URL blank or mistyped):
    // anything it stamped public gets the gate's quiet 404 before any auth. Fails closed.
    app.addHook('onRequest', async (request, reply) => {
      if (hasPublicSurfaceStamp(request)) return replyEarly(request, reply, 404, { code: 'not_found' });
    });
  }

  const registry = createConnectionRegistry();
  deps.events.subscribe((event) => registry.forward(event));
  registerWebSocket(app, registry);

  // A new top-level path must also be routed in packages/web/vite.config.ts (dev proxy) and
  // docker/Caddyfile (prod); if the SPA has a page at the same path, Caddy must
  // content-negotiate it (see @apiData there).
  registerAuthRoutes(app, deps);
  // Always on (MCP flag or not); the public-host gate above 404s it on the MCP host.
  registerConnectedAppsRoutes(app, deps);
  registerTaskRoutes(app, deps, afterMutation);
  registerHabitRoutes(app, deps, afterMutation);
  registerSettingsRoutes(app, deps, afterMutation);
  registerScheduleRoutes(app, deps, afterMutation);
  registerCalendarRoutes(app, deps, afterMutation);
  registerCategoryRoutes(app, deps, afterMutation);
  registerSubtaskRoutes(app, deps, afterMutation);

  return app;
}
