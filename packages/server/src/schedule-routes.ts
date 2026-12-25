import type { FastifyInstance } from 'fastify';
import { computeDesiredSchedule, exactStartMs, horizonEndMs, isShortStarted, isStoppable, planningHorizonDays, shortStartMs, startBlockPatch, stopBlockEndMs, stopPauseFor } from '@notreclaim/core';
import { NotFoundError, type ScheduledBlock, type UpdateScheduledBlockInput } from '@notreclaim/db';
import type { AppDeps, AfterMutation } from './app.js';
import { isMirrored, prefetchAccessToken, type PrefetchedToken } from './google-writeback.js';
import { removeBlockAndEvent } from './block-removal.js';
import { removeUnadoptedEventsDetached } from './unadopted-events.js';
import { discardUnstartedPastBlocks } from './manual-sweep.js';
import { deletedOnStart, endRunningPieces, recordStartMs, runningTargets, SHORT_PIECE_MS } from './running-pieces.js';
import { resolveRange } from './range.js';
import { rangeQuerySchema, idParamSchema, updateScheduledBlockSchema, createScheduledBlockSchema } from './schemas.js';
import { dataChanged } from './events.js';
import { BadRequestError } from './errors.js';
import type { ServiceContext } from './services/context.js';
import { announceBlockWrite as emitBlockWrite, createPinnedBlock, updateBlock } from './services/blocks.js';

/**
 * Upper bound for "every row": the last instant Prisma passes to the database (it refuses a year past
 * 9999 — `new Date(8.64e15)` made every Stop a 500). Pinned by packages/db/test/repositories/date-range.test.ts.
 */
const END_OF_TIME = new Date('9999-12-31T23:59:59.999Z');

/** A Started block still running or ahead, and not stopped (the web's "running Started block" rule). */
const isRunningStarted = (row: ScheduledBlock, now: number) =>
  row.startedAt != null && row.stoppedAt == null && row.endsAt.getTime() > now;

/** At most this many live "not here" markers per user; the oldest are dropped first. */
export const NOT_HERE_MAX_PER_USER = 200;

/** Why Stop on a block that is not running (still to come, or already ended) is refused. */
export const NOT_RUNNING_STOP_MESSAGE = 'This block is not running, so there is nothing to stop.';

/** Why DELETE of a running Started block is refused. */
export const RUNNING_DELETE_MESSAGE =
  'This block is running: it cannot be deleted. Use Stop to end it (the time worked is kept); once it has ended you can remove it from the record.';

