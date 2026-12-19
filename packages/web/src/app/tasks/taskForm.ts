import type { CreateTaskInput, Task, UpdateTaskInput } from '../../api/types';
import { isoToZonedInput, zonedDayAtInput, zonedInputToIso } from '../lib/datetimeLocal';
import { formatDurationShort } from '../lib/duration';
import { MAX_CHUNK_MS, MAX_TASK_DURATION_MS, MAX_TASK_PIECES, MAX_TITLE_LENGTH, TITLE_TOO_LONG, exceedsMaxPieces, titleLength } from '../lib/limits';

/**
 * The fields shared by the task edit drawer and the new-task modal. The date fields are wall-clock
 * "YYYY-MM-DDTHH:MM" strings in the user's settings zone — every function that reads or writes
 * them takes that `zone`.
 */
export interface TaskFormState {
  title: string;
  durationMs: number;
  dueByLocal: string;
  notBeforeLocal: string;
  minChunkMs: number;
  maxChunkMs: number;
  categoryId: string | null;
}

/** The new-task modal adds a priority and a "Split up" toggle to the shared fields. */
export interface NewTaskFormState extends TaskFormState {
  priority: number;
  split: boolean;
}

export type TaskFormErrors = Partial<Record<keyof TaskFormState, string>>;

/**
 * A wall-clock date field read in `zone`: empty → null (the field's "no value" — no deadline, no
 * schedule-after); otherwise its ISO instant, or `undefined` when it does not convert (unparseable,
 * or a zone this browser's Intl does not know). `undefined` is a validation error, never a value.
 */
export function dateFieldToIso(local: string, zone: string): string | null | undefined {
  if (!local) return null;
  return zonedInputToIso(local, zone) ?? undefined;
}

/** The smallest min chunk that keeps a task of `durationMs` within MAX_TASK_PIECES pieces, as a label (whole minutes, rounded up). */
export function minChunkForPiecesLabel(durationMs: number): string {
  return formatDurationShort(Math.ceil(durationMs / MAX_TASK_PIECES / 60_000) * 60_000);
}

/** The fields the limits (lib/limits.ts) read, as the server holds them. */
export type StoredTaskSizes = Pick<TaskFormState, 'title' | 'durationMs' | 'minChunkMs' | 'maxChunkMs'>;

/**
 * Shared validation. `checkChunkOrder` gates the min ≤ max rule and the piece limit: the create
 * form only applies them when splitting, because unsplit chunks collapse to the duration. Both date
 * fields are checked in `zone`, the zone the payload builders convert them in. `stored` (the edit
 * drawer): a value the server already holds past a limit is not held to it while unchanged — the
 * save leaves it out (`withoutUnchangedOverLimit`) — only once edited.
 */
function validateFields(
  s: TaskFormState, checkChunkOrder: boolean, zone: string, stored?: StoredTaskSizes,
): { ok: boolean; errors: TaskFormErrors } {
  const errors: TaskFormErrors = {};
  const edited = (k: keyof StoredTaskSizes) => stored === undefined || s[k] !== stored[k];
  if (!s.title.trim()) errors.title = 'Title is required';
  else if (titleLength(s.title) > MAX_TITLE_LENGTH && edited('title')) errors.title = TITLE_TOO_LONG;
  if (!(s.durationMs > 0)) errors.durationMs = 'Duration must be positive';
  else if (s.durationMs > MAX_TASK_DURATION_MS && edited('durationMs')) errors.durationMs = 'Duration can be at most 7 days';
  if (!(s.minChunkMs > 0)) errors.minChunkMs = 'Min chunk must be positive';
  else if (checkChunkOrder && s.minChunkMs > MAX_CHUNK_MS && edited('minChunkMs')) errors.minChunkMs = 'Min chunk can be at most 7 days';
  else if (checkChunkOrder && s.durationMs > 0 && exceedsMaxPieces(s.durationMs, s.minChunkMs) && (edited('durationMs') || edited('minChunkMs'))) {
    errors.minChunkMs = `Min chunk must be at least ${minChunkForPiecesLabel(s.durationMs)} for this duration (at most ${MAX_TASK_PIECES} pieces)`;
  }
  if (!(s.maxChunkMs > 0)) errors.maxChunkMs = 'Max chunk must be positive';
  else if (checkChunkOrder && s.maxChunkMs > MAX_CHUNK_MS && edited('maxChunkMs')) errors.maxChunkMs = 'Max chunk can be at most 7 days';
  else if (checkChunkOrder && s.minChunkMs > s.maxChunkMs) errors.maxChunkMs = 'Max chunk must be ≥ min chunk';
  if (dateFieldToIso(s.dueByLocal, zone) === undefined) errors.dueByLocal = 'Enter a valid due date or leave it empty';
  if (dateFieldToIso(s.notBeforeLocal, zone) === undefined) errors.notBeforeLocal = 'Enter a valid date or leave it empty';
  return { ok: Object.keys(errors).length === 0, errors };
}

/**
 * Date field → payload value. Callers validate first, so a field that does not convert here is a
 * bug: throw rather than let it travel as null, which the server reads as "clear the value".
 */
