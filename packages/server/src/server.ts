import {
  prisma,
  createUserRepository,
  createSettingsRepository,
  createTaskRepository,
  createHabitRepository,
  createScheduledBlockRepository,
  createCalendarEventRepository,
  createCalendarSyncStateRepository,
  createCategoryRepository,
  createSubtaskRepository,
  createInviteCodeRepository,
  createOAuthRepository,
  createPendingGoogleDeleteRepository,
  createNotHereSlotRepository,
} from '@notreclaim/db';
import {
  createGoogleClient,
  createTokenService,
  reconcile,
  syncPrimaryCalendar,
  loadGoogleConfig,
} from '@notreclaim/google';
import { planDeferred, planLocally, type Exclusive } from '@notreclaim/core';
import { buildApp } from './app.js';
import { createEventBus } from './events.js';
import { makeReplan, type ReplanPath } from './replan-router.js';
import { armAtBoot, withBlockEndWake } from './block-end-wake.js';
import { pollAndReplan } from './replan.js';
import { startPoller } from './poller.js';
import { startOAuthPurge } from './oauth-purge.js';
import { loadServerConfig, loadMcpConfig } from './config.js';
import { createUserLock } from './user-lock.js';
import { isGoogleConnected } from './auth/google-connection.js';
import { createTimezoneFallbackWarner } from './timezone-warning.js';
import { createReachabilityWiring } from './google-reachability.js';
import { logPendingDropped, recordRemovedUnsentRows } from './pending-deletes.js';