/** Why Start on a block that has already ended is refused (400, like the other refusals here). */
export const ENDED_START_MESSAGE = 'This block has already ended.';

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
   * In manual tracking a move or resize that leaves an un-started task block ending at or before
   * now is refused (400, ENDED_SLOT_MESSAGE): the GET sweep above would discard it. POST refuses
   * such a slot the same way.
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
   *
   * Start. In automatic tracking it also ends every OTHER running task block (any task: one thing
   * is worked on at a time), auto-placed, hand-placed or Started earlier ("Start next"), in the same
   * locked section and with the same arrival clock — otherwise the block the user moved on from
   * would keep running next to the Started one and both would count. Each ends where the Started
   * block begins at the latest (running-pieces.ts); an auto piece begun less than 7.5 minutes
   * ago is deleted, and so is a Started block begun under 7.5 minutes ago (owner decision "Remove
   * X's block": its task returns to automatic planning); a hand-placed block never Started never
   * is, nor one the user had stopped (its record stays, 2026-12-23). A block too short to still be
   * running from round15(now) begins at the exact minute, and they end there (shortStartMs; both modes). A kept hand-placed or Started
   * block that begins at or after the snapped start would be left whole beside it, so then the Started block begins at the exact minute instead
   * (exactStartMs) and every running block begun before that ends exactly there; one begun within
   * the current second is still left whole. Manual tracking: only the block itself is written. In
   * both modes the block is never moved back over a block that has just ended and counts (see
   * recentEnds; a block deleted here is running, never among them). Start also ends the task's pause
   * after Stop, if any (both modes). 404 for an unknown block, 400 for a non-task one or one that has
   * already ended (ENDED_START_MESSAGE; nothing written — a pause stays). A stopped block whose end is
   * still ahead is put back to work (`stoppedAt` cleared), its begun time kept.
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
      // A block that has already ENDED (arrival clock) is refused, nothing written (owner decision
      // 2026-12-06). Only reachable through the API: the web offers Start on coming blocks only.
      // Before, it ran the hand-over from that block's past start and cut blocks still running.
      if (row.endsAt.getTime() <= now) throw new BadRequestError(ENDED_START_MESSAGE);
      const automatic = (await deps.repos.settings.getByUserId(userId))?.requireStartToTrack === false;
      // Ends of the other task blocks that ended lately and count as spent (every one in automatic
      // tracking, the Started ones in manual): Start never moves this block back over them
      // (startBlockPatch: at most 7.5 minutes), nor a stopped block's record (recordStartMs: at most
      // 22.5, a snapped start plus Stop's 15-minute floor), so no minute is counted twice.
      const recentEnds = (await deps.repos.scheduledBlocks.listByUserInRange(userId, new Date(now - 3 * SHORT_PIECE_MS), new Date(now + 1)))
        .filter((b) => b.id !== row.id && b.taskId != null && b.endsAt.getTime() <= now && (automatic || b.startedAt != null))
        .map((b) => b.endsAt.getTime());
      // Automatic tracking (decision 2026-11-30): a block that has already begun keeps its start
      // and minutes (it has been counting since then); a Started block still running is left
      // exactly as it is (a second press changes nothing). Manual tracking keeps pulling the start
      // to round15(now): un-started time never counted there.
      const alreadyStarted = automatic && isRunningStarted(row, now);
      // … except on a short block Started since its slot was over (isShortStarted): it stays as it is too,
      // stopped since or not (pulled back, it would count minutes before the first press).
      let patch: UpdateScheduledBlockInput = alreadyStarted || (!automatic && isShortStarted(row))
        ? { pinned: true }
        : startBlockPatch(row.startsAt.getTime(), row.endsAt.getTime(), now, recentEnds, undefined, automatic || row.stoppedAt != null);
      // A block too short for its snapped start begins at the press, an exact start like exactStartMs's:
      // the running blocks end exactly there, so the minutes since the snapped start stay on them.
      const short = shortStartMs(row.startsAt.getTime(), row.endsAt.getTime(), now, recentEnds) != null;
      if (!automatic) {
        // Manual tracking (decision 2026-11-30): a Started block still running ends at the hand-over
        // (no 15-minute Stop-floor overlap); begun under 7.5 minutes ago it is removed, as in
        // automatic tracking. Un-started blocks never counted and are left to the replan.
        const targets = await runningTargets(deps, userId, now, (b) => others(b) && b.startedAt != null);
        // When a kept one (running, or a stopped block's record, 2026-12-23) begins at or after the snapped
        // start, this block begins at the exact minute instead and that one ends there, as in automatic
        // tracking: left whole beside it, both would count.
        const snappedStart = patch.startsAt?.getTime();
        const from = snappedStart == null ? null : exactStartMs(now, targets
          .filter((b) => !deletedOnStart(b, now)).map((b) => recordStartMs(b, recentEnds)).filter((s) => s >= snappedStart));
        const exactPatch = from == null ? null : startBlockPatch(row.startsAt.getTime(), row.endsAt.getTime(), now, recentEnds, from);
        if (exactPatch?.startsAt != null) patch = exactPatch;
        const exact = short || exactPatch?.startsAt != null;
        const started = { start: (patch.startsAt ?? row.startsAt).getTime(), exact, recentEnds };
        const ended = await endRunningPieces(app, deps, userId, now, targets, token, started, removedPieces);
        if (ended === 'needs-token') return 'needs-token' as const;
      }
      if (automatic && !alreadyStarted) {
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
          .filter((b) => (b.pinned || b.startedAt != null || b.stoppedAt != null) && !deletedOnStart(b, now))
          .map((b) => recordStartMs(b, recentEnds)).filter((s) => s >= snappedStart));
        const exactPatch = from == null ? null : startBlockPatch(row.startsAt.getTime(), row.endsAt.getTime(), now, recentEnds, from);
        // No startsAt: the block has already ended at that start; Start keeps round15 as before.
        if (exactPatch?.startsAt != null) patch = exactPatch;
        const exact = short || exactPatch?.startsAt != null;
        // Start kept a begun piece's start (keepBegun, decision 2026-11-30): the OTHER running blocks
        // end at the hand-over MOMENT — the exact minute (the current second when one began within
        // it) — not at the piece's old start, where a block begun after that start would be kept
        // whole and both would count from then on (review A). Their time between the piece's start
        // and now stays counted on both: the user ran two blocks at once (their own overlap).
        const keptBegun = patch.startsAt == null && row.startsAt.getTime() <= now && row.endsAt.getTime() > now;
        const handOver = keptBegun
          ? exactStartMs(now, targets.filter((b) => !deletedOnStart(b, now)).map((b) => recordStartMs(b, recentEnds))) ?? Math.floor(now / 60_000) * 60_000
          : null;
        // The kept piece counts up to the hand-over too, so a stopped block's record does not move back
        // over it (recordStartMs).
        const started = handOver != null
          ? { start: handOver, exact: true, recentEnds: [...recentEnds, handOver] }
          : { start: (patch.startsAt ?? row.startsAt).getTime(), exact, recentEnds };
        const ended = await endRunningPieces(app, deps, userId, now, targets, token, started, removedPieces);
        if (ended === 'needs-token') return 'needs-token' as const;
      }
      // Start on any block of a task ends its pause after Stop (decision 2026-12-05): the user is
      // back on it. Written only when a pause is still ahead (one already over is left as it is).
      const task = await deps.repos.tasks.findById(userId, row.taskId);
      if (task?.pausedUntil != null && task.pausedUntil.getTime() > now) await deps.repos.tasks.update(userId, row.taskId, { pausedUntil: null });
      return deps.repos.scheduledBlocks.update(userId, row.id, { ...patch, stoppedAt: null });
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

  /**
   * Stop (pause after Stop, decisions 2026-12-05/06/07): ends a RUNNING task block at round15(now)
   * (never before start + 15 min, never after its end), pins it and marks it stopped (`stoppedAt`:
   * its end can still lie some minutes ahead, and it is not running until then); and the rest of its task waits
   * — the task's `pausedUntil` is set to 30 minutes after the press or the new end, whichever is
   * later (core stopPauseUntilMs), so the replan places nothing of it before then. Other tasks are
   * not paused. No pause when pressed 5 minutes or less before the block's planned end, when the
   * task has left the plan, or when nothing of it is left to plan (core stopPauseFor); in that last
   * case an earlier pause is cleared too. The
   * answer is the block plus `taskPausedUntil`: the pause THIS Stop set, or null — what the web's
   * "paused" toast follows. All under the lock, from the arrival clock. A block that is not running
   * by the tracking mode's rule (core isStoppable: still to come, already ended, already stopped, or in
   * manual tracking never Started) is refused with 400 and nothing is written; 404 for an unknown block,
   * 400 for a non-task one.
   */
  app.post('/schedule/:id/stop', guard, async (request, reply) => {
    const now = deps.now();
    const { id } = idParamSchema.parse(request.params);
    const { userId } = request;
    const result = await deps.withUserLock(userId, async () => {
      const row = await deps.repos.scheduledBlocks.findById(userId, id);
      if (!row) throw new NotFoundError(`ScheduledBlock ${id} not found`);
      if (!row.taskId) return null;
      const settings = await deps.repos.settings.getByUserId(userId);
      // The web's mode rule (trackingModeOf): automatic only when it says so.
      if (!isStoppable(row, now, settings?.requireStartToTrack !== false)) throw new BadRequestError(NOT_RUNNING_STOP_MESSAGE);
      const end = stopBlockEndMs(row.startsAt.getTime(), row.endsAt.getTime(), now);
      // Decided from the rows as they are before the write: spent by the task view's rule (withSpent)
      // and the parts placed by hand ahead (coverage, as planning counts it) — every row, past and
      // ahead (the repository has no per-task read).
      // The block's task always exists (cascade); a missing one only means nothing to pause.
      const task = await deps.repos.tasks.findById(userId, row.taskId);
      const blocks = await deps.repos.scheduledBlocks.listByUserInRange(userId, new Date(0), END_OF_TIME);
      const decision = task && stopPauseFor({
        task, stopped: row, newEndMs: end, blocks, requireStartToTrack: settings?.requireStartToTrack ?? false, now,
        // Planning's horizon (no settings row: no planning, so no horizon limit).
        horizonEndMs: settings ? horizonEndMs(now, planningHorizonDays(settings.horizonDays)) : Number.POSITIVE_INFINITY,
      });
      const stopped = await deps.repos.scheduledBlocks.update(userId, row.id, { endsAt: new Date(end), pinned: true, stoppedAt: new Date(now) });
      if (!task || !decision) return { stopped, pausedUntil: null };
      const { untilMs, toPlanMs } = decision;
      if (untilMs != null) {
        await deps.repos.tasks.update(userId, task.id, { pausedUntil: new Date(untilMs) });
      } else if (toPlanMs <= 0 && task.pausedUntil != null) {
        await deps.repos.tasks.update(userId, task.id, { pausedUntil: null });
      }
      return { stopped, pausedUntil: untilMs == null ? null : new Date(untilMs) };
    });
    const block = result && { ...result.stopped, taskPausedUntil: result.pausedUntil };
    if (!block) return reply.code(400).send({ code: 'bad_request', message: 'Only task blocks can be stopped' });
    // `schedule` and `tasks` (the task's pause and spent time moved).
    announceBlockWrite(userId);
    afterMutation(userId);
    return block;
  });

  app.delete('/schedule/:id', guard, async (request, reply) => {
    const { id } = idParamSchema.parse(request.params);
    const { userId } = request;
    // No reconcile here for a block still to come: deleting it clears it from the planner and the
    // task's time comes back at the next re-plan (until "not here", part 2 of the Started-tiles
    // design). A Started block that is running or ahead is refused (Stop it). A PAST task block, or a
    // stopped one whose end is still ahead, is removed from the record (decision 2026-11-30): the task's remaining time grows, so the
    // replan below plans it again at once, after the delete and the announcement. Skipping reconcile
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
    // Whether the row this request deleted was a PAST or stopped task block (read under the lock): removing
    // it from the record changes the task's remaining time, so it is planned again at once.
    let deletedPast = false;
    // "Not here" (decision 2026-11-30, built 2026-12-01): the marker recorded for a FUTURE task block
    // or habit occurrence — its task avoids that range, its habit skips that day — re-planned at once.
    let removedFuture = false;
    // The row as this request deleted it (for its possible unadopted event, after the lock).
    const deleted: { row?: ScheduledBlock } = {};

    const deleteUnderLock = (token: PrefetchedToken | null) => deps.withUserLock(userId, async () => {
      const row = await deps.repos.scheduledBlocks.findById(userId, id);
      // Removed while this waited (a replan's sweep, or drift after the user deleted the
      // event in Google): the user's delete has nothing left to do — and still succeeded.
      if (!row) return 'done';
      // Mirrored by a replan while this waited (first reconcile after linking Google), but no
      // token was fetched: let go of the lock and come back with one.
      // Decision 2026-11-30: a Started block that is running (or still ahead) cannot be deleted —
      // Stop it (that keeps the time worked). Decided on the row read here, under the lock, and on
      // the clock read here too: a block that ended while this waited is past, not running (review B).
      const now = deps.now();
      if (isRunningStarted(row, now)) throw new BadRequestError(RUNNING_DELETE_MESSAGE);
      if (isMirrored(row) && !token) return 'needs-token';
      deletedPast = row.taskId != null && (row.stoppedAt != null || row.endsAt.getTime() <= now);
      // Drift (which runs outside the lock) removing it after the read above still counts as deleted.
      await removeBlockAndEvent(app, deps, userId, row, token, onFailure);
      // Recorded after the row's own delete: a crash between the two only loses the marker (the
      // time then comes back at the next replan, as before "not here").
      if (!deletedPast && row.startsAt.getTime() > now && (row.taskId != null || row.habitId != null)) {
        removedFuture = true;
        const range = { startsAt: row.startsAt, endsAt: row.endsAt };
        const owner = row.taskId != null ? { taskId: row.taskId } : { habitId: row.habitId! };
        try {
          // The marker takes the block's id (the client undoes it by that id) and keeps its engine
          // key (that index stays reserved, so no other piece of the task is renumbered).
          await deps.repos.notHere.create(userId, { id: row.id, engineKey: row.engineKey, ...owner, ...range }, { now: new Date(now), maxPerUser: NOT_HERE_MAX_PER_USER });
        } catch (err) {
          // The row is already gone: the delete must still succeed, be announced and re-planned.
          // Losing the marker only means the time may come back to that slot at the next replan.
          app.log.warn({ err, userId, blockId: row.id }, 'not here: marker not saved (the time may come back at the next replan)');
        }
      }
      deleted.row = row;
      return 'done';
    });

    const first = await deleteUnderLock(isMirrored(peek) ? await prefetchAccessToken(deps, userId) : null);
    if (first === 'needs-token') await deleteUnderLock(await prefetchAccessToken(deps, userId));
    // A row with no id: the event a lost insert may have left under its derived id (unadopted-events.ts).
    if (deleted.row) removeUnadoptedEventsDetached(app, deps, userId, [deleted.row], deps.now());
    // Tell the other tabs; no replan (there are no replan counts to report) unless a past task
    // block went, see above.
    announceBlockWrite(userId);
    if (deletedPast || removedFuture) afterMutation(userId);
    return reply.code(204).send();
  });

  /**
   * Undo of "not here": forgets the marker (under the lock, like every write planning reads) and
   * re-plans. 404 for an unknown marker or another user's. The time usually comes back to the same
   * slot (the plan is deterministic), but nothing promises it.
   */
  /**
   * Skipped slots (2026-12-02): the user's "not here" markers whose slot is still ahead, with the
   * task's or habit's title, soonest first — Undo after the toast has gone. Planning also reads
   * markers that ended under a day ago (a habit's skipped day); the list leaves those out.
   */
  app.get('/schedule/not-here', guard, async (request) => {
    const { userId } = request;
    const now = deps.now();
    const [markers, tasks, habits] = await Promise.all([
      deps.repos.notHere.listLive(userId, new Date(now)),
      deps.repos.tasks.listByUser(userId),
      deps.repos.habits.listByUser(userId),
    ]);
    const titles = new Map<string, string>([...tasks, ...habits].map((x) => [x.id, x.title]));
    return markers
      .filter((m) => m.endsAt.getTime() > now)
      .flatMap((m) => {
        const title = titles.get(m.taskId ?? m.habitId ?? '');
        return title === undefined ? [] : [{
          id: m.id, taskId: m.taskId, habitId: m.habitId, title, startsAt: m.startsAt, endsAt: m.endsAt, createdAt: m.createdAt,
        }];
      })
      .sort((a, b) => a.startsAt.getTime() - b.startsAt.getTime() || a.id.localeCompare(b.id));
  });

  app.delete('/schedule/not-here/:id', guard, async (request, reply) => {
    const { id } = idParamSchema.parse(request.params);
    const { userId } = request;
    await deps.withUserLock(userId, () => deps.repos.notHere.remove(userId, id));
    deps.events.emit(dataChanged(userId, 'schedule'));
    afterMutation(userId);
    return reply.code(204).send();
  });
}