function fieldToIso(local: string, zone: string): string | null {
  const iso = dateFieldToIso(local, zone);
  if (iso === undefined) throw new Error(`date field "${local}" does not convert in ${zone}; validate the form before building its payload`);
  return iso;
}

/**
 * Date field → payload value. With a `seed`, a field still showing the wall-clock it was seeded
 * with sends the stored instant it came from instead of a re-conversion: wall-clock → instant is
 * not one-to-one (luxon reads a repeated fall-back wall time as its LATER offset), so re-reading an
 * untouched field could move it by an hour on an unrelated save.
 */
function dateValue(local: string, zone: string, seed?: { local: string; iso: string | null }): string | null {
  return seed !== undefined && local === seed.local ? seed.iso : fieldToIso(local, zone);
}

/** Shared fields → API input (empty date fields become null). */
function toTaskInput(s: TaskFormState, zone: string, seed?: DateSeed) {
  return {
    title: s.title.trim(),
    durationMs: s.durationMs,
    dueBy: dateValue(s.dueByLocal, zone, seed && { local: seed.dueByLocal, iso: seed.dueBy }),
    notBefore: dateValue(s.notBeforeLocal, zone, seed && { local: seed.notBeforeLocal, iso: seed.notBefore }),
    minChunkMs: s.minChunkMs,
    maxChunkMs: s.maxChunkMs,
    categoryId: s.categoryId,
  };
}

// ── Edit form (TaskDrawer) ──

export function toFormState(t: Task, zone: string): TaskFormState {
  return {
    title: t.title,
    durationMs: t.durationMs,
    dueByLocal: t.dueBy ? isoToZonedInput(t.dueBy, zone) : '',
    notBeforeLocal: t.notBefore ? isoToZonedInput(t.notBefore, zone) : '',
    minChunkMs: t.minChunkMs,
    maxChunkMs: t.maxChunkMs,
    categoryId: t.categoryId,
  };
}

/** `stored`: the task as loaded — values it holds past a limit are checked only once edited. */
export function validateTaskForm(s: TaskFormState, zone: string, stored?: StoredTaskSizes): { ok: boolean; errors: TaskFormErrors } {
  return validateFields(s, true, zone, stored);
}

/** What the drawer shows under a field the server holds past a limit while it is unchanged (it is not sent). */
export interface StoredOverLimit {
  title: boolean;
  durationMs: boolean;
  minChunkMs: boolean;
  maxChunkMs: boolean;
  /** ceil(duration / min) > MAX_TASK_PIECES with both unchanged: planning uses a larger min chunk. */
  pieces: boolean;
}

export function storedOverLimit(s: TaskFormState, stored: StoredTaskSizes): StoredOverLimit {
  const same = (k: keyof StoredTaskSizes) => s[k] === stored[k];
  return {
    title: same('title') && titleLength(stored.title) > MAX_TITLE_LENGTH,
    durationMs: same('durationMs') && stored.durationMs > MAX_TASK_DURATION_MS,
    minChunkMs: same('minChunkMs') && stored.minChunkMs > MAX_CHUNK_MS,
    maxChunkMs: same('maxChunkMs') && stored.maxChunkMs > MAX_CHUNK_MS,
    pieces: same('durationMs') && same('minChunkMs') && stored.minChunkMs > 0 && exceedsMaxPieces(stored.durationMs, stored.minChunkMs),
  };
}

/**
 * The drawer's PATCH without the values the server holds past a limit and the user left unchanged:
 * sent again they would be refused, and the server keeps them anyway, so every other field still
 * saves. An unchanged duration and min chunk that together make more than MAX_TASK_PIECES pieces
 * both stay out (the server checks that rule only when one of them is sent).
 */
export function withoutUnchangedOverLimit(patch: UpdateTaskInput, s: TaskFormState, stored: StoredTaskSizes): UpdateTaskInput {
  const over = storedOverLimit(s, stored);
  const out = { ...patch };
  if (over.title) delete out.title;
  if (over.durationMs || over.pieces) delete out.durationMs;
  if (over.minChunkMs || over.pieces) delete out.minChunkMs;
  if (over.maxChunkMs) delete out.maxChunkMs;
  return out;
}

/**
 * Form → PATCH body. Pass the drawer's `seed` (`toDateSeed`, re-seeded with the zone): a date the
 * user did not change then goes back as its exact stored instant, a changed one is converted in
 * `zone`, and a cleared one is null. Without a seed every date field is converted.
 */
export function toUpdateInput(s: TaskFormState, zone: string, seed?: DateSeed): UpdateTaskInput {
  return toTaskInput(s, zone, seed);
}

/**
 * An unsplit task is scheduled as one chunk the size of the task, stored as min = max = duration
 * (`toCreateTaskInput`); there is no separate flag, so this shape IS the flag.
 */
export function isUnsplit(t: Pick<Task, 'durationMs' | 'minChunkMs' | 'maxChunkMs'>): boolean {
  return t.minChunkMs === t.durationMs && t.maxChunkMs === t.durationMs;
}

