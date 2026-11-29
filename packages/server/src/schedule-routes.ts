import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { computeDesiredSchedule, exactStartMs, startBlockPatch, stopBlockEndMs } from '@notreclaim/core';
import { NotFoundError, type ScheduledBlock, type UpdateScheduledBlockInput } from '@notreclaim/db';
import type { AppDeps, AfterMutation } from './app.js';
import { isMirrored, prefetchAccessToken, type PrefetchedToken } from './google-writeback.js';
import { removeBlockAndEvent } from './block-removal.js';
import { removeUnadoptedEventsDetached } from './unadopted-events.js';
import { discardUnstartedPastBlocks } from './manual-sweep.js';
import { deletedOnStart, endRunningPieces, runningTargets, SHORT_PIECE_MS } from './running-pieces.js';
import { resolveRange } from './range.js';
import { rangeQuerySchema, idParamSchema, updateScheduledBlockSchema, createScheduledBlockSchema } from './schemas.js';
import { dataChanged } from './events.js';
import type { ServiceContext } from './services/context.js';
import { announceBlockWrite as emitBlockWrite, createPinnedBlock, updateBlock } from './services/blocks.js';

/**
 * Every block write below runs its read-modify-write under `deps.withUserLock` (POST and PATCH
 * in services/blocks.ts), the same per-user lock a replan holds around its compute + apply
 * (server.ts). An edit that arrives mid-replan therefore WAITS and lands on top of the replan's
 * result, instead of being overwritten, swept or pushed stale to Google by a plan read before it.
 * Inside the lock: only DB work and, for DELETE (and an unpin that removes the block), its one
 * Google call.
 * Outside: request parsing, the Google token lookup, announcements and the follow-up replan
 * (which takes the lock itself, so it must never be awaited while holding it).
 */
