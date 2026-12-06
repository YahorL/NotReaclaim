import type { Task } from '../../api/types';
import { relativeDayTimeLabel } from '../priorities/priorityBucket';

/** How long the rest of a task waits after Stop (the server's STOP_PAUSE_MS): the toast's wording. */
export const STOP_PAUSE_MINUTES = 30;

/** When the task's pause after Stop ends, or null when it is not paused (none, or already over). */
export function pausedUntilMs(task: Pick<Task, 'pausedUntil'>, nowMs: number): number | null {
  if (!task.pausedUntil) return null;
  const ms = Date.parse(task.pausedUntil);
  return Number.isFinite(ms) && ms > nowMs ? ms : null;
}

/** "Paused until 9:45 AM" (today) or "Paused until Tomorrow 12:10 AM", in the settings zone. */
export function pausedUntilLabel(ms: number, nowMs: number, zone: string): string {
  return `Paused until ${relativeDayTimeLabel(ms, nowMs, zone).replace(/^Today /, '')}`;
}
