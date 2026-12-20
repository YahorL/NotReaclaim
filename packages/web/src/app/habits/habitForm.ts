import type { Habit, HabitStatus, CreateHabitInput, UpdateHabitInput } from '../../api/types';
import { minutesToHHMM, hhmmToMinutes } from '../lib/duration';
import {
  MAX_HABIT_CHUNK_MS, MAX_HABIT_PER_PERIOD, MAX_PRIORITY, MAX_TITLE_LENGTH, MIN_HABIT_CHUNK_MS, MIN_PRIORITY, TITLE_TOO_LONG, titleLength,
} from '../lib/limits';

export interface HabitFormState {
  title: string;
  chunkMs: number;
  perPeriod: number;
  priority: number;
  eligibleDays: number[];   // 0..6
  preferredStart: string;   // "HH:MM" or ''
  preferredEnd: string;     // "HH:MM" or ''
  status: HabitStatus;
}

export function defaultQuickAddInput(title: string): CreateHabitInput {
  return {
    title: title.trim(),
    priority: 3, // medium
    chunkMs: 30 * 60_000,
    perPeriod: 3,
    eligibleDays: [0, 1, 2, 3, 4, 5, 6],
    preferredStartMinute: null,
    preferredEndMinute: null,
  };
}

export function toFormState(h: Habit): HabitFormState {
  return {
    title: h.title,
    chunkMs: h.chunkMs,
    perPeriod: h.perPeriod,
    priority: h.priority,
    eligibleDays: [...h.eligibleDays],
    preferredStart: h.preferredStartMinute != null ? minutesToHHMM(h.preferredStartMinute) : '',
    preferredEnd: h.preferredEndMinute != null ? minutesToHHMM(h.preferredEndMinute) : '',
    status: h.status,
  };
}

export type HabitFormErrors = Partial<Record<keyof HabitFormState, string>>;

/** The fields the limits (lib/limits.ts) read, as the server holds them. */
export type StoredHabitLimits = Pick<HabitFormState, 'title' | 'chunkMs' | 'perPeriod' | 'priority' | 'eligibleDays'>;

const sameDays = (a: number[], b: number[]) => a.length === b.length && a.every((d, i) => d === b[i]);

/** Which values the server holds past a limit and the form still shows unchanged (the save leaves them out). */
export interface StoredHabitOverLimit {
  title: boolean;
  chunkMs: boolean;
  perPeriod: boolean;
  priority: boolean;
  eligibleDays: boolean;
}

export function storedHabitOverLimit(s: HabitFormState, stored: StoredHabitLimits): StoredHabitOverLimit {
  return {
    title: s.title === stored.title && titleLength(stored.title) > MAX_TITLE_LENGTH,
    chunkMs: s.chunkMs === stored.chunkMs && (stored.chunkMs < MIN_HABIT_CHUNK_MS || stored.chunkMs > MAX_HABIT_CHUNK_MS),
    perPeriod: s.perPeriod === stored.perPeriod && stored.perPeriod > MAX_HABIT_PER_PERIOD,
    priority: s.priority === stored.priority && !(stored.priority >= MIN_PRIORITY && stored.priority <= MAX_PRIORITY),
    eligibleDays: sameDays(s.eligibleDays, stored.eligibleDays) && new Set(stored.eligibleDays).size !== stored.eligibleDays.length,
  };
}

/**
 * `stored`: the habit as loaded. A value it holds past a limit (saved before the limit) is not held
 * to it while unchanged — the save leaves it out (`withoutUnchangedOverLimit`) — only once edited.
 */
export function validateHabitForm(s: HabitFormState, stored?: StoredHabitLimits): { ok: boolean; errors: HabitFormErrors } {
  const errors: HabitFormErrors = {};
  const over = stored ? storedHabitOverLimit(s, stored) : undefined;
  if (!s.title.trim()) errors.title = 'Title is required';
  else if (titleLength(s.title) > MAX_TITLE_LENGTH && !over?.title) errors.title = TITLE_TOO_LONG;
  if (!(s.chunkMs > 0)) errors.chunkMs = 'Chunk must be positive';
  else if (!over?.chunkMs && s.chunkMs < MIN_HABIT_CHUNK_MS) errors.chunkMs = 'Chunk must be at least 5 minutes';
  else if (!over?.chunkMs && s.chunkMs > MAX_HABIT_CHUNK_MS) errors.chunkMs = 'Chunk can be at most 24 hours';
  if (!(s.perPeriod > 0)) errors.perPeriod = 'Times per week must be positive';
  else if (!Number.isInteger(s.perPeriod)) errors.perPeriod = 'Times per week must be a whole number';
  else if (s.perPeriod > MAX_HABIT_PER_PERIOD && !over?.perPeriod) errors.perPeriod = `Times per week can be at most ${MAX_HABIT_PER_PERIOD}`;
  if (s.eligibleDays.length === 0) errors.eligibleDays = 'Pick at least one day';
  if (s.preferredStart && s.preferredEnd && hhmmToMinutes(s.preferredStart) >= hhmmToMinutes(s.preferredEnd)) {
    errors.preferredEnd = 'End must be after start';
  }
  return { ok: Object.keys(errors).length === 0, errors };
}

/**
 * The drawer's PATCH without the values the server holds past a limit that the user left
 * unchanged: sent again they would be refused, and the server keeps them anyway.
 */
export function withoutUnchangedOverLimit(patch: UpdateHabitInput, s: HabitFormState, stored: StoredHabitLimits): UpdateHabitInput {
  const over = storedHabitOverLimit(s, stored);
  const out = { ...patch };
  for (const k of Object.keys(over) as Array<keyof StoredHabitOverLimit>) if (over[k]) delete out[k];
  return out;
}

export function toUpdateInput(s: HabitFormState): UpdateHabitInput {
  return {
    title: s.title.trim(),
    priority: s.priority,
    chunkMs: s.chunkMs,
    perPeriod: s.perPeriod,
    // Deduplicated: a row stored with a repeated day (before the limit) must not send it back once a day is toggled.
    eligibleDays: [...new Set(s.eligibleDays)],
    preferredStartMinute: s.preferredStart ? hhmmToMinutes(s.preferredStart) : null,
    preferredEndMinute: s.preferredEnd ? hhmmToMinutes(s.preferredEnd) : null,
    status: s.status,
  };
}
