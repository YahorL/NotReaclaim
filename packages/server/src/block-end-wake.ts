import type { ScheduledBlock } from '@notreclaim/db';
import type { ReconcileResult } from '@notreclaim/google';
import { dataChanged, type EventBus } from './events.js';
import { replanAfterMutation } from './replan.js';

/**
 * Re-plan a user by itself when one of their running (or ahead) Started task blocks ends.
 *
 * While a Started block runs or lies ahead, its task is held: the replan plans no more of it than
 * is already planned ahead (core assemble.ts). Once the block is over, the task's remaining time
 * must be planned again — but nothing else re-plans at that moment: only edits, POST
 * /schedule/replan and the Google poller (connected users only) do. A user without Google would
 * otherwise not see the rest until their next edit.
 *
 * Driven by data, not by routes: after EVERY replan of a user (any entry point: routes, the
 * poller, this wake-up itself), the user's rows are read and one timer is set for the earliest
 * `endsAt > now` among their Started task blocks, replacing any pending one. So Start, Stop (its
 * end rounded up to 15 minutes ahead), drags, resizes and deletes re-arm it without knowing about
 * it. DELETE /schedule/:id of a Started block replans too (it releases the task at once); the
 * deletes that do not replan never remove a Started block, so they cannot leave a stale timer.
 *
 * Not covered: timers live in this process. Boot arms the users with such a block (server.ts);
 * with several server processes each would fire its own (the replan queue and user lock already
 * assume a single process).
 */

/** setTimeout's largest delay (ms); Node fires a longer one at once. Longer waits are re-armed. */
export const MAX_TIMER_MS = 2_147_483_647;

/**
 * Fire this long after the end. The hold test is `endsAt > now`, so any replan clocked at or after
 * the end already releases the task (pinned by core tests); the margin only absorbs timer jitter.
 */
export const WAKE_SLACK_MS = 1_000;

/** Upper bound for "every row ahead": a plain ISO year the database stores as is. */
const END_OF_TIME = new Date('9999-12-31T23:59:59.999Z');

export interface TimerApi {
  set: (fn: () => void, ms: number) => unknown;
  clear: (handle: unknown) => void;
}

type WakeRow = Pick<ScheduledBlock, 'taskId' | 'startedAt' | 'endsAt'>;

/** The earliest end after `now` among Started task blocks, or null. */
export function nextStartedEndAfter(rows: readonly WakeRow[], now: number): number | null {
  let next: number | null = null;
  for (const r of rows) {
    if (r.taskId == null || r.startedAt == null) continue;
    const end = r.endsAt.getTime();
    if (end > now && (next == null || end < next)) next = end;
  }
  return next;
}

export interface BlockEndWakeDeps {
  /** The user's rows overlapping [from, to) — scheduledBlocks.listByUserInRange. */
  listBlocks: (userId: string, from: Date, to: Date) => Promise<readonly WakeRow[]>;
  /** What to do when a block has ended: re-plan the user. */
  fire: (userId: string) => void | Promise<void>;
  now: () => number;
  /** Injected in tests; defaults to setTimeout/clearTimeout with unref'd timers. */
  timers?: TimerApi;
  log?: (err: unknown) => void;
}