export function registerScheduleRoutes(app: FastifyInstance, deps: AppDeps, afterMutation: AfterMutation): void {
  const guard = { onRequest: [app.authenticate] };
  const ctx: ServiceContext = { app, deps, afterMutation };
  // Start, Stop and DELETE announce here; POST and PATCH in their services.
  const announceBlockWrite = (userId: string) => emitBlockWrite(deps, userId);

  app.get('/schedule', guard, async (request) => {
    const query = rangeQuerySchema.parse(request.query);
    const now = deps.now();
    const settings = await deps.repos.settings.getByUserId(request.userId);

    // Manual mode: discard past task blocks that were never started (self-heal on load).
    if (settings?.requireStartToTrack) {
      const discarded = await discardUnstartedPastBlocks(app, deps, request.userId, now, settings.requireStartSince);
      // Only when a row actually went: the refetch this triggers in every tab finds nothing
      // left to discard, so it cannot loop. Un-started blocks never count as spent time in
      // manual mode, so tasks are unaffected.
      if (discarded > 0) deps.events.emit(dataChanged(request.userId, 'schedule'));
    }

    const { start, end } = await resolveRange(query, () => now, async () => settings?.horizonDays);
    return deps.repos.scheduledBlocks.listByUserInRange(request.userId, start, end);
  });

  app.get('/schedule/preview', guard, async (request) => {
    const { userId } = request;
    return computeDesiredSchedule(deps.repos, userId, deps.now(), undefined, {
      onTimezoneFallback: (storedTimezone) => deps.onTimezoneFallback?.(userId, storedTimezone),
    });
  });

  // Not afterMutation/replanAfterMutation: those swallow errors, and this route must surface
  // them (e.g. 502 on a Google failure). Emit only once the replan has succeeded.
  app.post('/schedule/replan', guard, async (request) => {
    const counts = await deps.replan(request.userId, deps.now());
    deps.events.emit({ type: 'schedule.updated', userId: request.userId, counts });
    return counts;
  });

  app.post('/schedule', guard, async (request, reply) => {
    const body = createScheduledBlockSchema.parse(request.body);
    const { block } = await createPinnedBlock(ctx, request.userId, {
      taskId: body.taskId, startsAt: new Date(body.startsAt), endsAt: new Date(body.endsAt),
    });
    reply.code(201);
    return block;
  });

  /**
   * A blind update under the lock, except an unpin of a hand-placed task block that was never
   * Started and has not begun: that row is removed with its Google event, answered 200
   * `{ id, removed: true }`, and the replan re-places its time (services/blocks.ts, updateBlock).
   */
  app.patch('/schedule/:id', guard, async (request) => {
    const { id } = idParamSchema.parse(request.params);
    const body = updateScheduledBlockSchema.parse(request.body);
    const { result } = await updateBlock(ctx, request.userId, id, {
      ...(body.startsAt ? { startsAt: new Date(body.startsAt) } : {}),
      ...(body.endsAt ? { endsAt: new Date(body.endsAt) } : {}),
      ...(body.pinned !== undefined ? { pinned: body.pinned } : {}),
    });
    return result.kind === 'removed' ? { id: result.id, removed: true } : result.block;
  });

  /**
   * Start/Stop: the clock is read at ARRIVAL (the click is the user's intent, however long the
   * request then waits for the lock); the row is read, the new times computed from it and
   * written back, all under the lock. 404 for an unknown block; a non-task block gets a 400.
   */
  const timerRoute = (
    verb: 'started' | 'stopped',
    patch: (row: ScheduledBlock, now: number) => UpdateScheduledBlockInput,
  ) => async (request: FastifyRequest, reply: FastifyReply) => {
    const now = deps.now();
    const { id } = idParamSchema.parse(request.params);
    const block = await deps.withUserLock(request.userId, async () => {
      const row = await deps.repos.scheduledBlocks.findById(request.userId, id);
      if (!row) throw new NotFoundError(`ScheduledBlock ${id} not found`);
      if (!row.taskId) return null;
      return deps.repos.scheduledBlocks.update(request.userId, row.id, patch(row, now));
    });
    if (!block) return reply.code(400).send({ code: 'bad_request', message: `Only task blocks can be ${verb}` });
    announceBlockWrite(request.userId);
    afterMutation(request.userId);
    return block;
  };

  /**
   * Start. In automatic tracking it also ends every OTHER running task block (any task: one thing
   * is worked on at a time), auto-placed, hand-placed or Started earlier ("Start next"), in the same
   * locked section and with the same arrival clock — otherwise the block the user moved on from
   * would keep running next to the Started one and both would count. Each ends where the Started
   * block begins at the latest (running-pieces.ts); an auto piece begun less than 7.5 minutes
   * ago is deleted, and so is a Started block begun under 7.5 minutes ago (owner decision "Remove
   * X's block": its task returns to automatic planning); a hand-placed block never Started never
   * is. A kept hand-placed or Started block that begins at or after the snapped start would be
   * left whole beside it, so then the Started block begins at the exact minute instead
   * (exactStartMs) and every running block begun before that ends exactly there; one begun within
   * the current second is still left whole. Manual tracking: only the block itself is written. In
   * both modes the block is never moved back over a block that has just ended and counts (see
   * recentEnds; a block deleted here is running, never among them). 404 for an unknown block, 400 for a
   * non-task one (nothing written).
   */
  app.post('/schedule/:id/start', guard, async (request, reply) => {
    const now = deps.now();
    const { id } = idParamSchema.parse(request.params);
    const { userId } = request;
    // Every other running task block, auto-placed, hand-placed or Started earlier: each counts while
    // it runs in automatic tracking, so the one the user moves on from must end ("Start next").
    // Used in automatic tracking only.
    const others = (b: ScheduledBlock) => b.id !== id;
    // Every piece this Start deleted (filled under the lock, looked at after it).
    const removedPieces: ScheduledBlock[] = [];
    const attempt = (token: PrefetchedToken | null) => deps.withUserLock(userId, async () => {
      const row = await deps.repos.scheduledBlocks.findById(userId, id);
      if (!row) throw new NotFoundError(`ScheduledBlock ${id} not found`);
      if (!row.taskId) return null;
      const automatic = (await deps.repos.settings.getByUserId(userId))?.requireStartToTrack === false;
      // Ends of the other task blocks that ended in the last 7.5 minutes and count as spent (every
      // one in automatic tracking, the Started ones in manual): Start never moves this block back
      // over them (startBlockPatch), so no minute is counted twice.
      const recentEnds = (await deps.repos.scheduledBlocks.listByUserInRange(userId, new Date(now - SHORT_PIECE_MS), new Date(now + 1)))
        .filter((b) => b.id !== row.id && b.taskId != null && b.endsAt.getTime() <= now && (automatic || b.startedAt != null))
        .map((b) => b.endsAt.getTime());
      let patch = startBlockPatch(row.startsAt.getTime(), row.endsAt.getTime(), now, recentEnds);
      if (automatic) {
        const targets = await runningTargets(deps, userId, now, others);
        // Start at the exact minute (owner decision): a hand-placed (or Started) running block that begins at or
        // after the snapped start would be left whole beside the Started block (both counting).
        // The Started block then begins at the exact minute instead, and that block ends there.
        // Only when Start sets the block's start: a begun block that round15 leaves where it is
        // (round15 at or past its end) keeps its start, so moving it to the exact minute would drop
        // its own elapsed time from the record (Y 08:00–09:10, H 08:30–09:30, Start at 09:08: 68
        // minutes) — that overlap is left as before. A block this Start deletes needs no room.
        const snappedStart = patch.startsAt?.getTime();
        const from = snappedStart == null ? null : exactStartMs(now, targets
          .filter((b) => (b.pinned || b.startedAt != null) && !deletedOnStart(b, now) && b.startsAt.getTime() >= snappedStart)
          .map((b) => b.startsAt.getTime()));
        const exactPatch = from == null ? null : startBlockPatch(row.startsAt.getTime(), row.endsAt.getTime(), now, recentEnds, from);
        // No startsAt: the block has already ended at that start; Start keeps round15 as before.
        const exact = exactPatch?.startsAt != null;
        if (exact) patch = exactPatch!;
        const started = { start: (patch.startsAt ?? row.startsAt).getTime(), exact };
        const ended = await endRunningPieces(app, deps, userId, now, targets, token, started, removedPieces);
        if (ended === 'needs-token') return 'needs-token' as const;
      }
      return deps.repos.scheduledBlocks.update(userId, row.id, patch);
    });
    let block = await attempt(null);
    // A piece to delete got a Google event while this waited: come back once with a token.
    if (block === 'needs-token') block = await attempt(await prefetchAccessToken(deps, userId));
    if (block === 'needs-token') throw new Error('unreachable: a token was passed');
    // A deleted piece with no id: the event a lost insert may have left (unadopted-events.ts).
    removeUnadoptedEventsDetached(app, deps, userId, removedPieces, now);
    if (!block) return reply.code(400).send({ code: 'bad_request', message: 'Only task blocks can be started' });
    announceBlockWrite(userId);
    afterMutation(userId);
    return block;
  });

  app.post('/schedule/:id/stop', guard, timerRoute('stopped', (row, now) => ({
    endsAt: new Date(stopBlockEndMs(row.startsAt.getTime(), row.endsAt.getTime(), now)), pinned: true,
  })));

  app.delete('/schedule/:id', guard, async (request, reply) => {
    const { id } = idParamSchema.parse(request.params);
    const { userId } = request;
    // No reconcile here: deleting a block clears it from the planner. The task (if any)
    // stays in Priorities and only reappears on an explicit re-plan — EXCEPT a Started block:
    // while one runs or lies ahead its task is held (nothing more of it is planned), so removing
    // it must release the task right away (owner decision 2026-11-28: "ended or removed →
    // planned again"); the replan below does that, after the delete and the announcement. Skipping reconcile
    // does mean nothing else will ever sweep the mirrored event, so remove it here —
    // best-effort, exactly like the calendar routes: a Google failure must not block the
    // local delete, and a row with no Google ids never even looks up a token.
    // On a Google failure the row still goes, so the Google copy may be orphaned on the
    // Auto-scheduled calendar: the helper logs it.
    //
    // Peek first (unlocked) only to decide whether a token is needed, and look it up before
    // taking the lock. Under the lock: re-read, Google delete, row delete — a replan can
    // never run between the two deletes (it would PUT to the event just removed).
    const peek = await deps.repos.scheduledBlocks.findById(userId, id);
    if (!peek) throw new NotFoundError(`ScheduledBlock ${id} not found`);
    const onFailure = { fields: { blockId: id }, message: 'google write-back failed: block event not removed remotely' };
    // Whether the row this request deleted was a Started block (read under the lock).
    let deletedStarted = false;
    // The row as this request deleted it (for its possible unadopted event, after the lock).
    const deleted: { row?: ScheduledBlock } = {};

    const deleteUnderLock = (token: PrefetchedToken | null) => deps.withUserLock(userId, async () => {
      const row = await deps.repos.scheduledBlocks.findById(userId, id);
      // Removed while this waited (a replan's sweep, or drift after the user deleted the
      // event in Google): the user's delete has nothing left to do — and still succeeded.
      if (!row) return 'done';
      // Mirrored by a replan while this waited (first reconcile after linking Google), but no
      // token was fetched: let go of the lock and come back with one.
      if (isMirrored(row) && !token) return 'needs-token';
      deletedStarted = row.startedAt != null;
      // Drift (which runs outside the lock) removing it after the read above still counts as deleted.
      await removeBlockAndEvent(app, deps, userId, row, token, onFailure);
      deleted.row = row;
      return 'done';
    });

    const first = await deleteUnderLock(isMirrored(peek) ? await prefetchAccessToken(deps, userId) : null);
    if (first === 'needs-token') await deleteUnderLock(await prefetchAccessToken(deps, userId));
    // A row with no id: the event a lost insert may have left under its derived id (unadopted-events.ts).
    if (deleted.row) removeUnadoptedEventsDetached(app, deps, userId, [deleted.row], deps.now());
    // Tell the other tabs; no replan (there are no replan counts to report) unless a Started
    // block went, see above.
    announceBlockWrite(userId);
    if (deletedStarted) afterMutation(userId);
    return reply.code(204).send();
  });
}
