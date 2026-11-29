import type { ReconcileResult, SyncResult } from '@notreclaim/google';
import type { EventBus } from './events.js';

export interface ReplanDeps {
  replan: (userId: string, now: number) => Promise<ReconcileResult>;
  bus: EventBus;
  now: () => number;
  log?: (err: unknown) => void;
}

export interface PollDeps extends ReplanDeps {
  sync: (userId: string, now: number) => Promise<SyncResult>;
  /** The inbound sync worked: Google answers (server.ts clears the user's back-off). */
  onSyncOk?: (userId: string) => void;
  /** The inbound sync failed; default: logged. The replan runs either way. */
  onSyncFailed?: (userId: string, err: unknown) => void;
}

/** Local-mutation path: re-plan via the injected `replan` (Google reconcile when connected, else a local plan — see replan-router) and announce the new schedule. Errors are swallowed because the originating HTTP mutation has already succeeded. */
export async function replanAfterMutation(deps: ReplanDeps, userId: string): Promise<void> {
  try {
    const counts = await deps.replan(userId, deps.now());
    deps.bus.emit({ type: 'schedule.updated', userId, counts });
  } catch (err) {
    deps.log?.(err);
  }
}

/**
 * Timer path: pull external calendar changes (inbound sync), then re-plan. A failed sync no longer
 * stops the replan (owner decision 2026-11-28: plan while Google is unreachable): it is handed to
 * `onSyncFailed` (default: logged) and the replan runs anyway — announced as schedule.updated, with
 * no sync.completed. The sync is also the poll's probe: one that works says Google answers
 * (`onSyncOk`). Replan errors still propagate to runPollCycle for per-user isolation.
 */
export async function pollAndReplan(deps: PollDeps, userId: string): Promise<void> {
  let sync: SyncResult | null = null;
  try {
    sync = await deps.sync(userId, deps.now());
  } catch (err) {
    if (deps.onSyncFailed) deps.onSyncFailed(userId, err);
    else deps.log?.(err);
  }
  if (sync) deps.onSyncOk?.(userId);
  const counts = await deps.replan(userId, deps.now());
  if (sync) deps.bus.emit({ type: 'sync.completed', userId, sync, counts });
  deps.bus.emit({ type: 'schedule.updated', userId, counts });
}
