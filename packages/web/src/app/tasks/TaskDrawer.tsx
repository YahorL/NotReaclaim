import { useMemo, useRef, useState } from 'react';
import { DndContext, type DragEndEvent } from '@dnd-kit/core';
import { SortableContext, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import type { Task, Subtask, UpdateTaskInput } from '../../api/types';
import { FieldBox } from '../components/FieldBox';
import { DurationStepper } from '../components/DurationStepper';
import { DrawerPanel } from '../components/DrawerPanel';
import { FormField } from '../components/FormField';
import { PrimaryButton, SecondaryButton } from '../components/Buttons';
import { FIELD_CONTROL, FIELD_ERROR, FULL_ROW } from '../components/formStyles';
import { useFormState } from '../components/useFormState';
import { formatDurationShort } from '../lib/duration';
import {
  type DateSeed, type TaskFormState, toFormState, toDateSeed, validateTaskForm, toUpdateInput, reseedDateFields, isUnsplit, withDuration,
  minChunkForPiecesLabel, storedOverLimit, withoutUnchangedOverLimit,
} from './taskForm';
import { MAX_CHUNK_MS, MAX_TASK_DURATION_MS, MAX_TASK_PIECES, MAX_TITLE_LENGTH, TITLE_STORED_TOO_LONG } from '../lib/limits';
import { useZoneChange } from '../settings/useTimezone';
import { useCategoriesQuery, useCreateSubtaskMutation, useUpdateSubtaskMutation, useDeleteSubtaskMutation, useResumeTaskMutation } from '../../api/queries';
import { useRerenderAt } from '../lib/useRerenderAt';
import { pausedUntilLabel, pausedUntilMs } from './pause';
import { useAppSensors, pointerFirstCollision } from '../dnd/sensors';
import { makeSubtaskAnnouncements } from '../dnd/announcements';
import { subtaskDropSortOrder } from './subtaskDnd';
import { useRegisterOpenTaskDrawer } from '../shell/OpenTaskDrawers';

function SortableSubtask({ subtask, onToggle, onDelete }: {
  subtask: Subtask;
  onToggle: () => void;
  onDelete: () => void;
}) {
  // role=listitem: dnd-kit would otherwise default the row to role="button", which drops the list
  // out of its own semantics and nests the checkbox and delete control inside a button.
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } =
    useSortable({ id: subtask.id, attributes: { role: 'listitem' } });
  return (
    <li
      // Both refs: the KeyboardSensor only ignores keys coming from descendants when the row is
      // registered as its own activator node, otherwise Space/Enter on the checkbox or the delete
      // button is preventDefault'd into a drag instead of operating the control.
      ref={(n) => { setNodeRef(n); setActivatorNodeRef(n); }}
      data-testid={`subtask-li-${subtask.id}`}
      style={{ transform: CSS.Transform.toString(transform), transition }}
      {...attributes}
      {...listeners}
      className={`flex flex-col ${isDragging ? 'opacity-40' : ''}`}
    >
      <div className="flex items-center gap-2 text-[14px]">
        {/* Negative margin cancels the padding, so a 40px touch area costs no layout on desktop. */}
        <label className="flex items-center coarse:-m-2.5 coarse:p-2.5">
          <input type="checkbox" data-testid={`subtask-toggle-${subtask.id}`} checked={subtask.done} onChange={onToggle} className="h-4 w-4 accent-[rgb(var(--c-accent))] coarse:h-5 coarse:w-5" />
        </label>
        <span className={`flex-1 ${subtask.done ? 'text-fg-2 line-through' : 'text-fg'}`}>{subtask.title}</span>
        <button type="button" data-testid={`subtask-delete-${subtask.id}`} aria-label="delete subtask" onClick={onDelete} className="text-[13px] font-bold text-danger coarse:p-3">×</button>
      </div>
    </li>
  );
}

export interface TaskDrawerProps {
  task: Task;
  /** The settings zone the date fields are shown and entered in (`useTimezone`). */
  zone: string;
  onSave: (patch: UpdateTaskInput) => void;
  onCancel: () => void;
  saving?: boolean;
  /** The failed save's text (see saveErrorText). */
  error?: { message: string } | null;
  /** Hosted in a full-screen Sheet below md: drop the 440px panel chrome and the self-dismiss. */
  compact?: boolean;
}

