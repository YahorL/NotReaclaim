import { useQueryClient } from '@tanstack/react-query';
import { queryKeys, useResumeTaskMutation, useStopBlockMutation } from '../../api/queries';
import type { ScheduledBlock, Task } from '../../api/types';
import { useTimezone } from '../settings/useTimezone';
import { pausedToastText } from '../tasks/pause';
import { WARNING_TOAST_MS } from './PlannerWriteFeedback';
import { useToast } from './ToastProvider';

/** How long the "paused" toast stays: long enough to reach its Resume button (it holds while hovered or focused). */
export const STOP_TOAST_MS = 8000;
/** A Resume pressed in the toast that did not land. */
export const RESUME_FAILED_TEXT = "Couldn't resume the task. Try Resume on its card.";

/**
 * Stop, as every Stop control sends it (top bar, mobile bar, Next-up card, block detail card): the
 * same Stop mutation, then — only when the server says this Stop paused the task
 * (`taskPausedUntil`) — a toast saying until when, in the settings zone, with **Resume now**
 * (PATCH /tasks/:id { pausedUntil: null }). A Stop that paused nothing (it did not shorten the
 * block, or the task has nothing left) shows no toast. A failed Stop says why through the shell's
 * planner-write feedback, as before. `now` is the caller's clock (the toast's "Today" or not).
 */
export function useStopAndPause(now: () => number = Date.now) {
  const qc = useQueryClient();
  const stopBlock = useStopBlockMutation();
  const resume = useResumeTaskMutation();
  const zone = useTimezone();
  const toast = useToast();
  // The task's own title: a planner tile may carry a "Task: Subtask" label, but the whole task waits.
  const taskTitle = (taskId: string, fallback: string) => {
    for (const [, data] of qc.getQueriesData<unknown>({ queryKey: queryKeys.tasksRoot })) {
      const found = Array.isArray(data) ? (data as Task[]).find((t) => t.id === taskId) : undefined;
      if (found) return found.title;
    }
    return fallback;
  };
  return (block: Pick<ScheduledBlock, 'id' | 'taskId' | 'title'>) => stopBlock.mutate(block.id, {
    onSuccess: (data) => {
      const { taskId } = block;
      const until = data && typeof data === 'object' ? Date.parse(data.taskPausedUntil ?? '') : NaN;
      if (taskId == null || !Number.isFinite(until)) return;
      toast.show(pausedToastText(taskTitle(taskId, block.title), until, now(), zone), {
        durationMs: STOP_TOAST_MS,
        action: {
          label: 'Resume now',
          onClick: () => resume.mutate(taskId, {
            onError: () => toast.show(RESUME_FAILED_TEXT, { icon: 'warning', durationMs: WARNING_TOAST_MS }),
          }),
        },
      });
    },
  });
}
