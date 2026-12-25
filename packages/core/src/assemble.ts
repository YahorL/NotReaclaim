import type {
  ScheduleInput,
  FixedEvent,
  FlexibleTask,
  Habit as EngineHabit,
  ScheduledBlock as EngineScheduledBlock,
  Interval,
} from '@notreclaim/scheduler';
import { mergeIntervals, intersectIntervals } from '@notreclaim/scheduler';
import type {
  Settings,
  SettingsRepository,
  NotHereSlotRepository,
  CalendarEventRepository,
  HabitRepository,
  ScheduledBlockRepository,
  CategoryRepository,
  Task,
  TaskStatus,
} from '@notreclaim/db';
import { toFixedEvent, toFlexibleTask, toScheduledBlock } from '@notreclaim/db/mappers';
import {
  atMinuteOfDay, expandWorkDays, expandWorkingWindows, horizonEndMs, isValidTimezone, planningHorizonDays, usualStartMinute, type WorkingHourEntry,
} from './time-windows.js';
import { currentWeekStart, edgeTierEnd, expandHabit, horizonEdgeDay, withoutEdgeDay } from './habit-expansion.js';
import { SettingsRequiredError } from './errors.js';
import { computeSpentMs, coversTaskTime, isFrozenTaskRow, isPinnedRow } from './spent.js';
import { isHeldRow } from './hold.js';
import { planningChunks, planningPerPeriod } from './limits.js';

/** The repository surface the scheduling layer reads from (DI seam). */
export interface SchedulingRepositories {
  settings: Pick<SettingsRepository, 'getByUserId'>;
  calendarEvents: Pick<CalendarEventRepository, 'listByUserInRange'>;
  // Not Pick<TaskRepository, 'listByUser'>: the real method returns TaskWithSubtasks[], and
  // scheduling needs only the Task columns — so fakes can supply plain Task rows.
  tasks: { listByUser(userId: string): Promise<Task[]> };
  habits: Pick<HabitRepository, 'listByUser'>;
  scheduledBlocks: Pick<ScheduledBlockRepository, 'listByUserInRange'>;
  categories: Pick<CategoryRepository, 'listByUser'>;
  /**
   * "Not here" markers (2026-12-01): future tiles the user removed with ×. Optional: absent means
   * none, and the input is then exactly what it was before markers existed.
   */
  notHere?: Pick<NotHereSlotRepository, 'listLive'>;
}

const SCHEDULABLE_TASK_STATUSES: TaskStatus[] = ['pending', 'scheduled'];

/** Upper bound for "every row ahead": a plain ISO year the database stores as is. */
const END_OF_TIME = new Date('9999-12-31T23:59:59.999Z');

/**
 * The engine input plus the ids of tasks that have NO due date. The engine is
 * deliberately unaware of undated tasks (they reach it with `dueBy` = horizon end);
 * core carries the distinction so `computeDesiredSchedule` can keep them out of the
 * unscheduled warning. `schedule()` ignores the extra field.
 */
export type AssembledScheduleInput = ScheduleInput & {
  undatedTaskIds: string[];
  /**
   * The stored `settings.timezone` when it is not a valid IANA zone (only possible for rows
   * saved before PUT /settings validated it), in which case everything was planned in UTC;
   * null when the stored zone was used. Core does not log: a caller with a logger can.
   */
  timezoneFallbackFrom: string | null;
  /**
   * The tasks kept off the horizon's closed partial last day, each with the windows it would have
   * without that clip. Absent when no task was clipped. `computeDesiredSchedule` plans the DATED
   * ones with these windows instead when the clipped plan leaves a dated task short that this one
   * does not (the clip must never cost a dated task time it would otherwise get).
   */
  edgeUnclippedWindows?: Record<string, Interval[]>;
  /**
   * Habits whose occurrence on the partial last day is held back for it (they are eligible that day
   * and nothing else took it), by the index of the period holding that day — while the day is
   * closed, and once it is open too (2026-12-07: its after-work time is then still partly outside the
   * horizon, and the fallback does not use the morning instead). `tight` (closed day only): the
   * week needs exactly the days it has left before that day (habit-polish §1). Used by
   * `computeDesiredSchedule` for the tight-week reserve and to not report one missed occurrence
   * of that period, since the day will offer it one once it opens (habit-polish §3).
   */
  edgeHeldBack?: Record<string, { periodIndex: number; tight: boolean }>;
};

