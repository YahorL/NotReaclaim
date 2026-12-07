import type { Task } from '../../api/types';
import { relativeDayTimeLabel } from '../priorities/priorityBucket';

/**
 * When the task's pause after Stop ends, or null when it is not paused: none, already over, or the
 * task is no longer in the plan (completed, backlog, archived — leaving the plan ends the pause).
 */
export function pausedUntilMs(task: Pick<Task, 'pausedUntil'> & Partial<Pick<Task, 'status'>>, nowMs: number): number | null {
  if (!task.pausedUntil) return null;
  if (task.status !== undefined && task.status !== 'pending' && task.status !== 'scheduled') return null;
  const ms = Date.parse(task.pausedUntil);
  return Number.isFinite(ms) && ms > nowMs ? ms : null;
}

/** The soonest pause end still ahead among `tasks`: when a "Paused until" line must leave. */
export function nextPauseEndMs(tasks: ReadonlyArray<Pick<Task, 'pausedUntil'> & Partial<Pick<Task, 'status'>>>, nowMs: number): number | null {
  let next: number | null = null;
  for (const t of tasks) {
    const ms = pausedUntilMs(t, nowMs);
    if (ms != null && (next === null || ms < next)) next = ms;
  }
  return next;
}

/** "9:45 AM" (today) or "Tomorrow 12:10 AM", in the settings zone. */
function pauseEndLabel(ms: number, nowMs: number, zone: string): string {
  return relativeDayTimeLabel(ms, nowMs, zone).replace(/^Today /, '');
}

/** "Paused until 9:45 AM" (today) or "Paused until Tomorrow 12:10 AM", in the settings zone. */
export function pausedUntilLabel(ms: number, nowMs: number, zone: string): string {
  return `Paused until ${pauseEndLabel(ms, nowMs, zone)}`;
}

/** The toast after a Stop that paused its task, with the pause end the server set. */
export function pausedToastText(title: string, ms: number, nowMs: number, zone: string): string {
  return `"${title}" paused until ${pauseEndLabel(ms, nowMs, zone)}`;
}
