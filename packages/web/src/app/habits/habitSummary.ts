import type { Habit } from '../../api/types';
import { WEEKDAY_SHORT } from '../lib/weekdays';
import { MAX_HABIT_PER_PERIOD } from '../lib/limits';

const HOUR_MS = 3_600_000;

/**
 * How many occurrences a week planning can place: the times per week, but at most one per eligible
 * day (and MAX_HABIT_PER_PERIOD for a count stored above it).
 */
export function plannedPerWeek(habit: Pick<Habit, 'perPeriod' | 'eligibleDays'>): number {
  return Math.min(habit.perPeriod, MAX_HABIT_PER_PERIOD, new Set(habit.eligibleDays).size);
}

/** The Habits summary strip: active / hours booked per week (Σ chunk × planned occurrences, active only) / paused. */
export function habitSummary(habits: Habit[]): { active: number; paused: number; weeklyMs: number; weeklyLabel: string } {
  const active = habits.filter((h) => h.status === 'active');
  const weeklyMs = active.reduce((a, h) => a + h.chunkMs * plannedPerWeek(h), 0);
  return {
    active: active.length,
    paused: habits.length - active.length,
    weeklyMs,
    weeklyLabel: `${Math.round((weeklyMs / HOUR_MS) * 10) / 10}h`,
  };
}

/** "Mon Wed Fri" in weekday order, "any day" when every day is eligible. */
export function daysText(eligibleDays: number[]): string {
  if (eligibleDays.length === 0) return 'no days';
  if (new Set(eligibleDays).size >= 7) return 'any day';
  return [...eligibleDays].sort((a, b) => a - b).map((d) => WEEKDAY_SHORT[d]).join(' ');
}