/** The piece index of a `task:<taskId>:<index>` engine key of that task; null for any other key. */
function taskChunkIndex(engineKey: string | null, taskId: string): number | null {
  const prefix = `task:${taskId}:`;
  if (!engineKey?.startsWith(prefix)) return null;
  const rest = engineKey.slice(prefix.length);
  return /^\d+$/.test(rest) ? Number(rest) : null;
}

/**
 * Assemble a complete engine ScheduleInput from persisted user data. A replan passes the
 * `settings` it read inside its locked section, so assemble and apply see the same tracking
 * mode; without them they are read here.
 */
export async function assembleScheduleInput(
  repos: SchedulingRepositories,
  userId: string,
  now: number,
  settingsRead?: Settings,
): Promise<AssembledScheduleInput> {
  const settings = settingsRead ?? await repos.settings.getByUserId(userId);
  if (!settings) throw new SettingsRequiredError(userId);

  // An invalid stored zone would make every schedule read throw; plan in UTC until the user
  // picks a valid zone (settings writes are validated, so this only affects legacy rows).
  const zoneValid = isValidTimezone(settings.timezone);
  const timezone = zoneValid ? settings.timezone : 'UTC';

  // A row saved before the cap plans as MAX_HORIZON_DAYS (time-windows.ts planningHorizonDays).
  const horizonDays = planningHorizonDays(settings.horizonDays);
  const horizonStart = new Date(now);
  const horizonEnd = new Date(horizonEndMs(now, horizonDays));

  const workingWindows = expandWorkingWindows(
    settings.workingHours as unknown as WorkingHourEntry[],
    timezone,
    now,
    horizonDays,
  );

  const categories = await repos.categories.listByUser(userId);
  const expandedByCategoryId = new Map<string, Interval[]>();
  for (const c of categories) {
    const expanded =
      c.windows === null
        ? workingWindows
        : expandWorkingWindows(c.windows as unknown as WorkingHourEntry[], timezone, now, horizonDays);
    expandedByCategoryId.set(c.id, expanded);
  }
  const defaultCategoryId = categories.find((c) => c.isDefault)?.id ?? null;

  // Schedulable envelope = union of working hours and every category's windows.
  const envelope = mergeIntervals([
    ...workingWindows,
    ...categories.flatMap((c) => expandedByCategoryId.get(c.id) ?? []),
  ]);

  // The same envelope one day further out, unclipped at the horizon end: what the horizon's last
  // (partial) day will offer once it is fully inside (see edgeTierEnd).
  const envelopePastHorizon = mergeIntervals([
    ...expandWorkingWindows(settings.workingHours as unknown as WorkingHourEntry[], timezone, now, horizonDays + 1),
    ...categories.flatMap((c) => c.windows === null
      ? []
      : expandWorkingWindows(c.windows as unknown as WorkingHourEntry[], timezone, now, horizonDays + 1)),
  ]);

  // The user's working days, for the habit fallback below its preferred window and the schedulable
  // hours ("after work", 2026-12-06/07): each calendar day's working-hours blocks (Settings working
  // hours only — category windows do not move "after work"), its 06:00 floor, and the usual start
  // of the working day for a day without hours (time-windows.ts expandWorkDays).
  const workingHourEntries = settings.workingHours as unknown as WorkingHourEntry[];
  const workDays = expandWorkDays(workingHourEntries, usualStartMinute(workingHourEntries), timezone, now, horizonDays);

  const events = await repos.calendarEvents.listByUserInRange(userId, horizonStart, horizonEnd);
  const meetingBufferMs = settings.meetingBufferMs ?? 0;
  const fixedEvents: FixedEvent[] = events.map((e) => {
    const fe = toFixedEvent(e);
    // The meeting buffer is prep/decompress time around meetings — a `blocked` entry is
    // the user's own relax/personal time and is subtracted raw, exactly as drawn.
    const pad = meetingBufferMs > 0 && e.kind !== 'blocked';
    return pad ? { id: fe.id, start: fe.start - meetingBufferMs, end: fe.end + meetingBufferMs } : fe;
  });

  const blocks = await repos.scheduledBlocks.listByUserInRange(userId, new Date(0), horizonEnd);
  // Started task rows that begin at or after the horizon end (a Started block dragged further
  // out). They still hold their task and, when pinned, cover their length (see heldTaskIds and
  // the coverage below) — or the same time would be planned a second time inside the horizon.
  // Read separately so nothing else that reads `blocks` changes; never handed to the engine.
  const blockIds = new Set(blocks.map((b) => b.id));
  const startedBeyond = (await repos.scheduledBlocks.listByUserInRange(userId, horizonEnd, END_OF_TIME))
    .filter((b) => b.startedAt != null && b.taskId != null && b.startsAt.getTime() >= horizonEnd.getTime() && !blockIds.has(b.id));
  // A frozen task piece (automatic tracking, start passed: isFrozenTaskRow) that is still
  // running goes to the engine exactly like a pinned block: busy with the task buffer on both
  // sides, its full length counted toward the task below (so that time is not planned again),
  // and echoed in the result (apply skips the echo by row id, as for pinned rows).
  const pinnedBlocks: EngineScheduledBlock[] = blocks
    .filter((b) => (isPinnedRow(b) || isFrozenTaskRow(b, now, settings)) && b.endsAt.getTime() > now)
    .map(toScheduledBlock);

  // A habit occurrence that is running right now is frozen in place (see the begun-habit
  // handling below), so its remaining minutes are NOT free: without this, every replan
  // during the occurrence could drop a task straight on top of it. Pinned ones are
  // already busy via `pinnedBlocks`. These keep the TASK buffer on both sides, exactly what the
  // engine reserved around the occurrence while it was still planned (and what pinned and frozen
  // task pieces keep): without it the buffer was freed the moment the occurrence began, and the
  // task piece planned behind it moved up by one buffer — a calendar write on an idle poll. The
  // meeting buffer never applies: it is prep time around meetings, not padding for our own work.
  // `fixedEvents` are busy-only and never emitted as engine blocks, so nothing about the
  // apply/diff path changes: the row itself survives via the begun-habit sweep guard.
  const habitBufferMs = settings.taskBufferMs ?? 0;
  for (const b of blocks) {
    if (b.habitId == null) continue;
    const start = b.startsAt.getTime();
    const end = b.endsAt.getTime();
    if (!b.pinned && start <= now && end > now) {
      fixedEvents.push({ id: `habit-running:${b.id}`, start: start - habitBufferMs, end: end + habitBufferMs });
    }
    // Just ended (pinned or not, both tracking modes — a habit occurrence is frozen once begun in
    // either): its trailing buffer stays busy until `end + buffer`, like `task-tail:` below, so the
    // piece behind it does not creep forward when it ends.
    if (habitBufferMs > 0 && end <= now && now < end + habitBufferMs) {
      fixedEvents.push({ id: `habit-tail:${b.id}`, start: end, end: end + habitBufferMs });
    }
  }

  // Automatic tracking: a task piece that has just ended keeps its trailing task buffer busy
  // until `end + buffer`. While it ran it was busy with ±buffer (pinned or frozen), and the
  // pieces behind it were placed after that buffer; without this, a replan in the buffer window
  // would see the time as free and re-plan the next piece from `now`, so back-to-back pieces
  // crept forward by up to the buffer after every hand-over (and pushed each move to Google).
  // Stopped, completed or dragged (pinned) pieces too: the same hand-over, the same creep.
  // Manual tracking is left exactly as it was (there un-started pieces slide anyway).
  const tailMs = settings.taskBufferMs ?? 0;
  if (!settings.requireStartToTrack && tailMs > 0) {
    for (const b of blocks) {
      if (b.taskId == null || !(b.pinned || isFrozenTaskRow(b, now, settings))) continue;
      const end = b.endsAt.getTime();
      if (end <= now && now < end + tailMs) fixedEvents.push({ id: `task-tail:${b.id}`, start: end, end: end + tailMs });
    }
  }

  // A task is HELD while one of its Started blocks is running or still ahead (`endsAt > now`;
  // both tracking modes, pinned or not — the web's "running Started block" rule). Start can
  // shrink a block (a late Start pulls its start to round15(now)), and planning the freed
  // minutes at once would conjure a surprise tile at the press (Review 16c). So while held, the
  // engine gets no more than the task's pieces already planned ahead (see `plannedAhead` below):
  // nothing appears or disappears at the press. A held task whose remaining time exceeds what
  // is planned ahead gets that difference planned once the block is over: when no Started block
  // of it runs or lies ahead, its whole remaining time (duration − spent − pinned coverage) is
  // planned again, and reported as unscheduled when it does not fit.
  const heldTaskIds = new Set(
    [...blocks, ...startedBeyond]
      .filter((b) => b.startedAt != null && b.taskId != null && b.endsAt.getTime() > now)
      .map((b) => b.taskId as string),
  );

  // Pinned-block coverage (running frozen pieces included) reduces the work the engine must
  // (re)place. A frozen piece's full length counts while it runs and its finished length counts
  // as spent once it ends (`end > now` vs `end <= now`), so it is never counted twice.
  // A Started row beyond the horizon covers its length like a pinned block inside it (a Started
  // row counts as pinned whatever its flag: isPinnedRow, decision 2026-11-30). One rule for both:
  // coversTaskTime, which Stop's pause decision shares.
  const taskCoverageMs = new Map<string, number>();
  for (const b of [...blocks, ...startedBeyond]) {
    if (b.taskId != null && coversTaskTime(b, now, settings, horizonEnd.getTime())) {
      taskCoverageMs.set(b.taskId, (taskCoverageMs.get(b.taskId) ?? 0) + (b.endsAt.getTime() - b.startsAt.getTime()));
    }
  }

  // Stable keys: number a task's remaining pieces after the highest `task:<id>:<i>` key that a
  // frozen piece of it still holds. Without this the engine numbers the remainder from 0 again,
  // so as soon as a piece begins, the frozen piece gives its key up, the remainder is created
  // as a NEW row under it and the next piece's old row is swept: one Google insert and one
  // delete per piece. With it the next piece keeps matching its own row. In manual tracking the
  // frozen rows are the history kept from automatic tracking (none when requireStartSince is
  // null), so the first manual replan after the switch does not renumber over them either.
  const firstChunkIndex = new Map<string, number>();
  for (const b of blocks) {
    if (!isFrozenTaskRow(b, now, settings)) continue;
    const index = taskChunkIndex(b.engineKey, b.taskId!);
    if (index != null) firstChunkIndex.set(b.taskId!, Math.max(firstChunkIndex.get(b.taskId!) ?? 0, index + 1));
  }

  // The `task:<id>:<i>` indexes held by each task's Started rows (running, ahead or ended). The
  // task's pieces never take one of them (see the numbering below): a reissued key would be
  // released from a pinned Started row (a needless write and Google insert), and an UN-pinned
  // Started row that has ended (manual tracking: Unpin on its tile) would be MOVED to the new
  // piece's place, destroying the tracked time.
  const startedKeyIndexes = new Map<string, number[]>();
  for (const b of [...blocks, ...startedBeyond]) {
    if ((b.startedAt == null && !isHeldRow(b)) || b.taskId == null) continue; // held: see hold.ts
    const index = taskChunkIndex(b.engineKey, b.taskId);
    if (index != null) startedKeyIndexes.set(b.taskId, [...(startedKeyIndexes.get(b.taskId) ?? []), index]);
  }

  // With fill short gaps on, the keys of the task's PINNED never-Started rows (a dragged piece) are
  // skipped too: otherwise the engine reissues the dragged piece's key, releasing it from the
  // pinned row and creating a new row for it (a Google insert, and a delete for the piece at the
  // top of the old numbering). Off, nothing changes here.
  const pinnedKeyIndexes = new Map<string, number[]>();
  if (settings.fillShortGaps) {
    for (const b of blocks) {
      if (!b.pinned || b.startedAt != null || b.taskId == null) continue;
      const index = taskChunkIndex(b.engineKey, b.taskId);
      if (index != null) pinnedKeyIndexes.set(b.taskId, [...(pinnedKeyIndexes.get(b.taskId) ?? []), index]);
    }
  }

  // What a held task already has planned ahead: its un-pinned, never-Started rows that have not
  // ended and are not frozen. In automatic tracking a begun row is frozen and already counts as
  // coverage, so only rows still to come are here; in manual tracking an un-started row slides
  // even once begun, so it counts until it ends.
  const plannedAheadMs = (taskId: string) => blocks
    .filter((b) => b.taskId === taskId && !b.pinned && b.startedAt == null && b.endsAt.getTime() > now
      && !isFrozenTaskRow(b, now, settings))
    .reduce((sum, b) => sum + (b.endsAt.getTime() - b.startsAt.getTime()), 0);

  // The horizon's partial last day opens only once every active habit's last tier before the whole
  // day is fully inside the horizon (habit-expansion.ts, horizonEdgeDay and below). While it is
  // closed, tasks keep off it too (those due on it excepted), so that when it opens the habits and
  // the task pieces are placed there together, once — a habit landing on pieces already planned
  // there would push them along.
  // A weekly target stored above MAX_HABIT_PER_PERIOD plans as that (the row keeps its value): every
  // read below — the engine's perPeriod, the shortfall and each week's need — sees the clamped one.
  const allHabits = (await repos.habits.listByUser(userId)).map((h) => ({ ...h, perPeriod: planningPerPeriod(h.perPeriod) }));
  // "Not here" (2026-12-01): a task's pieces never overlap a range removed with × again (other work
  // may use it); a habit skips the eligible day such an occurrence was on.
  const notHere = repos.notHere ? await repos.notHere.listLive(userId, new Date(now)) : [];
  const notHereFor = (key: 'taskId' | 'habitId', id: string) => notHere.filter((m) => m[key] === id);
  // The key indexes of a task's removed pieces: reserved, so no other piece is renumbered into one.
  const notHereKeyIndexes = (taskId: string) => notHereFor('taskId', taskId)
    .map((m) => taskChunkIndex(m.engineKey, taskId)).filter((i): i is number => i != null);
  // A HELD task plans no more than its pieces planned ahead (see heldTaskIds), so a piece removed
  // with × would otherwise wait for the hold to end. Its length stays in the budget until the time
  // has been planned again: a marker counts while it is still ahead and no row of the task was
  // created or changed at or after it. The replan that re-places the time writes that row: a new
  // piece, or an existing one moved or grown to take the hour (Fill short gaps can merge it into
  // the next piece; counting only new rows then counted the hour twice, 2026-12-05). Two quick ×
  // count both; × on the replacement counts only the newer marker. Bounded by `remaining`.
  const notHereBudgetMs = (taskId: string) => {
    const newestRow = Math.max(-Infinity, ...[...blocks, ...startedBeyond]
      .filter((b) => b.taskId === taskId).map((b) => Math.max(b.createdAt.getTime(), b.updatedAt.getTime())));
    return notHereFor('taskId', taskId)
      .filter((m) => m.endsAt.getTime() > now && m.createdAt.getTime() > newestRow)
      .reduce((sum, m) => sum + (m.endsAt.getTime() - m.startsAt.getTime()), 0);
  };
  const edge = horizonEdgeDay(timezone, horizonEnd.getTime());
  const edgeUsualStart = edge ? workDays.find((d) => d.start === edge.start)?.usualStart : undefined;
  const edgeClosed = edge != null && allHabits.some((h) =>
    h.status === 'active'
    && (edgeTierEnd(expandHabit(h, timezone, now, horizonDays), h, edge, envelopePastHorizon, edgeUsualStart) ?? -Infinity) > horizonEnd.getTime());

  const allTasks = await repos.tasks.listByUser(userId);
  const tasks: FlexibleTask[] = [];
  const edgeUnclippedWindows: Record<string, Interval[]> = {};
  const undatedTaskIds: string[] = [];
  for (const t of allTasks) {
    if (!SCHEDULABLE_TASK_STATUSES.includes(t.status)) continue;
    // An undated task's engine deadline is the horizon end, a placement bound only: it is marked so
    // it sorts after the dated ones at equal priority and order (FlexibleTask.undated).
    // Chunk sizes that would cut the task into more than MAX_TASK_PIECES pieces (a row saved before the
    // limit) plan as the clamped ones (`planningChunks`); the row keeps its values.
    const flexible = {
      ...toFlexibleTask(t, horizonEnd.getTime()), ...planningChunks(t.durationMs, t.minChunkMs, t.maxChunkMs),
      ...(t.dueBy == null ? { undated: true } : {}),
    };
    const spent = computeSpentMs(t.id, blocks, settings.requireStartToTrack, now);
    let remaining = flexible.durationMs - (taskCoverageMs.get(t.id) ?? 0) - spent;
    // Held: keep what is planned, add nothing (see heldTaskIds).
    if (heldTaskIds.has(t.id)) remaining = Math.min(remaining, plannedAheadMs(t.id) + notHereBudgetMs(t.id));
    // Whole seconds, like the engine's pieces (splitDuration): rows planned before 2026-12-24 can end on
    // a fraction of one, which would otherwise come back in every piece planned after them. Rounded down,
    // so a rest under a second is done, not one more piece.
    remaining = Math.floor(remaining / 1_000) * 1_000;
    if (remaining <= 0) continue;
    // Listed only once the task is known to reach the engine: one fully covered by pinned
    // blocks never gets there, so it has nothing to be filtered out of downstream.
    if (t.dueBy == null) undatedTaskIds.push(t.id);
    const resolvedId =
      t.categoryId && expandedByCategoryId.has(t.categoryId) ? t.categoryId : defaultCategoryId;
    let allowedWindows = resolvedId ? expandedByCategoryId.get(resolvedId)! : workingWindows;
    const cuts = notHereFor('taskId', t.id); // a past range cuts nothing: the windows start at now
    if (cuts.length > 0) allowedWindows = withoutRanges(allowedWindows, cuts.map((m) => ({ start: m.startsAt.getTime(), end: m.endsAt.getTime() })));
    // Clip windows to [notBefore, horizonEnd]: the engine has no notBefore field;
    // window confinement in assemble is the sole enforcement of "schedule after".
    if (t.notBefore) {
      allowedWindows = intersectIntervals(allowedWindows, [{ start: t.notBefore.getTime(), end: horizonEnd.getTime() }]);
    }
    // Pause after Stop (2026-12-05): no new piece of a task the user just stopped before its stored
    // `pausedUntil`. A fixed instant, so every replan in the pause clips the same way (no churn),
    // and one already past clips nothing (the windows start at now). Pinned and Started rows are
    // not windows-bound, so the user's own blocks are unaffected.
    if (t.pausedUntil && t.pausedUntil.getTime() > now) {
      allowedWindows = intersectIntervals(allowedWindows, [{ start: t.pausedUntil.getTime(), end: horizonEnd.getTime() }]);
    }
    // Kept off the closed partial last day — unless the task is due on it, or already has a piece
    // there (planned there earlier, e.g. by the dated fallback in computeDesiredSchedule: keeping
    // it is what stops the plan flipping between the two from one poll to the next).
    const onEdge = (b: { taskId: string | null; startsAt: Date }) => edge != null && b.taskId === t.id
      && b.startsAt.getTime() >= edge.start && b.startsAt.getTime() < edge.end;
    if (edge && edgeClosed && (t.dueBy == null || t.dueBy.getTime() >= edge.end) && !blocks.some(onEdge)) {
      const clipped = intersectIntervals(allowedWindows, [{ start: now, end: edge.start }]);
      if (clipped.length !== allowedWindows.length || clipped.some((w, k) => w.end !== allowedWindows[k]!.end)) {
        edgeUnclippedWindows[t.id] = allowedWindows;
      }
      allowedWindows = clipped;
    }
    let first = firstChunkIndex.get(t.id) ?? 0;
    const held = startedKeyIndexes.get(t.id) ?? [];
    if (settings.fillShortGaps) {
      // Filling short gaps can place MORE pieces than ceil(remaining / maxChunk) (up to
      // floor(remaining / minChunk)), so the range check below would no longer bound them. Instead
      // the engine numbers the pieces from `first` and skips every key a Started or pinned row holds:
      // no key is ever reissued, whatever the piece count, and Starting (or dragging) a later piece
      // renumbers nothing.
      const skip = [...held, ...(pinnedKeyIndexes.get(t.id) ?? []), ...notHereKeyIndexes(t.id)].filter((i) => i >= first);
      tasks.push({
        ...flexible, durationMs: remaining, allowedWindows,
        ...(first ? { firstChunkIndex: first } : {}),
        ...(skip.length > 0 ? { skipChunkIndexes: skip } : {}),
      });
      continue;
    }
    // Number the pieces past every key a Started row of the task holds — but only when they
    // would otherwise take one: at most ceil(remaining / maxChunk) pieces are placed (the split
    // never makes more), numbered from `first`. A Started LATER piece (its key above that range)
    // then leaves the earlier pieces' numbering, and so their rows and events, alone.
    const pieces = Math.max(1, Math.ceil(remaining / flexible.maxChunkMs));
    if (held.some((i) => i >= first && i < first + pieces)) first = Math.max(...held) + 1;
    // A "not here" piece's key stays reserved: the engine skips it, so the task's other pieces keep
    // their keys (rows and events) instead of being renumbered into it. Absent without markers.
    const notHereSkip = notHereKeyIndexes(t.id).filter((i) => i >= first);
    tasks.push({
      ...flexible, durationMs: remaining, allowedWindows, ...(first ? { firstChunkIndex: first } : {}),
      ...(notHereSkip.length > 0 ? { skipChunkIndexes: notHereSkip } : {}),
    });
  }

  const habits: EngineHabit[] = [];
  const edgeHeldBack: Record<string, { periodIndex: number; tight: boolean }> = {};
  for (const h of allHabits) {
    if (h.status !== 'active') continue;
    // Feed the habit's current auto placements back in so a replan keeps the ones the
    // user has already seen (sorted: the engine's slot selection is array-order dependent).
    const existingSlots: Interval[] = blocks
      .filter((b) => b.habitId === h.id && !b.pinned && b.startedAt == null && b.startsAt.getTime() >= now)
      .map((b) => ({ start: b.startsAt.getTime(), end: b.endsAt.getTime() }))
      .sort((a, b) => a.start - b.start);
    let engineHabit = expandHabit(h, timezone, now, horizonDays, existingSlots);
    // Never close the day for a habit that already has an occurrence on it (the day re-closes when
    // a habit with a later window is added or edited): taking its window away would delete that
    // occurrence now and re-create it once the day opens again.
    // Only a row that still sits inside the habit's CURRENT preferred window counts: after the
    // window was edited, a stale slot would otherwise be re-placed through the working hours first
    // and moved again once the new window is inside.
    const preferredOnEdge = edge != null && h.preferredStartMinute != null && h.preferredEndMinute != null
      ? { start: atMinuteOfDay(edge.day, h.preferredStartMinute), end: atMinuteOfDay(edge.day, h.preferredEndMinute) }
      : null;
    const hasRowOnEdge = edge != null && blocks.some((b) => b.habitId === h.id
      && b.startsAt.getTime() >= edge.start && b.startsAt.getTime() < edge.end
      && (preferredOnEdge == null || preferredOnEdge.end <= preferredOnEdge.start
        || (b.startsAt.getTime() >= preferredOnEdge.start && b.endsAt.getTime() <= preferredOnEdge.end)));
    const eligibleOnEdge = edge != null && engineHabit.allowedWindows.some((w) => w.start === edge.start);
    // Held back on an OPEN last day too (2026-12-07): its after-work time is still partly outside the
    // horizon, so the fallback does not place there before work (afterWork); an occurrence that
    // fits nowhere else on it waits, unreported (compute.ts withoutEdgeHeldMisses).
    const heldBack = edge != null && !hasRowOnEdge && eligibleOnEdge
      && !notHereFor('habitId', h.id).some((m) => m.startsAt.getTime() >= edge.start && m.startsAt.getTime() < edge.end);
    if (edge && edgeClosed && !hasRowOnEdge) engineHabit = withoutEdgeDay(engineHabit, edge);
    for (const m of notHereFor('habitId', h.id)) engineHabit = withoutDayOf(engineHabit, m.startsAt.getTime());

    // An occurrence whose start has passed is history — missed or done, the app has no
    // habit-completion concept — so its day is retired instead of being re-planned at
    // `now` over and over (the block itself stays put; apply's sweep never deletes it).
    // No timezone reasoning is needed here: `expandHabit` only emits allowed windows for
    // days from today onward, so a start from a fully-past day matches no window and the
    // engine's day consumption is a silent no-op. Passing all of them is therefore safe.
    // Pinned rows are included: `pinnedBlocks` (and with it `pinnedForHabit` below) drops
    // anything that ended before `now`, so a pinned occurrence that has finished would
    // otherwise free its day up again and let a second one be booked on top of it.
    // Overlap with `pinnedForHabit` is fine — consuming a day twice is idempotent.
    const begunForHabit = blocks
      .filter((b) => b.habitId === h.id && b.startsAt.getTime() <= now)
      .map((b) => b.startsAt.getTime());

    const pinnedForHabit = pinnedBlocks.filter((b) => b.sourceType === 'habit' && b.sourceId === h.id);
    // What a period already holds, subtracted from `perPeriod` (owner decision 2026-11-30, "It
    // counts"): every occurrence of this week that has already HAPPENED — begun, running or ended,
    // pinned or not; the app has no "done" state, so a skipped one counts too and is not made up
    // later in the week — plus the pinned ones still ahead. Begun ones are counted from the row
    // (habit rows are never swept, not even by the manual-mode discard), from the start of the
    // week `now` is in, which began before `now`; a pinned one is counted once: as happened once
    // its start has come, else as pinned ahead. A deleted past row no longer counts.
    const weekStart = currentWeekStart(now, timezone);
    const happenedThisWeek = begunForHabit.filter((t) => t >= weekStart).length;
    const occurrences = engineHabit.periods.map(
      (p, i) => pinnedForHabit.filter((b) => b.start >= p.start && b.start < p.end && b.start > now).length
        + (i === 0 ? happenedThisWeek : 0),
    );
    // Pinned and begun occupy their day, so an auto occurrence never doubles up on it.
    const consumed = [...pinnedForHabit.map((b) => b.start), ...begunForHabit];
    if (consumed.length > 0) {
      engineHabit.consumedSlotTimes = consumed.sort((a, b) => a - b);
    }

    // Ask each period only for as many occurrences as it can actually hold. `expandHabit`
    // clips the first and last week to the horizon, so a full `perPeriod` there would count
    // occurrences for days that already elapsed (or lie past the horizon) as missed and warn
    // the user about something they cannot act on. The engine caps a habit at one occurrence
    // per allowed-window day, so this only drops attempts that were bound to fail: the blocks
    // it places are unchanged. Windows are day-granular and emitted only for eligible days
    // from today onward, so counting the ones this period overlaps — minus the days a pinned
    // or begun occurrence already took — is exactly the period's capacity.
    // `occurrences` (above) is what the period already holds: happened this week, or pinned ahead.
    // Proration must only silence what CLIPPING removed. A `perPeriod` larger than the
    // habit's own weekly eligible-day count is a misconfiguration the user CAN fix (add
    // eligible days, or ask for fewer), so that shortfall is added back to the capacity
    // and keeps warning — including the `eligibleDays: []` case, where capacity is 0 and
    // the shortfall alone carries the full target.
    const dayWindows = engineHabit.allowedWindows;
    const ineligibilityShortfall = Math.max(0, h.perPeriod - new Set(h.eligibleDays).size);
    engineHabit.periodTargets = engineHabit.periods.map((p, i) => {
      // A day counts as room only when at least one occurrence still fits in what is left of it
      // inside the period (today's last minutes, late in the evening, do not).
      const capacity = dayWindows.filter(
        (w) =>
          Math.min(w.end, p.end) - Math.max(w.start, p.start) >= h.chunkMs &&
          !consumed.some((t) => t >= w.start && t < w.end),
      ).length;
      const needed = h.perPeriod - occurrences[i]!;
      // `tight`: the week needs exactly the days it has left before the closed last day, so every
      // one of them gets an occurrence — possibly in a worse slot than the closed day could offer
      // (computeDesiredSchedule's tight-week reserve, habit-polish §1).
      if (heldBack && edge!.start >= p.start && edge!.start < p.end) {
        edgeHeldBack[h.id] = { periodIndex: i, tight: edgeClosed && needed >= 1 && needed === capacity };
      }
      return Math.max(0, Math.min(needed, capacity + ineligibilityShortfall));
    });
    habits.push(engineHabit);
  }

  return {
    workingWindows: envelope,
    // Full planning envelope: habits may roam the whole day (they carry eligible-day
    // allowedWindows), while tasks stay clipped to `envelope` inside the engine.
    horizon: { start: now, end: horizonEnd.getTime() },
    fixedEvents,
    pinnedBlocks,
    tasks,
    habits,
    blockBufferMs: settings.taskBufferMs ?? 0,
    workDays,
    // Fill short gaps (Settings). The gap that starts now takes full pieces only in manual
    // tracking: there an un-started piece is never frozen, so a shortened one would shrink with
    // every replan; in automatic tracking a piece placed there begins within 5 minutes and is then
    // frozen. Absent when off, so the engine input is exactly as before.
    ...(settings.fillShortGaps ? { fillShortGaps: true, protectNowGap: settings.requireStartToTrack } : {}),
    undatedTaskIds,
    timezoneFallbackFrom: zoneValid ? null : settings.timezone,
    ...(Object.keys(edgeUnclippedWindows).length > 0 ? { edgeUnclippedWindows } : {}),
    ...(Object.keys(edgeHeldBack).length > 0 ? { edgeHeldBack } : {}),
  };
}

