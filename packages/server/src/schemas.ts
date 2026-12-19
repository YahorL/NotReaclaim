import * as z from 'zod';
import {
  isValidTimezone, MAX_CATEGORY_NAME_LENGTH, MAX_CHUNK_MS, MAX_ELIGIBLE_DAYS, MAX_HABIT_CHUNK_MS, MAX_HABIT_PER_PERIOD,
  MAX_HABIT_PRIORITY, MAX_HORIZON_DAYS, MAX_SORT_ORDER, MAX_TASK_DURATION_MS, MAX_TASK_PIECES, MAX_TASK_PRIORITY,
  MAX_TITLE_LENGTH, MAX_WEEKLY_WINDOWS, MIN_DEFAULT_CHUNK_MS, MIN_HABIT_CHUNK_MS, MIN_HABIT_PRIORITY, MIN_TASK_PRIORITY,
} from '@notreclaim/core';

/**
 * A UTC ISO datetime (`Z`, no offset) as the API has always taken it: seconds and any fraction
 * optional, so `2026-01-09T17:00Z` is valid. zod 4's own datetime() now requires the seconds
 * (RFC 3339); this is that check or its minute-precision form, which together accept exactly what
 * zod 3's `z.string().datetime()` did. It reports zod's own datetime issue with no message of its
 * own, so the wording is zod's (or a wording policy's, see errors.ts).
 */
const UTC_DATETIME = new RegExp(`(?:${z.regexes.datetime({}).source})|(?:${z.regexes.datetime({ precision: -1 }).source})`);
const isoDatetime = () => z.string().check((ctx) => {
  if (!UTC_DATETIME.test(ctx.value)) {
    ctx.issues.push({ code: 'invalid_format', format: 'datetime', pattern: UTC_DATETIME.source, input: ctx.value, continue: true });
  }
});

// Input limits (core limits.ts). Each is a function so every field builds its own schema and its own
// message object: zod 4 rewrites a params object it is handed, so none may be shared. Every bound
// also keeps a whole number inside its 32-bit Int column, where a larger one was a Prisma 500.
const MS_PER_MINUTE = 60_000;
const MS_PER_DAY = 24 * 60 * MS_PER_MINUTE;
/** A title: tasks, habits, subtasks and calendar events. */
const titleSchema = () => z.string().min(1).max(MAX_TITLE_LENGTH, { message: `must be at most ${MAX_TITLE_LENGTH} characters` });
/** A task's or subtask's board order (any finite number, as before, within ±MAX_SORT_ORDER). */
const sortOrderSchema = () => z.number()
  .min(-MAX_SORT_ORDER, { message: `must be between -${MAX_SORT_ORDER} and ${MAX_SORT_ORDER}` })
  .max(MAX_SORT_ORDER, { message: `must be between -${MAX_SORT_ORDER} and ${MAX_SORT_ORDER}` });
/** A chunk size (task min/max, settings defaults), at most MAX_CHUNK_MS. */
const chunkMsSchema = () => z.number().int().max(MAX_CHUNK_MS, { message: `must be at most ${MAX_CHUNK_MS / MS_PER_DAY} days` });
/** Weekly windows (working hours, category hours): at most MAX_WEEKLY_WINDOWS rows. */
const weeklyWindowsSchema = () => z.array(workingHourEntrySchema)
  .max(MAX_WEEKLY_WINDOWS, { message: `must be at most ${MAX_WEEKLY_WINDOWS} windows` });

export const idParamSchema = z.object({ id: z.string().min(1) });