const realTimers: TimerApi = {
  set: (fn, ms) => {
    const t = setTimeout(fn, ms);
    t.unref?.(); // a pending wake-up never keeps the process alive
    return t;
  },
  clear: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

export function createBlockEndWake(deps: BlockEndWakeDeps) {
  const timers = deps.timers ?? realTimers;
  const pending = new Map<string, unknown>();
  // Per-user count of arm calls: only the latest may set or cancel the timer, so an older arm
  // whose read resolves after a newer one's never overrides it with stale rows.
  const generation = new Map<string, number>();
  let stopped = false;

  const cancel = (userId: string) => {
    if (!pending.has(userId)) return;
    timers.clear(pending.get(userId));
    pending.delete(userId);
  };

  /** One timer for `userId`, waking at `wakeAt`; a delay past the setTimeout limit is re-armed in steps. */
  const schedule = (userId: string, wakeAt: number) => {
    cancel(userId);
    if (stopped) return;
    const delay = Math.min(Math.max(0, wakeAt - deps.now()), MAX_TIMER_MS);
    const handle = timers.set(() => {
      if (pending.get(userId) !== handle) return; // replaced meanwhile
      pending.delete(userId);
      if (deps.now() < wakeAt) {
        schedule(userId, wakeAt); // a capped step: not yet
        return;
      }
      try {
        void Promise.resolve(deps.fire(userId)).catch((err) => deps.log?.(err));
      } catch (err) {
        deps.log?.(err);
      }
    }, delay);
    pending.set(userId, handle);
  };

  /**
   * Arm (or re-arm, or cancel) the user's wake-up from the rows as they are now, for the earliest
   * Started block ending after `now` — the clock of the replan that just ran, so a block it saw
   * running still wakes it even if it ended while that replan was in flight, and a block that had
   * ended by then never arms again (no spinning at the same instant). Never throws.
   */
  const arm = async (userId: string, now: number): Promise<void> => {
    const mine = (generation.get(userId) ?? 0) + 1;
    generation.set(userId, mine);
    try {
      const rows = await deps.listBlocks(userId, new Date(now), END_OF_TIME);
      if (generation.get(userId) !== mine) return; // a newer arm has (or will have) decided
      const end = nextStartedEndAfter(rows, now);
      if (end == null) cancel(userId);
      else schedule(userId, end + WAKE_SLACK_MS);
    } catch (err) {
      deps.log?.(err);
    }
  };

  /** Clear every pending wake-up; later arms do nothing (shutdown). */
  const stop = () => {
    stopped = true;
    for (const userId of [...pending.keys()]) cancel(userId);
  };

  return { arm, stop };
}

export type Replan = (userId: string, now: number) => Promise<ReconcileResult>;

/**
 * Wrap the ONE replan entry point (server.ts: makeReplan's per-user serialised replan) so every
 * run of it — success or failure — re-arms that user's wake-up, and the wake-up itself re-plans
 * through the wrapped replan and announces `schedule.updated` like an edit does. Routes and the
 * poller must be given the returned `replan`.
 */
export function withBlockEndWake(
  inner: Replan,
  deps: Omit<BlockEndWakeDeps, 'fire'> & { bus: EventBus },
): { replan: Replan; wake: ReturnType<typeof createBlockEndWake> } {
  const replan: Replan = async (userId, now) => {
    try {
      return await inner(userId, now);
    } finally {
      void wake.arm(userId, now);
    }
  };
  const wake = createBlockEndWake({
    ...deps,
    // A Started block just ended, so the task's spent/left moved too (GET /tasks spentMs): tell
    // clients after the replan — also when it failed (replanAfterMutation logs it), the block ended.
    fire: async (userId) => {
      await replanAfterMutation({ replan, bus: deps.bus, now: deps.now, log: deps.log }, userId);
      deps.bus.emit(dataChanged(userId, 'tasks'));
    },
  });
  return { replan, wake };
}

/** One row of the boot query: a task block's owner and the fields the wake-up reads. */
export type BootRow = WakeRow & { userId: string };

/**
 * Timers do not survive a restart: arm every user who has a Started task block still running or
 * ahead at `now`, once each. `listStarted` is the boot query (server.ts: Started task blocks
 * ending after now, across users); the rows are filtered again here, so the rule lives in one
 * place. Best effort: a failing query or arm is logged and never rejects.
 */
export async function armAtBoot(opts: {
  listStarted: (now: number) => Promise<readonly BootRow[]>;
  wake: Pick<ReturnType<typeof createBlockEndWake>, 'arm'>;
  now: number;
  log?: (err: unknown) => void;
}): Promise<void> {
  try {
    const rows = await opts.listStarted(opts.now);
    const users = [...new Set(rows.filter((r) => nextStartedEndAfter([r], opts.now) != null).map((r) => r.userId))];
    for (const userId of users) await opts.wake.arm(userId, opts.now);
  } catch (err) {
    opts.log?.(err);
  }
}