export function TaskDrawer({ task, zone, onSave, onCancel, saving = false, error = null, compact = false }: TaskDrawerProps) {
  useRegisterOpenTaskDrawer(task.id);
  const [form, set, setForm] = useFormState<TaskFormState>(() => toFormState(task, zone));
  // Seeded once, like the form: a task loaded unsplit keeps min = max = duration until the user
  // edits a chunk stepper (then it is a split task by their choice). A refetch does not re-arm it.
  const [chunksFollow, setChunksFollow] = useState(() => isUnsplit(task));
  // A press that changes nothing (the stepper's 15-min floor) is not an edit and keeps the rule armed.
  const setChunk = (key: 'minChunkMs' | 'maxChunkMs', ms: number) => {
    if (ms === form[key]) return;
    setChunksFollow(false);
    set(key, ms);
  };
  // The date strings actually seeded, paired with the stored instants they show — captured with the
  // form (same render, same task and zone), not recomputed from a later `task` prop. Save sends an
  // untouched date back as that instant, and the zone re-seed compares against these strings.
  const seedRef = useRef<DateSeed | null>(null);
  if (seedRef.current === null) seedRef.current = toDateSeed(task, zone);
  // Opened before settings loaded (fallback zone): re-read the untouched dates in the real zone.
  useZoneChange(zone, (_prev, next) => {
    const prevSeed = seedRef.current!;
    const nextSeed = toDateSeed(prevSeed, next);
    seedRef.current = nextSeed;
    setForm((f) => reseedDateFields(f, prevSeed, nextSeed));
  });
  // The sizes and title as loaded: values held past a limit are kept (and not sent) until edited.
  const [stored] = useState(() => ({ title: task.title, durationMs: task.durationMs, minChunkMs: task.minChunkMs, maxChunkMs: task.maxChunkMs }));
  const { ok, errors } = validateTaskForm(form, zone, stored);
  const over = storedOverLimit(form, stored);
  const categoriesQ = useCategoriesQuery();
  const categories = categoriesQ.data ?? [];
  const createSubtaskM = useCreateSubtaskMutation();
  const updateSubtaskM = useUpdateSubtaskMutation();
  const deleteSubtaskM = useDeleteSubtaskMutation();
  const [newSubtask, setNewSubtask] = useState('');
  const sensors = useAppSensors();
  const subtasks = task.subtasks ?? [];
  // Say the subtask's title and position, not dnd-kit's raw ids (see makeSubtaskAnnouncements).
  const subtaskA11y = useMemo(() => ({ announcements: makeSubtaskAnnouncements(subtasks, task.title) }), [subtasks, task.title]);
  const onSubtaskDragEnd = (e: DragEndEvent) => {
    if (!e.over) return;
    const sortOrder = subtaskDropSortOrder(subtasks, String(e.active.id), String(e.over.id));
    if (sortOrder !== null) updateSubtaskM.mutate({ id: String(e.active.id), patch: { sortOrder } });
  };
  const addSubtask = () =>
    createSubtaskM.mutate({ taskId: task.id, title: newSubtask.trim() }, { onSuccess: () => setNewSubtask('') });
  const spent = task.spentMs ?? 0;
  const left = Math.max(0, task.durationMs - spent);
  const pct = task.durationMs > 0 ? Math.min(100, Math.round((spent / task.durationMs) * 100)) : 0;
  // Pause after Stop: "Paused until …" with Resume while it lasts; the line leaves on its own at the end.
  const nowMs = Date.now();
  const pausedMs = pausedUntilMs(task, nowMs);
  useRerenderAt(pausedMs, nowMs);
  const resumeM = useResumeTaskMutation();

  return (
    <DrawerPanel
      testId="task-drawer"
      title="Edit task"
      compact={compact}
      onDismiss={onCancel}
      error={error}
      actions={(
        <>
          <PrimaryButton data-testid="save" disabled={!ok || saving} onClick={() => { if (ok) onSave(withoutUnchangedOverLimit(toUpdateInput(form, zone, seedRef.current!), form, stored)); }}>Save</PrimaryButton>
          <SecondaryButton onClick={onCancel}>Cancel</SecondaryButton>
        </>
      )}
    >
      <div data-testid="drawer-time" className="glass-card rounded-field px-4 py-3">
        <div className="flex items-center justify-between text-[12px] text-fg-2">
          <span>Time spent</span>
          <span data-testid="drawer-spent">{formatDurationShort(spent)} / {formatDurationShort(task.durationMs)} · {formatDurationShort(left)} left</span>
        </div>
        <div className="mt-1 h-1.5 overflow-hidden rounded-full bg-line">
          <div className="h-full rounded-full bg-accent-fg" style={{ width: `${pct}%` }} />
        </div>
        {pausedMs != null && (
          <div data-testid="drawer-paused" className="mt-2 flex items-center justify-between gap-2 text-[12px] text-fg-2">
            <span>{pausedUntilLabel(pausedMs, nowMs, zone)}</span>
            <button
              type="button"
              data-testid="drawer-resume"
              disabled={resumeM.isPending}
              onClick={() => resumeM.mutate(task.id)}
              className="shrink-0 rounded-pill px-2 py-0.5 font-medium text-accent-fg hover:bg-fg/10 disabled:opacity-50 coarse:px-3 coarse:py-2"
            >
              Resume
            </button>
          </div>
        )}
      </div>

      <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
        <FormField className={FULL_ROW} label="Title" error={errors.title} errorTestId="err-title" hint={over.title ? TITLE_STORED_TOO_LONG : undefined} hintTestId="hint-title">
          <input className={FIELD_CONTROL} maxLength={MAX_TITLE_LENGTH} value={form.title} onChange={(e) => set('title', e.target.value)} />
        </FormField>

        {/* Row: Duration | Hours */}
        <FormField label="Duration" error={errors.durationMs} errorTestId="err-durationMs" hint={over.durationMs ? 'Longer than 7 days. Shorten it to save a new duration.' : undefined} hintTestId="hint-durationMs">
          <DurationStepper label="duration" size={22} maxMs={MAX_TASK_DURATION_MS} valueMs={form.durationMs} onChange={(ms) => setForm((f) => withDuration(f, ms, chunksFollow))} />
        </FormField>
        <FormField label="Hours">
          <select data-testid="category-select" className={`${FIELD_CONTROL} appearance-none`} value={form.categoryId ?? ''} onChange={(e) => set('categoryId', e.target.value || null)}>
            <option value="">— none —</option>
            {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </FormField>

        {/* Dates, one per row: a 440px drawer's half column (~160px) clipped "06/10/2026, 12:0".
            Due by keeps its own markup: its hint sits between the box and the error line. */}
        <div data-testid="due-by-field" className={FULL_ROW}>
          <FieldBox label="Due by">
            <input type="datetime-local" data-testid="due-by" className={FIELD_CONTROL} value={form.dueByLocal} onChange={(e) => set('dueByLocal', e.target.value)} />
          </FieldBox>
          <p className="mt-1 text-[11px] text-fg-2">Leave empty for no deadline</p>
          {errors.dueByLocal && <p data-testid="err-dueByLocal" className={FIELD_ERROR}>{errors.dueByLocal}</p>}
        </div>
        <FormField className={FULL_ROW} label="Schedule after" error={errors.notBeforeLocal} errorTestId="err-notBeforeLocal">
          <input type="datetime-local" data-testid="schedule-after" className={FIELD_CONTROL} value={form.notBeforeLocal} onChange={(e) => set('notBeforeLocal', e.target.value)} />
        </FormField>

        {/* Row: Min chunk | Max chunk (chunk sizes together) */}
        <FormField
          label="Min chunk" error={errors.minChunkMs} errorTestId="err-minChunkMs" hintTestId="hint-minChunkMs"
          hint={over.pieces
            ? `Planned in at most ${MAX_TASK_PIECES} pieces. Raise the min chunk to at least ${minChunkForPiecesLabel(form.durationMs)} or shorten the task to save new sizes.`
            : over.minChunkMs ? 'Longer than 7 days. Lower it to save a new size.' : undefined}
        >
          <DurationStepper label="min" size={22} maxMs={MAX_CHUNK_MS} valueMs={form.minChunkMs} onChange={(ms) => setChunk('minChunkMs', ms)} />
        </FormField>
        <FormField label="Max chunk" error={errors.maxChunkMs} errorTestId="err-maxChunkMs" hint={over.maxChunkMs ? 'Longer than 7 days. Lower it to save a new size.' : undefined} hintTestId="hint-maxChunkMs">
          <DurationStepper label="max" size={22} maxMs={MAX_CHUNK_MS} valueMs={form.maxChunkMs} onChange={(ms) => setChunk('maxChunkMs', ms)} />
        </FormField>
      </div>

      <div>
        <span className="mb-1 block text-[13px] text-fg-2">Subtasks</span>
        <DndContext sensors={sensors} accessibility={subtaskA11y} collisionDetection={pointerFirstCollision} onDragEnd={onSubtaskDragEnd}>
          <SortableContext items={subtasks.map((s) => s.id)} strategy={verticalListSortingStrategy}>
            <ul className="mb-1.5 space-y-1.5">
              {subtasks.map((s) => (
                <SortableSubtask
                  key={s.id}
                  subtask={s}
                  onToggle={() => updateSubtaskM.mutate({ id: s.id, patch: { done: !s.done } })}
                  onDelete={() => deleteSubtaskM.mutate(s.id)}
                />
              ))}
            </ul>
          </SortableContext>
        </DndContext>
        <div className="flex gap-1.5">
          <input
            data-testid="subtask-input"
            maxLength={MAX_TITLE_LENGTH}
            value={newSubtask}
            onChange={(e) => setNewSubtask(e.target.value)}
            placeholder="Add subtask…"
            className="min-w-0 flex-1 rounded-input border border-fg/10 bg-fg/[.05] px-2.5 py-1.5 text-[14px] text-fg outline-none focus:border-focus"
          />
          <button
            type="button"
            data-testid="subtask-add"
            disabled={!newSubtask.trim() || createSubtaskM.isPending}
            onClick={addSubtask}
            className="btn-accent rounded-pill px-3 text-[13px] font-semibold"
          >Add</button>
        </div>
      </div>
    </DrawerPanel>
  );
}
