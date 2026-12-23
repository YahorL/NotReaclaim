export type TaskStatus = 'pending' | 'scheduled' | 'backlog' | 'completed' | 'archived';
export type HabitStatus = 'active' | 'paused';

export interface Subtask {
  id: string;
  taskId: string;
  title: string;
  done: boolean;
  sortOrder: number;
}
export interface CreateSubtaskInput {
  taskId: string;
  title: string;
}
export interface UpdateSubtaskInput {
  title?: string;
  done?: boolean;
  sortOrder?: number;
}

export interface Task {
  id: string;
  userId: string;
  title: string;
  priority: number;
  sortOrder: number;
  durationMs: number;
  dueBy: string | null;
  notBefore?: string | null;
  /**
   * Pause after Stop: the rest of the task is not scheduled before this time (set by Stop on a
   * running block; ended by Start on any of its blocks or by Resume). Null or past = not paused.
   */
  pausedUntil?: string | null;
  minChunkMs: number;
  maxChunkMs: number;
  categoryId: string | null;
  status: TaskStatus;
  completedAt: string | null;
  spentMs?: number;
  subtasks?: Subtask[];
  createdAt: string;
  updatedAt: string;
}

export interface Habit {
  id: string;
  userId: string;
  title: string;
  priority: number;
  chunkMs: number;
  perPeriod: number;
  periodType: 'week';
  preferredStartMinute: number | null;
  preferredEndMinute: number | null;
  eligibleDays: number[];
  status: HabitStatus;
  createdAt: string;
  updatedAt: string;
}

export interface WorkingHour {
  weekday: number;
  startMinute: number;
  endMinute: number;
}

export interface Category {
  id: string;
  userId: string;
  name: string;
  windows: WorkingHour[] | null;
  color: string | null;
  isDefault: boolean;
}

export interface CreateCategoryInput {
  name: string;
  windows: WorkingHour[];
  color?: string | null;
}
export interface UpdateCategoryInput {
  name?: string;
  windows?: WorkingHour[] | null;
  color?: string | null;
}

