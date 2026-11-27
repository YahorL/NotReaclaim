import type { ReconcileResult } from '@notreclaim/google';
import type { AppDeps } from '../../src/app.js';
import { createUserLock, type WithUserLock } from '../../src/user-lock.js';

const ZERO: ReconcileResult = { created: 0, updated: 0, deleted: 0, pinned: 0, removed: 0, pinnedSynced: 0, pinnedFailed: 0 };

/**
 * A real per-user lock plus a replan that records how many users hold (or wait for) that lock
 * at the moment the replan starts. Pass both to `buildTestApp({ withUserLock, replan })`.
 *
 * The lock rule (never replan while holding the lock — it is not re-entrant) is asserted, after
 * awaiting the write's `replan`, with an exact check: `expect(probe.heldAtReplan).toEqual([0])`.
 * Never `.every((n) => n === 0)`: it is true for an empty array, so it passes when the replan
 * never ran.
 */
export function lockProbe(): {
  withUserLock: WithUserLock & { held(): number };
  replan: AppDeps['replan'];
  heldAtReplan: number[];
} {
  const withUserLock = createUserLock();
  const heldAtReplan: number[] = [];
  const replan: AppDeps['replan'] = async () => {
    heldAtReplan.push(withUserLock.held()); // first, before any await
    return { ...ZERO };
  };
  return { withUserLock, replan, heldAtReplan };
}