const taskStatusSchema = z.enum(['pending', 'scheduled', 'completed', 'archived', 'backlog']);
// A plain message: zod 4's default for a regex quotes the pattern itself to the user.
const hexColorSchema = z.string().regex(/^#[0-9a-f]{6}$/i, { error: 'must be a hex colour like #1a2b3c' }).nullable().optional();

// Shared by the range refines below. Only the comparison and message are shared: the create
// schemas compare unconditionally (zod runs a refine on a dirty object, so e.g. `startsAt: ''`
// also reports the range issue there), while the block update compares only when both are set.
const startsBeforeEnds = (startsAt: string, endsAt: string) => Date.parse(startsAt) < Date.parse(endsAt);
const START_BEFORE_END = { message: 'startsAt must be before endsAt' } as const;

// zod 4's `.refine()` rewrites the params object it is handed (moves `message` to `error`), so every
// refine below gets its own copy: the shared constants stay intact for the routes that throw them.
const refineParams = <T extends object>(params: T): T => ({ ...params });

/**
 * Google's redirect back to /auth/google/callback: a `code` on success, an `error` (e.g.
 * `access_denied` when the user cancels) otherwise. Neither is required here; the route decides.
 */
export const authCallbackQuerySchema = z.object({
  code: z.string().optional(),
  state: z.string().optional(),
  error: z.string().optional(),
});
export const consentQuerySchema = z.object({ invite: z.string().min(1).optional() });

// Shared by the chunk-order refines below and the PATCH /tasks merged check in task-routes.
// Messages on a field path read after the field name: the 400 body says "minChunkMs: must not…".
export const CHUNK_ORDER = { message: 'must not exceed maxChunkMs', path: ['minChunkMs'] };

// The task service's merged check (services/tasks.ts), for create and for a PATCH that touches the
// duration or the min chunk: a task is cut into at most MAX_TASK_PIECES pieces.
export const TOO_MANY_PIECES = {
  message: `must be at least durationMs / ${MAX_TASK_PIECES} (a task is cut into at most ${MAX_TASK_PIECES} pieces)`,
  path: ['minChunkMs'],
};

const taskFieldsSchema = z.object({
  title: titleSchema(),
  // Any 32-bit whole number, as the board reads it (≤ 1 critical, ≥ 4 low); every app writer sends 1..4.
  priority: z.number().int()
    .min(MIN_TASK_PRIORITY, { message: `must be between ${MIN_TASK_PRIORITY} and ${MAX_TASK_PRIORITY}` })
    .max(MAX_TASK_PRIORITY, { message: `must be between ${MIN_TASK_PRIORITY} and ${MAX_TASK_PRIORITY}` }),
  durationMs: z.number().int().positive().max(MAX_TASK_DURATION_MS, { message: `must be at most ${MAX_TASK_DURATION_MS / MS_PER_DAY} days` }),
  dueBy: isoDatetime().nullable().optional(),
  // No floor beyond positive: an unsplit task has min = max = duration, and MCP allows 1-minute chunks.
  minChunkMs: chunkMsSchema().positive(),
  maxChunkMs: chunkMsSchema().positive(),
  categoryId: z.string().nullable().optional(),
  notBefore: isoDatetime().nullable().optional(),
  sortOrder: sortOrderSchema().optional(),
});
export const createTaskSchema = taskFieldsSchema.refine((b) => b.minChunkMs <= b.maxChunkMs, refineParams(CHUNK_ORDER));
// Partial: chunk order is checked in the route against the stored row, and only when the
// patch touches min or max, so rows that already conflict stay editable.
export const updateTaskSchema = taskFieldsSchema.partial().extend({
  status: taskStatusSchema.optional(),
  // Resume after Stop: only clearing is accepted (the pause itself is set by Stop alone).
  pausedUntil: z.null().optional(),
});
export const listTasksQuerySchema = z.object({
  status: taskStatusSchema.optional(),
});

// A minute of the local day, 00:00..24:00 inclusive (1440 = end of day, as for working hours).
const minuteOfDaySchema = z.number().int().min(0).max(1440);

// Shared by the create refine below and the PATCH /habits merged check in habit-routes. Core
// has no overnight preferred windows: it silently drops one whose end is not after its start.
export const PREFERRED_ORDER = { message: 'must be after preferredStartMinute', path: ['preferredEndMinute'] };
export const preferredWindowInOrder = (start: number | null | undefined, end: number | null | undefined): boolean =>
  start == null || end == null || start < end;

const habitFieldsSchema = z.object({
  title: titleSchema(),
  // The four levels tasks use: 1 critical .. 4 low.
  priority: z.number().int()
    .min(MIN_HABIT_PRIORITY, { message: `must be between ${MIN_HABIT_PRIORITY} and ${MAX_HABIT_PRIORITY}` })
    .max(MAX_HABIT_PRIORITY, { message: `must be between ${MIN_HABIT_PRIORITY} and ${MAX_HABIT_PRIORITY}` }),
  chunkMs: z.number().int()
    .min(MIN_HABIT_CHUNK_MS, { message: `must be at least ${MIN_HABIT_CHUNK_MS / MS_PER_MINUTE} minutes` })
    .max(MAX_HABIT_CHUNK_MS, { message: `must be at most ${MAX_HABIT_CHUNK_MS / (60 * MS_PER_MINUTE)} hours` }),
  // At most once a day, so more than 7 a week never places more. A row stored above it plans as 7 (core planningPerPeriod).
  perPeriod: z.number().int().positive().max(MAX_HABIT_PER_PERIOD, { message: `must be at most ${MAX_HABIT_PER_PERIOD} times per week` }),
  eligibleDays: z.array(z.number().int().min(0).max(6))
    .max(MAX_ELIGIBLE_DAYS, { message: `must be at most ${MAX_ELIGIBLE_DAYS} days` })
    .refine((days) => new Set(days).size === days.length, { message: 'must not repeat a day' }),
  periodType: z.enum(['week']).optional(),
  preferredStartMinute: minuteOfDaySchema.nullable().optional(),
  preferredEndMinute: minuteOfDaySchema.nullable().optional(),
});
export const createHabitSchema = habitFieldsSchema.refine(
  (b) => preferredWindowInOrder(b.preferredStartMinute, b.preferredEndMinute), refineParams(PREFERRED_ORDER),
);
// Partial: window order is checked in the route against the stored row, and only when the
// patch touches a bound, so rows that already conflict stay editable.
export const updateHabitSchema = habitFieldsSchema.partial().extend({
  status: z.enum(['active', 'paused']).optional(),
});

/**
 * One weekly window, shared by settings working hours and category hours. The bounds and
 * start < end are not cosmetic: core turns an out-of-range minute into a time on a
 * neighbouring day and silently drops an empty/inverted window.
 */
export const workingHourEntrySchema = z.object({
  weekday: z.number().int().min(0).max(6),
  startMinute: z.number().int().min(0).max(1440),
  endMinute: z.number().int().min(0).max(1440),
}).refine((w) => w.startMinute < w.endMinute, { message: 'startMinute must be before endMinute' });

// 0..24 h. Also keeps the value inside the 32-bit Int column (a larger one was a 500).
const bufferMsSchema = z.number().int().nonnegative().max(24 * 60 * 60_000, { message: 'must be at most 24 hours' });

const settingsFieldsSchema = z.object({
  timezone: z.string().refine(isValidTimezone, { message: 'must be a valid IANA time zone' }),
  // An empty week is allowed here (unlike category windows): it means "no working hours".
  workingHours: weeklyWindowsSchema(),
  // Capped: planning cost grows with the horizon (a huge one stalled every user's replans and
  // passed year 9999). A row stored before the cap plans as the cap (core planningHorizonDays).
  horizonDays: z.number().int().positive().max(MAX_HORIZON_DAYS, { message: `must be at most ${MAX_HORIZON_DAYS} days` }).optional(),
  defaultMinChunkMs: chunkMsSchema().min(MIN_DEFAULT_CHUNK_MS, { message: `must be at least ${MIN_DEFAULT_CHUNK_MS / MS_PER_MINUTE} minutes` }),
  defaultMaxChunkMs: chunkMsSchema().positive(),
  meetingBufferMs: bufferMsSchema.optional(),
  taskBufferMs: bufferMsSchema.optional(),
  requireStartToTrack: z.boolean().optional(),
  /** Fill short gaps with shorter task pieces (never below a task's min chunk). Absent on create = off. */
  fillShortGaps: z.boolean().optional(),
  /** Visual planner day boundary, minutes past local midnight (0 = midnight, 180 = 03:00). */
  dayStartMinute: z.number().int().min(0).max(1439).optional(),
});
// Shared by the PUT refine and the PATCH /settings merged check in settings-routes.
export const DEFAULT_CHUNK_ORDER = { message: 'must not exceed defaultMaxChunkMs', path: ['defaultMinChunkMs'] };
export const settingsSchema = settingsFieldsSchema.refine(
  (b) => b.defaultMinChunkMs <= b.defaultMaxChunkMs, refineParams(DEFAULT_CHUNK_ORDER),
);
// PATCH: any subset, each field under the PUT rules. Chunk order is checked in the route against
// the stored row, and only when the patch touches min or max, so other edits are never blocked
// by a stored value that predates a rule (e.g. a legacy invalid time zone).
export const patchSettingsSchema = settingsFieldsSchema.partial().refine(
  (b) => Object.values(b).some((v) => v !== undefined), { message: 'empty update' },
);

export const createCategorySchema = z.object({
  name: z.string().min(1).max(MAX_CATEGORY_NAME_LENGTH, { message: `must be at most ${MAX_CATEGORY_NAME_LENGTH} characters` }),
  windows: weeklyWindowsSchema().min(1),
  color: hexColorSchema,
});

export const updateCategorySchema = z.object({
  name: z.string().min(1).max(MAX_CATEGORY_NAME_LENGTH, { message: `must be at most ${MAX_CATEGORY_NAME_LENGTH} characters` }).optional(),
  windows: weeklyWindowsSchema().min(1).nullable().optional(),
  color: hexColorSchema,
}).refine(
  (b) => b.name !== undefined || b.windows !== undefined || b.color !== undefined,
  { message: 'name, windows, or color is required' },
);

export const createSubtaskSchema = z.object({
  taskId: z.string().min(1),
  title: titleSchema(),
});
export const updateSubtaskSchema = z.object({
  title: titleSchema().optional(),
  done: z.boolean().optional(),
  sortOrder: sortOrderSchema().optional(),
}).refine(
  (b) => b.title !== undefined || b.done !== undefined || b.sortOrder !== undefined,
  { message: 'title, done, or sortOrder is required' },
);

export const rangeQuerySchema = z.object({
  from: isoDatetime().optional(),
  to: isoDatetime().optional(),
});

export const createCalendarEventSchema = z
  .object({
    title: titleSchema(),
    startsAt: isoDatetime(),
    endsAt: isoDatetime(),
    // 'blocked' = local busy time (relax/personal): busy in the engine, never sent to Google.
    kind: z.enum(['event', 'blocked']).optional(),
  })
  .refine((b) => startsBeforeEnds(b.startsAt, b.endsAt), refineParams(START_BEFORE_END));

export const updateCalendarEventSchema = z
  .object({
    title: titleSchema().optional(),
    startsAt: isoDatetime().optional(),
    endsAt: isoDatetime().optional(),
  })
  .refine((b) => b.title !== undefined || b.startsAt !== undefined || b.endsAt !== undefined, {
    message: 'empty update',
  });

export const createScheduledBlockSchema = z
  .object({ taskId: z.string().min(1), startsAt: isoDatetime(), endsAt: isoDatetime() })
  .refine((b) => startsBeforeEnds(b.startsAt, b.endsAt), refineParams(START_BEFORE_END));

export const updateScheduledBlockSchema = z
  .object({
    startsAt: isoDatetime().optional(),
    endsAt: isoDatetime().optional(),
    pinned: z.boolean().optional(),
  })
  .refine((b) => !(b.startsAt && b.endsAt) || startsBeforeEnds(b.startsAt, b.endsAt), refineParams(START_BEFORE_END));

/** Minimum password length, everywhere a password is set: register, set-password and the admin CLI. */
export const MIN_PASSWORD_LENGTH = 10;

/**
 * At least MIN_PASSWORD_LENGTH UTF-16 code units, as zod 3's `.min()` counted and as the browser's
 * `minLength` and the admin CLI still count. zod 4.5+'s `.min()` counts code points, which would
 * refuse e.g. five emoji that the sign-up form lets through. Reports zod's own too_small issue
 * with no message of its own, so the wording is zod's (or a wording policy's, see errors.ts).
 */
const passwordSchema = z.string().check((ctx) => {
  if (ctx.value.length < MIN_PASSWORD_LENGTH) {
    ctx.issues.push({ code: 'too_small', origin: 'string', minimum: MIN_PASSWORD_LENGTH, inclusive: true, input: ctx.value, continue: true });
  }
});

export const registerSchema = z.object({
  email: z.email(),
  password: passwordSchema,
  inviteCode: z.string().min(1).optional(),
});
export const loginSchema = z.object({
  email: z.email(),
  password: z.string().min(1),
});
export const setPasswordSchema = z.object({ password: passwordSchema });
export const changeEmailSchema = z.object({ email: z.email() });
