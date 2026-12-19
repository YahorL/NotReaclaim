export { prisma } from './client.js';
export type { PrismaClient } from './client.js';
export { NotFoundError, ConflictError } from './errors.js';
export { PRIORITY_BUCKETS, priorityBucket, bucketPriority } from './priority.js';
export type { PriorityBucket } from './priority.js';
// Mappers are exported only via the `@notreclaim/db/mappers` subpath, so they can be imported without loading the Prisma client.

export { createUserRepository } from './repositories/user-repository.js';
export type { UserRepository, CreateUserInput, UpdateUserInput } from './repositories/user-repository.js';
export { createSettingsRepository } from './repositories/settings-repository.js';
export type { SettingsRepository, UpsertSettingsInput, UpdateSettingsInput } from './repositories/settings-repository.js';
export { createCalendarEventRepository } from './repositories/calendar-event-repository.js';
export type { CalendarEventRepository, CreateCalendarEventInput, UpsertCalendarEventInput, UpdateCalendarEventInput, EditValues } from './repositories/calendar-event-repository.js';
export { createTaskRepository } from './repositories/task-repository.js';
export type { TaskRepository, CreateTaskInput, UpdateTaskInput } from './repositories/task-repository.js';
export { createCategoryRepository } from './repositories/category-repository.js';
export type { CategoryRepository, CreateCategoryInput, UpdateCategoryInput } from './repositories/category-repository.js';
export { createHabitRepository } from './repositories/habit-repository.js';
export type { HabitRepository, CreateHabitInput, UpdateHabitInput } from './repositories/habit-repository.js';
export { createScheduledBlockRepository } from './repositories/scheduled-block-repository.js';
export type { ScheduledBlockRepository, CreateScheduledBlockInput, UpdateScheduledBlockInput } from './repositories/scheduled-block-repository.js';
export { createCalendarSyncStateRepository } from './repositories/calendar-sync-state-repository.js';
export type { CalendarSyncStateRepository, UpsertSyncStateInput } from './repositories/calendar-sync-state-repository.js';
export { createSubtaskRepository } from './repositories/subtask-repository.js';
export type { SubtaskRepository, CreateSubtaskInput, UpdateSubtaskInput } from './repositories/subtask-repository.js';
export type { TaskWithSubtasks } from './repositories/task-repository.js';
export { createInviteCodeRepository } from './repositories/invite-code-repository.js';
export type { InviteCodeRepository, CreateInviteCodeInput } from './repositories/invite-code-repository.js';
export { createPendingGoogleDeleteRepository, isDueForRetry } from './repositories/pending-google-delete-repository.js';
export type { PendingGoogleDeleteRepository, PendingDeleteRef, EnqueueOptions, RetryBackoff } from './repositories/pending-google-delete-repository.js';
export { createNotHereSlotRepository, NOT_HERE_GRACE_MS } from './repositories/not-here-slot-repository.js';
export type { NotHereSlotRepository, CreateNotHereSlotInput } from './repositories/not-here-slot-repository.js';
export { createOAuthRepository, EXPIRED_GRANT_RETENTION_MS } from './repositories/oauth-repository.js';
export type { OAuthRepository, TokenInput, RedeemResult, RotateResult, ListedGrant, OAuthPurgeCounts } from './repositories/oauth-repository.js';

// Re-export Prisma model types and enums so consumers can type rows without
// importing the Prisma client runtime.
export type {
  User,
  Settings,
  CalendarEvent,
  Task,
  Subtask,
  Category,
  Habit,
  ScheduledBlock,
  CalendarSyncState,
  PendingGoogleDelete,
  NotHereSlot,
  InviteCode,
  OAuthGrant,
  OAuthAuthCode,
  OAuthAccessToken,
  OAuthRefreshToken,
  CalendarEventSource,
  CalendarEventKind,
  TaskStatus,
  HabitStatus,
  HabitPeriod,
  Prisma,
} from '@prisma/client';
