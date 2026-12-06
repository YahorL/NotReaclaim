import { useStopBlockMutation, useUpdateTaskMutation } from '../../api/queries';
import type { ScheduledBlock } from '../../api/types';
import { STOP_PAUSE_MINUTES } from '../tasks/pause';
import { WARNING_TOAST_MS } from './PlannerWriteFeedback';
import { useToast } from './ToastProvider';

/** How long the "paused" toast stays: long enough to reach its Resume button. */
export const STOP_TOAST_MS = 8000;
/** A Resume pressed in the toast that did not land. */
export const RESUME_FAILED_TEXT = "Couldn't resume the task. Try Resume on its card.";

/** The toast after Stop (pause after Stop, 2026-12-05). */
export function pausedToastText(title: string): string {
  return `"${title}" paused for ${STOP_PAUSE_MINUTES} min`;
}

/**
 * Stop, as every Stop control sends it (top bar, mobile bar, Next-up card, block detail card): the
 * same Stop mutation, then — once the server has stopped the block and paused its task — a toast
 * saying so, with **Resume now** (PATCH /tasks/:id { pausedUntil: null }). A failed Stop says why
 * through the shell's planner-write feedback, as before.
 */
export function useStopAndPause() {
  const stopBlock = useStopBlockMutation();
  const updateTask = useUpdateTaskMutation();
  const toast = useToast();
  const resume = (taskId: string) => updateTask.mutate(
    { id: taskId, patch: { pausedUntil: null } },
    { onError: () => toast.show(RESUME_FAILED_TEXT, { icon: 'warning', durationMs: WARNING_TOAST_MS }) },
  );
  return (block: Pick<ScheduledBlock, 'id' | 'taskId' | 'title'>) => stopBlock.mutate(block.id, {
    onSuccess: () => {
      const { taskId } = block;
      if (taskId == null) return;
      toast.show(pausedToastText(block.title), {
        durationMs: STOP_TOAST_MS,
        action: { label: 'Resume now', onClick: () => resume(taskId) },
      });
    },
  });
}