async function main(): Promise<void> {
  const serverConfig = loadServerConfig();
  const googleConfig = loadGoogleConfig();
  // Undefined (MCP connector off) unless MCP_PUBLIC_URL is set; throws on an invalid MCP_* value.
  const mcpConfig = loadMcpConfig();

  const client = createGoogleClient({ clientId: googleConfig.clientId, clientSecret: googleConfig.clientSecret });
  const users = createUserRepository(prisma);
  // The bus is created up front so a token refresh can announce a broken/restored connection.
  const bus = createEventBus();
  const tokens = createTokenService({
    client,
    users,
    encryptionKey: googleConfig.encryptionKey,
    onAuthStatusChange: (userId, broken) => bus.emit({ type: 'google.status', userId, broken }),
  });

  const settings = createSettingsRepository(prisma);
  const tasks = createTaskRepository(prisma);
  const habits = createHabitRepository(prisma);
  const scheduledBlocks = createScheduledBlockRepository(prisma);
  const calendarEvents = createCalendarEventRepository(prisma);
  const calendarSyncState = createCalendarSyncStateRepository(prisma);
  const categories = createCategoryRepository(prisma);
  const subtasks = createSubtaskRepository(prisma);
  const invites = createInviteCodeRepository(prisma);
  const oauth = createOAuthRepository(prisma);
  // Google events whose row is gone but whose delete is unconfirmed: durable (pending-deletes.ts).
  const pendingGoogleDeletes = createPendingGoogleDeleteRepository(prisma);
  const notHere = createNotHereSlotRepository(prisma);

  const schedulingRepos = { settings, calendarEvents, tasks, habits, scheduledBlocks, categories, notHere };

  // ONE lock per process, shared by both replan paths (around compute + apply) and the block
  // routes (around each read-modify-write): an edit waits for an in-flight apply instead of
  // being overwritten by it. Like the replan queue, it assumes a single server process.
  const userLock = createUserLock();
  const exclusiveFor = (userId: string): Exclusive => (fn) => userLock(userId, fn);

  // ONE warn-once for every compute (both replan paths and GET /schedule/preview): a user with
  // an invalid stored time zone gets one line per process, not one per replan or per path.
  // Called only once a compute has run, i.e. after `app` below exists.
  const warnTimezoneFallback = createTimezoneFallbackWarner((fields, message) => app.log.warn(fields, message));

  // The NotReclaim calendars this process created, per user: one is never declared lost within
  // minutes of its creation (google reconcile.ts, CALENDAR_SETTLE_MS).
  const createdCalendars = new Map<string, { calendarId: string; at: number }>();
  // Rows Google refused to move for good, per user: planned around for a while (reconcile.ts).
  const stuckRows = new Map<string, Map<string, number>>();

  // Whether each user's Google can be used (google-reachability.ts, createReachabilityWiring):
  // one warn when it cannot, one info when it answers again, a google.status event each way.
  // The log is reached only once a replan or poll has run, i.e. after `app` below exists.
  const googleState = createReachabilityWiring({
    log: {
      warn: (fields, message) => app.log.warn(fields, message),
      info: (fields, message) => app.log.info(fields, message),
      error: (err) => app.log.error(err),
    },
    emit: (event) => bus.emit(event),
    subscribe: (listener) => bus.subscribe(listener),
  });
  const reachability = googleState.reachability;

  const reconcileBound: ReplanPath = (userId, now, onRowFailure) =>
    reconcile({
      client, tokens, users, scheduledBlocks, schedulingRepos, exclusive: exclusiveFor(userId), onRowFailure,
      onTimezoneFallback: (zone) => warnTimezoneFallback(userId, zone),
      createdCalendars,
      stuckRows,
      pendingDeletes: pendingGoogleDeletes,
      // Called only once a replan has run, i.e. after `app` below exists.
      onPendingDropped: (info) => logPendingDropped(app.log, userId)(info),
      onPendingStoreError: (err) => app.log.warn({ err, userId }, 'google: pending event deletes skipped this cycle (store failed)'),
      onUnusable: (cause) => googleState.onUnusable(userId, now, cause),
      // Called only once a replan has run, i.e. after `app` below exists.
      onCalendarLost: (info) => app.log.warn(
        { userId, ...info },
        'NotReclaim calendar was deleted in Google: creating a new one and re-sending the upcoming blocks',
      ),
    }, userId, now);
  const syncBound = (userId: string, now: number) =>
    syncPrimaryCalendar({ client, tokens, syncState: calendarSyncState, events: calendarEvents, pendingDeletes: pendingGoogleDeletes }, userId, now);

  const planLocallyBound: ReplanPath = (userId, now, onRowFailure) =>
    planLocally(schedulingRepos, scheduledBlocks, userId, now, exclusiveFor(userId), onRowFailure,
      (zone) => warnTimezoneFallback(userId, zone));
  const planDeferredBound: ReplanPath = (userId, now, onRowFailure) =>
    planDeferred(schedulingRepos, scheduledBlocks, userId, now, exclusiveFor(userId), onRowFailure,
      (zone) => warnTimezoneFallback(userId, zone),
      // The derived events of unsent rows this plan removed: recorded for the drain (after the lock).
      (rowIds) => recordRemovedUnsentRows(app, { repos: { users, pendingGoogleDeletes } }, userId, rowIds, now));
  const isConnected = async (userId: string): Promise<boolean> => isGoogleConnected(await users.findById(userId));
  // The ONE replan every entry point uses (routes via buildApp AND the poll below): it is
  // serialised per user, so a second instance or a direct reconcileBound call would bypass it.
  // Wrapped so every run re-arms the user's block-end wake-up: when a running Started block
  // ends, the server re-plans that user by itself through this same replan (block-end-wake.ts).
  const { replan, wake } = withBlockEndWake(
    makeReplan({
      reconcile: reconcileBound,
      planLocally: planLocallyBound,
      planDeferred: planDeferredBound,
      reachability,
      isConnected,
      // Called only once a replan has run, i.e. after `app` below exists.
      warn: (fields, message) => app.log.warn(fields, message),
    }),
    {
      listBlocks: (userId, from, to) => scheduledBlocks.listByUserInRange(userId, from, to),
      bus,
      now: () => Date.now(),
      log: (err) => app.log.error(err),
    },
  );

  const app = buildApp({
    logger: true,
    repos: { settings, tasks, habits, scheduledBlocks, calendarEvents, categories, subtasks, users, invites, oauth, pendingGoogleDeletes, notHere },
    google: { client, tokens },
    replan,
    withUserLock: userLock,
    events: bus,
    onTimezoneFallback: warnTimezoneFallback,
    googleReachability: reachability,
    config: {
      jwtSecret: serverConfig.jwtSecret,
      googleRedirectUri: googleConfig.redirectUri,
      webClientUrl: serverConfig.webClientUrl,
      registrationMode: serverConfig.registrationMode,
    },
    mcp: mcpConfig ? { config: mcpConfig, fetch: globalThis.fetch } : undefined,
  });

  await app.listen({ port: serverConfig.port, host: serverConfig.host });
  app.log.info(`NotReclaim server listening on ${serverConfig.host}:${serverConfig.port}`);

  // Timers do not survive a restart: arm every user who has a Started block still running or
  // ahead (one read across users; each arm then reads that user's rows like after a replan).
  // Best effort, never awaited by anything that could take the process down: armAtBoot logs.
  await armAtBoot({
    listStarted: (now) => prisma.scheduledBlock.findMany({
      where: { startedAt: { not: null }, taskId: { not: null }, endsAt: { gt: new Date(now) } },
      select: { userId: true, taskId: true, startedAt: true, endsAt: true },
    }),
    wake,
    now: Date.now(),
    log: (err) => app.log.error(err),
  });

  const poller = startPoller({
    listConnectedIds: () => users.listConnectedIds(),
    pollAndReplan: (userId) =>
      pollAndReplan(
        {
          sync: syncBound, replan, bus, now: () => Date.now(),
          // The sync is the probe (createReachabilityWiring): one that works lifts the back-off so
          // this poll's replan tries Google; "answers again" is only declared by a replan that used
          // it. A failed sync starts the back-off when Google is unusable; the replan runs anyway.
          onSyncOk: googleState.onSyncOk,
          onSyncFailed: (id, err) => googleState.onSyncFailed(id, err, Date.now()),
        },
        userId,
      ),
    intervalMs: serverConfig.pollIntervalMs,
    log: (err) => app.log.error(err),
  });

  // OAuth housekeeping (MCP connector): now and every 24 h, best effort and logged — also with MCP
  // off, so rows left from when it was on still go.
  const oauthPurge = startOAuthPurge({
    purgeExpired: (now) => oauth.purgeExpired(now),
    now: () => Date.now(),
    log: {
      info: (fields, message) => app.log.info(fields, message),
      warn: (fields, message) => app.log.warn(fields, message),
    },
  });

  let shuttingDown = false;
  const shutdown = async (): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    poller.stop();
    oauthPurge.stop();
    wake.stop();
    await app.close();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
}

void main();