export interface Settings {
  id: string;
  userId: string;
  timezone: string;
  workingHours: WorkingHour[];
  horizonDays: number;
  defaultMinChunkMs: number;
  defaultMaxChunkMs: number;
  meetingBufferMs?: number;
  taskBufferMs?: number;
  requireStartToTrack?: boolean;
  /** Visual planner day boundary, minutes past local midnight (0 = midnight). */
  dayStartMinute?: number;
  /** Fill short gaps with shorter task pieces (never below a task's min chunk). */
  fillShortGaps?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface ScheduledBlock {
  id: string;
  userId: string;
  title: string;
  startsAt: string;
  endsAt: string;
  taskId: string | null;
  habitId: string | null;
  pinned: boolean;
  engineKey: string | null;
  startedAt?: string | null;
  /** Ended early (Stop, a hand-over, or its task completed): not running, though its end may still be ahead. */
  stoppedAt?: string | null;
}

/**
 * POST /schedule/:id/stop's answer: the stopped block, plus the pause after Stop THIS Stop set on
 * its task (ISO), or null when it paused nothing (it did not shorten the block, or the task has
 * nothing left). The "paused" toast follows it.
 */
export type StopBlockResult = ScheduledBlock & { taskPausedUntil: string | null };

/**
 * PATCH /schedule/:id's answer when it removed the block instead of updating it: unpinning a
 * hand-placed task block that was never Started and has not begun (the replan re-places its time).
 */
export interface RemovedBlock {
  id: string;
  removed: true;
}

export interface PreviewBlock {
  id: string;                 // e.g. "task:<id>:0"
  sourceType: 'task' | 'habit';
  sourceId: string;
  title: string;
  start: number;              // epoch ms
  end: number;                // epoch ms
}

export interface UnscheduledItem {
  sourceType: 'task' | 'habit';
  sourceId: string;
  title: string;
  reason: string;
  remainingMs: number;        // work time that could not be placed
}

/**
 * A "not here" marker whose slot is still ahead (GET /schedule/not-here), soonest first. Its id is
 * the removed block's id; Undo is `DELETE /schedule/not-here/:id`.
 */
export interface SkippedSlot {
  id: string;
  taskId: string | null;
  habitId: string | null;
  /** The task's or habit's current title. */
  title: string;
  startsAt: string;           // ISO
  endsAt: string;             // ISO
  createdAt: string;          // ISO
}

export interface SchedulePreview {
  blocks: PreviewBlock[];
  unscheduled: UnscheduledItem[];
}

export interface CalendarEvent {
  id: string;
  userId: string;
  title: string;
  startsAt: string;           // ISO
  endsAt: string;             // ISO
  googleCalendarId: string | null;
  googleEventId: string | null;
  /** 'app' events were created here and are editable; 'google' events mirror the remote calendar (read-only). */
  source: 'app' | 'google';
  /**
   * 'blocked' entries are local busy time (relax/personal) that never syncs to Google.
   * Optional: rows written before the kind column existed, and older fixtures, read as
   * undefined and are treated as plain events.
   */
  kind?: 'event' | 'blocked';
}

export interface ReconcileResult {
  created: number;
  updated: number;
  deleted: number;
  pinned: number;
  removed: number;
  /** Google writes made for pinned blocks; absent from responses written before Review 27b. */
  pinnedSynced?: number;
  /** Pinned blocks whose Google write failed this cycle; absent from older responses. */
  pinnedFailed?: number;
  /** Engine blocks that got their first Google event this cycle; absent from older responses. */
  attached?: number;
  /** Engine blocks whose Google insert failed this cycle (retried next cycle); absent from older responses. */
  attachFailed?: number;
  /** The plan was made without Google (it could not be reached): changes sync when it is back. */
  googleDeferred?: boolean;
}

export interface CreateTaskInput {
  title: string;
  priority: number;
  sortOrder?: number;
  durationMs: number;
  dueBy?: string | null;
  notBefore?: string | null;
  minChunkMs: number;
  maxChunkMs: number;
  categoryId?: string | null;
}
/** `pausedUntil: null` is Resume (the server accepts only null: Stop alone sets a pause). */
export type UpdateTaskInput = Partial<CreateTaskInput> & { status?: TaskStatus; pausedUntil?: null };

export interface CreateHabitInput {
  title: string;
  priority: number;
  chunkMs: number;
  perPeriod: number;
  eligibleDays: number[];
  periodType?: 'week';
  preferredStartMinute?: number | null;
  preferredEndMinute?: number | null;
}
export type UpdateHabitInput = Partial<CreateHabitInput> & { status?: HabitStatus };

export interface SettingsInput {
  timezone: string;
  workingHours: WorkingHour[];
  horizonDays?: number;
  defaultMinChunkMs: number;
  defaultMaxChunkMs: number;
  meetingBufferMs?: number;
  taskBufferMs?: number;
  requireStartToTrack?: boolean;
  dayStartMinute?: number;
  fillShortGaps?: boolean;
}

export interface UpdateScheduledBlockInput {
  startsAt?: string;
  endsAt?: string;
  pinned?: boolean;
}

export interface CreateCalendarEventInput { title: string; startsAt: string; endsAt: string; kind?: 'event' | 'blocked'; }
export interface UpdateCalendarEventInput { title?: string; startsAt?: string; endsAt?: string; }
export interface CreateScheduledBlockInput { taskId: string; startsAt: string; endsAt: string; }

/** Health of the Google Calendar link. `brokenAt` is set once a token refresh was rejected. */
export interface GoogleStatus {
  connected: boolean;
  brokenAt: string | null;
  /** Since when Google Calendar could not be used (plans are made without it; changes wait); absent from older servers. */
  unreachableSince?: string | null;
}

/** An OAuth grant (e.g. Claude) in Settings → Connected apps. `clientHost` is the client id's host, or a static client's raw id. */
export interface ConnectedApp {
  id: string;
  clientName: string;
  clientHost: string;
  createdAt: string;
  lastUsedAt: string | null;
  /** Its refresh token expired (idle past 30 days): the client must reconnect; Remove deletes the row. */
  expired: boolean;
}