/** `windows` with every range in `cuts` taken out (touching edges stay: [a, b) ranges). */
function withoutRanges(windows: Interval[], cuts: Interval[]): Interval[] {
  const merged = mergeIntervals(cuts);
  const out: Interval[] = [];
  for (const w of windows) {
    let start = w.start;
    for (const c of merged) {
      if (c.end <= start || c.start >= w.end) continue;
      if (c.start > start) out.push({ start, end: c.start });
      start = Math.max(start, c.end);
    }
    if (start < w.end) out.push({ start, end: w.end });
  }
  return out;
}

/**
 * The habit without the eligible day containing `time` (a "not here" occurrence): its allowed
 * window for that day and the preferred windows inside it. Allowed windows are day-granular
 * (expandHabit), so the window containing `time` is that whole day; none matches for a past day.
 */
function withoutDayOf<H extends EngineHabit>(engineHabit: H, time: number): H {
  const day = engineHabit.allowedWindows?.find((w) => w.start <= time && time < w.end);
  if (!day) return engineHabit;
  const trimmed: H = { ...engineHabit, allowedWindows: engineHabit.allowedWindows!.filter((w) => w !== day) };
  if (engineHabit.preferredWindows) {
    const preferred = engineHabit.preferredWindows.filter((w) => w.end <= day.start || w.start >= day.end);
    if (preferred.length > 0) trimmed.preferredWindows = preferred;
    else delete trimmed.preferredWindows;
  }
  return trimmed;
}