/**
 * Set the duration. With `chunksFollow` (the task was loaded unsplit and the user has not touched
 * min or max since), min and max move with it so the task stays unsplit; otherwise only the
 * duration changes.
 */
export function withDuration<S extends TaskFormState>(form: S, durationMs: number, chunksFollow: boolean): S {
  return chunksFollow
    ? { ...form, durationMs, minChunkMs: durationMs, maxChunkMs: durationMs }
    : { ...form, durationMs };
}

export type DateFields = Pick<TaskFormState, 'dueByLocal' | 'notBeforeLocal'>;

/** What the edit form's date fields were seeded with: the wall-clock shown, and the instant behind it. */
export interface DateSeed extends DateFields {
  dueBy: string | null;
  notBefore: string | null;
}

/** The date seed for `t` in `zone` — the same strings `toFormState` shows. */
export function toDateSeed(t: Pick<Task, 'dueBy' | 'notBefore'>, zone: string): DateSeed {
  const dueBy = t.dueBy ?? null;
  const notBefore = t.notBefore ?? null;
  return {
    dueBy,
    notBefore,
    dueByLocal: dueBy ? isoToZonedInput(dueBy, zone) : '',
    notBeforeLocal: notBefore ? isoToZonedInput(notBefore, zone) : '',
  };
}

/**
 * Re-seed after the zone changed (settings landing after the form opened in the fallback zone):
 * a date field still equal to its seed in the old zone takes its seed in the new one; a field the
 * user already edited keeps the typed wall-clock, which is then read in the new zone on submit.
 */
export function reseedDateFields<S extends DateFields>(form: S, prevSeed: DateFields, nextSeed: DateFields): S {
  return {
    ...form,
    dueByLocal: form.dueByLocal === prevSeed.dueByLocal ? nextSeed.dueByLocal : form.dueByLocal,
    notBeforeLocal: form.notBeforeLocal === prevSeed.notBeforeLocal ? nextSeed.notBeforeLocal : form.notBeforeLocal,
  };
}

// ── Create form (NewTaskModal) ──

/** Days ahead of today the default due date falls (at 23:59) — shared by the modal and the planner popover. */
export const DEFAULT_DUE_DAYS = 7;

/**
 * Default due date: 23:59 on the day `DEFAULT_DUE_DAYS` after today in `zone`, or on the day
 * containing `notBeforeMs` when that is later (the popover passes its slot so a pinned task is
 * never due before it).
 */
export function defaultDueLocal(now: number, zone: string, notBeforeMs?: number): string {
  return zonedDayAtInput(now, zone, DEFAULT_DUE_DAYS, 23, 59, notBeforeMs);
}

type ChunkFields = Pick<TaskFormState, 'minChunkMs' | 'maxChunkMs'>;
type ChunkDefaults = { defaultMinChunkMs: number; defaultMaxChunkMs: number };

/**
 * The chunk sizes a new task starts with: the user's settings defaults, else a built-in 30 / 120 min.
 * A default stored above MAX_CHUNK_MS (before the limit) seeds as the limit, which the server takes.
 */
export function chunkSeed(settings?: ChunkDefaults | null): ChunkFields {
  return {
    minChunkMs: Math.min(settings?.defaultMinChunkMs ?? 30 * 60_000, MAX_CHUNK_MS),
    maxChunkMs: Math.min(settings?.defaultMaxChunkMs ?? 120 * 60_000, MAX_CHUNK_MS),
  };
}

/**
 * Re-seed after the chunk defaults changed (settings landing after the form opened on the
 * fallback): a chunk field still equal to its previous seed takes the new one; a field the user
 * already edited keeps its value. Same rule as `reseedDateFields`.
 */
export function reseedChunkFields<S extends ChunkFields>(form: S, prevSeed: ChunkFields, nextSeed: ChunkFields): S {
  return {
    ...form,
    minChunkMs: form.minChunkMs === prevSeed.minChunkMs ? nextSeed.minChunkMs : form.minChunkMs,
    maxChunkMs: form.maxChunkMs === prevSeed.maxChunkMs ? nextSeed.maxChunkMs : form.maxChunkMs,
  };
}

export function defaultNewTaskForm(now: number, zone: string, settings?: ChunkDefaults | null): NewTaskFormState {
  return {
    title: '',
    priority: 4,
    durationMs: 60 * 60_000,
    split: true,
    ...chunkSeed(settings),
    dueByLocal: defaultDueLocal(now, zone),
    notBeforeLocal: zonedDayAtInput(now, zone, 0, 8, 0),
    categoryId: null,
  };
}

export function validateNewTaskForm(s: NewTaskFormState, zone: string): { ok: boolean; errors: TaskFormErrors } {
  return validateFields(s, s.split, zone);
}

export function toCreateTaskInput(s: NewTaskFormState, zone: string): CreateTaskInput {
  // Unsplit tasks are scheduled as one chunk: min = max = duration.
  const chunks = s.split ? {} : { minChunkMs: s.durationMs, maxChunkMs: s.durationMs };
  return { ...toTaskInput({ ...s, ...chunks }, zone), priority: s.priority };
}
