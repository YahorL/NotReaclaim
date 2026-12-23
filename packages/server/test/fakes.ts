import { NotFoundError, ConflictError, isDueForRetry, EXPIRED_GRANT_RETENTION_MS } from '@notreclaim/db';
import type {
  Settings, Task, TaskWithSubtasks, Habit, ScheduledBlock, CalendarEvent, User, Category, Subtask, TaskStatus,
  CreateTaskInput, UpdateTaskInput, CreateHabitInput, UpdateHabitInput, UpsertSettingsInput,
  CreateScheduledBlockInput, UpdateScheduledBlockInput, CreateCalendarEventInput, UpdateCalendarEventInput, EditValues,
  CreateCategoryInput, UpdateCategoryInput, CreateSubtaskInput, UpdateSubtaskInput,
} from '@notreclaim/db';
import type {
  OAuthRepository, OAuthGrant, OAuthAuthCode, OAuthAccessToken, OAuthRefreshToken, TokenInput,
} from '@notreclaim/db';
import type { GoogleIdentity } from '@notreclaim/google';
import type { PendingDeleteRef, PendingGoogleDelete, NotHereSlot, CreateNotHereSlotInput, RetryBackoff } from '@notreclaim/db';
import { buildApp, makeAfterMutation, type AppDeps } from '../src/app.js';
import { loadMcpConfig, type McpConfig } from '../src/config.js';
import type { ServiceContext } from '../src/services/context.js';
import type { ToolContext } from '../src/mcp/context.js';
import { createEventBus } from '../src/events.js';
import { createUserLock } from '../src/user-lock.js';
import type { ServerEvent } from '../src/events.js';

const FIXED_NOW = Date.parse('2026-01-05T00:00:00.000Z'); // Monday

/**
 * The DateTime range the real repositories can carry: Prisma's query engine refuses any year outside
 * 0000..9999 (and the client an Invalid Date) before Postgres sees it, so the call throws. Pinned
 * against a real database by packages/db/test/repositories/date-range.test.ts — keep the two in step.
 * The fakes below throw likewise, so a route that passes such a date (POST /schedule/:id/stop read
 * every block up to `new Date('9999-12-31T23:59:59.999Z')`: a 500 on every call in production) fails in this suite too.
 */
const MIN_STORABLE_MS = Date.parse('0000-01-01T00:00:00.000Z');
const MAX_STORABLE_MS = Date.parse('9999-12-31T23:59:59.999Z');
export function assertStorableDate(label: string, value: unknown): void {
  if (!(value instanceof Date)) return;
  const ms = value.getTime();
  if (Number.isNaN(ms) || ms < MIN_STORABLE_MS || ms > MAX_STORABLE_MS) {
    const shown = Number.isNaN(ms) ? 'Invalid Date' : value.toISOString();
    throw new Error(`fake repository: ${label} = ${shown} is outside the DateTime range the real database accepts (0000-01-01..9999-12-31T23:59:59.999Z)`);
  }
}
/** Every Date field of a write's data. */
function assertStorableDates(label: string, data: object): void {
  for (const [key, value] of Object.entries(data)) assertStorableDate(`${label}.${key}`, value);
}

/** Called with the ids of the rows a delete removed, like the schema's onDelete: Cascade to blocks. */
type OnDeleted = (userId: string, ids: string[]) => void;

export function fakeTaskRepo(seed: Task[] = [], onDeleted: OnDeleted = () => {}) {
  // Like the real repository, every row carries its subtasks.
  let rows: TaskWithSubtasks[] = seed.map((t) => ({ subtasks: [], ...t }));
  let n = seed.length;
  const make = (userId: string, data: CreateTaskInput): TaskWithSubtasks => ({
    id: `task-${++n}`, userId, sortOrder: 0,
    dueBy: new Date(0), categoryId: null, notBefore: null, pausedUntil: null,
    status: 'pending', completedAt: null, createdAt: new Date(0), updatedAt: new Date(0),
    subtasks: [],
    ...data,
  });
  return {
    async create(userId: string, data: CreateTaskInput): Promise<Task> {
      assertStorableDates('tasks.create', data);
      const row = make(userId, data); rows.push(row); return row;
    },
    async findById(userId: string, id: string): Promise<TaskWithSubtasks | null> {
      return rows.find((r) => r.id === id && r.userId === userId) ?? null;
    },
    async listByUser(userId: string, opts: { status?: TaskStatus } = {}): Promise<TaskWithSubtasks[]> {
      return rows.filter((r) => r.userId === userId && (!opts.status || r.status === opts.status));
    },
    async update(userId: string, id: string, data: UpdateTaskInput): Promise<Task> {
      assertStorableDates('tasks.update', data);
      const row = rows.find((r) => r.id === id && r.userId === userId);
      if (!row) throw new NotFoundError(`Task ${id}`);
      Object.assign(row, data); return row;
    },
    async delete(userId: string, id: string): Promise<void> {
      const before = rows.length;
      rows = rows.filter((r) => !(r.id === id && r.userId === userId));
      if (rows.length === before) throw new NotFoundError(`Task ${id}`);
      onDeleted(userId, [id]);
    },
    async listCompletedIdsBefore(userId: string, cutoff: Date): Promise<string[]> {
      return rows.filter((r) => r.userId === userId && r.status === 'completed' && r.completedAt != null && r.completedAt < cutoff).map((r) => r.id);
    },
    async purgeCompletedBefore(userId: string, cutoff: Date): Promise<number> {
      const purged = rows.filter((r) => (
        r.userId === userId &&
        r.status === 'completed' &&
        r.completedAt != null &&
        r.completedAt < cutoff
      ));
      rows = rows.filter((r) => !purged.includes(r));
      if (purged.length > 0) onDeleted(userId, purged.map((r) => r.id));
      return purged.length;
    },
  };
}

export function fakeHabitRepo(seed: Habit[] = [], onDeleted: OnDeleted = () => {}) {
  let rows = [...seed];
  let n = seed.length;
  const make = (userId: string, data: CreateHabitInput): Habit => ({
    id: `habit-${++n}`, userId,
    periodType: 'week', preferredStartMinute: null, preferredEndMinute: null,
    status: 'active', createdAt: new Date(0), updatedAt: new Date(0),
    ...data,
  }) as Habit;
  return {
    async create(userId: string, data: CreateHabitInput): Promise<Habit> {
      const row = make(userId, data); rows.push(row); return row;
    },
    async findById(userId: string, id: string): Promise<Habit | null> {
      return rows.find((r) => r.id === id && r.userId === userId) ?? null;
    },
    async listByUser(userId: string): Promise<Habit[]> {
      return rows.filter((r) => r.userId === userId);
    },
    async update(userId: string, id: string, data: UpdateHabitInput): Promise<Habit> {
      const row = rows.find((r) => r.id === id && r.userId === userId);
      if (!row) throw new NotFoundError(`Habit ${id}`);
      Object.assign(row, data); return row;
    },
    async delete(userId: string, id: string): Promise<void> {
      const before = rows.length;
      rows = rows.filter((r) => !(r.id === id && r.userId === userId));
      if (rows.length === before) throw new NotFoundError(`Habit ${id}`);
      onDeleted(userId, [id]);
    },
  };
}

export function fakeSettingsRepo(seed: Settings | null = null) {
  let row = seed;
  return {
    async getByUserId(userId: string): Promise<Settings | null> {
      return row && row.userId === userId ? row : null;
    },
    // Like Prisma's upsert: create from the defaults, or update ONLY the columns sent (a column
    // left out, e.g. requireStartSince, keeps its stored value).
    async upsert(userId: string, data: UpsertSettingsInput): Promise<Settings> {
      row = row && row.userId === userId
        ? { ...row, ...data } as Settings
        : {
          id: 'settings-1', userId, horizonDays: 14, meetingBufferMs: 0, taskBufferMs: 0,
          requireStartToTrack: false, requireStartSince: null, dayStartMinute: 0, fillShortGaps: false,
          createdAt: new Date(0), updatedAt: new Date(0),
          ...data,
        } as Settings;
      return row;
    },
    async update(userId: string, data: Partial<UpsertSettingsInput>): Promise<Settings> {
      if (!row || row.userId !== userId) throw new NotFoundError('Settings not configured');
      row = { ...row, ...data } as Settings;
      return row;
    },
  };
}

/**
 * Every update stamps `updatedAt` with `clock`, like Prisma's @updatedAt — by default the wall
 * clock, as Prisma does (not the app's injected clock: its reads are counted by some tests).
 */
export function fakeScheduledBlockRepo(seed: ScheduledBlock[] = [], clock: () => number = () => Date.now()) {
  let rows = [...seed];
  return {
    async listByUserInRange(userId: string, start: Date, end: Date): Promise<ScheduledBlock[]> {
      assertStorableDates('scheduledBlocks.listByUserInRange', { start, end });
      return rows.filter((b) => b.userId === userId && b.startsAt < end && b.endsAt > start);
    },
    async findById(userId: string, id: string): Promise<ScheduledBlock | null> {
      return rows.find((b) => b.id === id && b.userId === userId) ?? null;
    },
    async create(userId: string, data: CreateScheduledBlockInput): Promise<ScheduledBlock> {
      assertStorableDates('scheduledBlocks.create', data);
      const row = {
        id: `block-${rows.length + 1}`, userId, taskId: null, habitId: null,
        pinned: false, googleEventId: null, googleCalendarId: null, engineKey: null, startedAt: null, stoppedAt: null,
        createdAt: new Date(0), updatedAt: new Date(0), ...data,
      } as ScheduledBlock;
      rows.push(row); return row;
    },
    async update(userId: string, id: string, data: UpdateScheduledBlockInput): Promise<ScheduledBlock> {
      assertStorableDates('scheduledBlocks.update', data);
      const row = rows.find((b) => b.id === id && b.userId === userId);
      if (!row) throw new NotFoundError(`ScheduledBlock ${id}`);
      Object.assign(row, data, { updatedAt: new Date(clock()) }); return row;
    },
    async delete(userId: string, id: string): Promise<void> {
      const before = rows.length;
      rows = rows.filter((b) => !(b.id === id && b.userId === userId));
      if (rows.length === before) throw new NotFoundError(`ScheduledBlock ${id}`);
    },
    async clearGoogleIdsForCalendar(userId: string, googleCalendarId: string): Promise<number> {
      const on = rows.filter((b) => b.userId === userId && b.googleCalendarId === googleCalendarId);
      for (const b of on) Object.assign(b, { googleEventId: null, googleCalendarId: null });
      return on.length;
    },
    /** Test-only: the cascade from a deleted task or habit (not part of the repository). */
    removeWhere(match: (b: ScheduledBlock) => boolean): void {
      rows = rows.filter((b) => !match(b));
    },
  };
}

export function fakeCalendarEventRepo(seed: CalendarEvent[] = []) {
  let rows = [...seed];
  let n = seed.length;
  // Every write gets a later stamp than the one before, like Prisma's @updatedAt (the PATCH route
  // compares it); handed-out rows are copies, like rows off the wire.
  let last = 1_000_000;
  const stamp = () => new Date(++last);
  return {
    async listByUserInRange(userId: string, start: Date, end: Date): Promise<CalendarEvent[]> {
      assertStorableDates('calendarEvents.listByUserInRange', { start, end });
      return rows.filter(
        (e) => e.userId === userId && e.startsAt < end && e.endsAt > start,
      );
    },
    async create(userId: string, data: CreateCalendarEventInput): Promise<CalendarEvent> {
      assertStorableDates('calendarEvents.create', data);
      const row: CalendarEvent = {
        id: `cal-${++n}`, userId, googleCalendarId: null, googleEventId: null,
        source: 'app', kind: 'event',
        createdAt: new Date(0), updatedAt: new Date(0),
        ...data,
      };
      rows.push(row);
      return row;
    },
    async update(userId: string, id: string, data: UpdateCalendarEventInput): Promise<CalendarEvent> {
      assertStorableDates('calendarEvents.update', data);
      const row = rows.find((r) => r.id === id && r.userId === userId);
      if (!row) throw new NotFoundError(`CalendarEvent ${id}`);
      Object.assign(row, data, { updatedAt: stamp() });
      return { ...row };
    },
    /** Like the repository: the row still holds this request's write (stamp AND values), or exactly the pre-edit values. */
    async rewriteOwnEdit(
      userId: string, id: string, expect: { updatedAt: Date; values: EditValues; previous: EditValues },
    ): Promise<CalendarEvent | null> {
      const row = rows.find((r) => r.id === id && r.userId === userId);
      const holds = (v: EditValues) => row != null && row.title === v.title
        && row.startsAt.getTime() === v.startsAt.getTime() && row.endsAt.getTime() === v.endsAt.getTime();
      const own = row != null && row.updatedAt.getTime() === expect.updatedAt.getTime() && holds(expect.values);
      if (!row || !(own || holds(expect.previous))) return null;
      Object.assign(row, expect.values, { updatedAt: stamp() });
      return { ...row };
    },
    async setGoogleIds(userId: string, id: string, googleCalendarId: string, googleEventId: string): Promise<CalendarEvent> {
      const row = rows.find((r) => r.id === id && r.userId === userId);
      if (!row) throw new NotFoundError(`CalendarEvent ${id}`);
      Object.assign(row, { googleCalendarId, googleEventId });
      return row;
    },
    async clearGoogleIds(userId: string, id: string): Promise<CalendarEvent> {
      const row = rows.find((r) => r.id === id && r.userId === userId);
      if (!row) throw new NotFoundError(`CalendarEvent ${id}`);
      Object.assign(row, { googleCalendarId: null, googleEventId: null });
      return row;
    },
    async findById(userId: string, id: string): Promise<CalendarEvent | null> {
      const row = rows.find((r) => r.id === id && r.userId === userId);
      return row ? { ...row } : null; // a snapshot, like a row off the wire
    },
    async delete(userId: string, id: string): Promise<void> {
      const before = rows.length;
      rows = rows.filter((r) => !(r.id === id && r.userId === userId));
      if (rows.length === before) throw new NotFoundError(`CalendarEvent ${id}`);
    },
  };
}

export function fakeCategoryRepo(seed: Category[] = []) {
  let rows = [...seed];
  let n = seed.length;
  const make = (userId: string, data: CreateCategoryInput | Pick<Category, 'name' | 'windows' | 'isDefault'>): Category => ({
    id: `cat-${++n}`, userId, color: null, isDefault: false,
    createdAt: new Date(0), updatedAt: new Date(0), ...data,
  }) as Category;
  return {
    async listByUser(userId: string): Promise<Category[]> {
      return rows
        .filter((r) => r.userId === userId)
        .sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || a.name.localeCompare(b.name));
    },
    async ensureDefault(userId: string): Promise<Category> {
      const found = rows.find((r) => r.userId === userId && r.isDefault);
      if (found) return found;
      const row = make(userId, { name: 'Working Hours', windows: null, isDefault: true });
      rows.push(row); return row;
    },
    async create(userId: string, data: CreateCategoryInput): Promise<Category> {
      const row = make(userId, data); rows.push(row); return row;
    },
    async update(userId: string, id: string, data: UpdateCategoryInput): Promise<Category> {
      const row = rows.find((r) => r.id === id && r.userId === userId);
      if (!row) throw new NotFoundError(`Category ${id}`);
      Object.assign(row, data); return row;
    },
    async delete(userId: string, id: string): Promise<void> {
      const row = rows.find((r) => r.id === id && r.userId === userId);
      if (!row) throw new NotFoundError(`Category ${id}`);
      if (row.isDefault) throw new ConflictError('The default category cannot be deleted');
      rows = rows.filter((r) => r.id !== id);
    },
  };
}

export function fakeSubtaskRepo(seed: Subtask[] = [], taskRepo: { findById(userId: string, id: string): Promise<Task | null> }) {
  let rows = [...seed];
  let n = seed.length;
  const make = (taskId: string, data: CreateSubtaskInput & { sortOrder: number }): Subtask => ({
    id: `sub-${++n}`, taskId, done: false, createdAt: new Date(0), updatedAt: new Date(0), ...data,
  }) as Subtask;
  const owned = async (userId: string, id: string): Promise<Subtask | null> => {
    const row = rows.find((r) => r.id === id);
    if (!row) return null;
    return (await taskRepo.findById(userId, row.taskId)) ? row : null;
  };
  return {
    async create(userId: string, taskId: string, data: CreateSubtaskInput): Promise<Subtask> {
      if (!(await taskRepo.findById(userId, taskId))) throw new NotFoundError(`Task ${taskId}`);
      const taskSubtasks = rows.filter((r) => r.taskId === taskId);
      const maxOrder = taskSubtasks.reduce((m, r) => Math.max(m, r.sortOrder), 0);
      const sortOrder = maxOrder + 1;
      const row = make(taskId, { sortOrder, ...data }); rows.push(row); return row;
    },
    async update(userId: string, id: string, data: UpdateSubtaskInput): Promise<Subtask> {
      const row = await owned(userId, id);
      if (!row) throw new NotFoundError(`Subtask ${id}`);
      Object.assign(row, data); return row;
    },
    async delete(userId: string, id: string): Promise<void> {
      const row = await owned(userId, id);
      if (!row) throw new NotFoundError(`Subtask ${id}`);
      rows = rows.filter((r) => r.id !== id);
    },
  };
}

export function fakeUserRepo(seed: User[] = []) {
  const byId = new Map<string, User>(seed.map((u) => [u.id, u]));
  let n = seed.length;
  const make = (data: Partial<User>): User => ({
    id: `u${++n}`, email: '', passwordHash: null, isAdmin: false, googleId: null,
    googleRefreshToken: null, googleAuthBrokenAt: null, autoScheduledCalendarId: null,
    createdAt: new Date(0), updatedAt: new Date(0), ...data,
  } as User);
  return {
    async findById(id: string) { return byId.get(id) ?? null; },
    async findByEmail(email: string) { return [...byId.values()].find((u) => u.email === email) ?? null; },
    async findByGoogleId(googleId: string) { return [...byId.values()].find((u) => u.googleId === googleId) ?? null; },
    async create(data: Partial<User>) {
      // email and googleId are @unique: the repository turns Prisma's P2002 into a ConflictError.
      const taken = [...byId.values()].some((o) => o.email === data.email || (data.googleId != null && o.googleId === data.googleId));
      if (taken) throw new ConflictError('Unique constraint violation');
      const u = make(data); byId.set(u.id, u); return u;
    },
    // Copy-on-write like Prisma: a row already handed out must NOT change under its holder,
    // or stale-snapshot races become invisible in tests.
    async update(id: string, data: Partial<User>) {
      const u = byId.get(id); if (!u) throw new NotFoundError(`User ${id}`);
      // googleId is @unique: the repository turns Prisma's P2002 into a ConflictError.
      if (data.googleId != null && [...byId.values()].some((o) => o.id !== id && o.googleId === data.googleId)) {
        throw new ConflictError('Unique constraint violation');
      }
      const updated = { ...u, ...data }; byId.set(id, updated); return updated;
    },
    /** Mirrors the repository's compare-and-set link: writes only while the row still matches. */
    async setGoogleLink(id: string, link: { googleId: string; googleRefreshToken: string }, expect: { googleId: string | null; passwordless?: boolean; email?: string }) {
      const u = byId.get(id);
      if (!u || u.googleId !== expect.googleId || (expect.passwordless && u.passwordHash != null)) return false;
      if (expect.email !== undefined && u.email !== expect.email) return false;
      if ([...byId.values()].some((o) => o.id !== id && o.googleId === link.googleId)) throw new ConflictError('Unique constraint violation');
      byId.set(id, { ...u, ...link });
      return true;
    },
    /** Mirrors the repository's conditional updateMany: false when the flag doesn't flip. */
    async setGoogleAuthBroken(id: string, at: Date | null) {
      const u = byId.get(id);
      if (!u) return false;
      const isBroken = u.googleAuthBrokenAt != null;
      if (at === null ? !isBroken : isBroken) return false;
      byId.set(id, { ...u, googleAuthBrokenAt: at });
      return true;
    },
  };
}

export interface FakeInvite {
  code: string;
  /** The address the code is bound to; unset = not bound. */
  email?: string | null;
  maxUses?: number;
  expiresAt?: Date | null;
}

/** Same conditions as the repository's single UPDATE: one that is not met spends nothing. */
export function fakeInviteRepo(seed: ReadonlyArray<FakeInvite> = []) {
  const consumed: string[] = [];
  const rows = new Map(seed.map((i) => [i.code, { email: null, maxUses: 1, expiresAt: null, ...i, usedCount: 0 }]));
  return {
    async tryConsume(code: string, email: string, now: Date, opts: { requireBoundEmail?: boolean } = {}) {
      const row = rows.get(code);
      if (!row || row.usedCount >= row.maxUses) return false;
      if (row.expiresAt && row.expiresAt.getTime() <= now.getTime()) return false;
      if (row.email == null ? opts.requireBoundEmail : row.email.toLowerCase() !== email.toLowerCase()) return false;
      row.usedCount += 1;
      consumed.push(code);
      return true;
    },
    consumed,
  };
}

/**
 * In-memory OAuth repository with the same semantics as the Prisma one (Task 5): a used code or
 * refresh token reports `reused` even when it is also expired, revoked or for the wrong client;
 * an expired one (`expiresAt <= now`) is `invalid` and not consumed; `createGrant` and a rotation
 * are all-or-nothing on a duplicate token hash; revoking deletes the grant's tokens and keeps the
 * first `revokedAt`; `listActiveGrants` flags `expired` and `purgeExpired` deletes as the Prisma one does
 * (oauth-repository.ts). Rows are handed out as copies, like Prisma. The arrays are exposed for
 * assertions only. `createdAt` comes from `now`; ties list the later insert first.
 */
export function fakeOAuthRepo(opts: { now?: () => number } = {}) {
  const clock = opts.now ?? (() => Date.now());
  const grants: OAuthGrant[] = [];
  const authCodes: OAuthAuthCode[] = [];
  const accessTokens: OAuthAccessToken[] = [];
  const refreshTokens: OAuthRefreshToken[] = [];
  let n = 0;
  const id = (prefix: string) => `${prefix}-${++n}`;

  const assertFreshHashes = (pair: { access: TokenInput; refresh: TokenInput }) => {
    if (accessTokens.some((t) => t.tokenHash === pair.access.tokenHash)) throw new Error('Unique constraint failed: access tokenHash');
    if (refreshTokens.some((t) => t.tokenHash === pair.refresh.tokenHash)) throw new Error('Unique constraint failed: refresh tokenHash');
  };
  const addTokens = (grantId: string, pair: { access: TokenInput & { resource: string }; refresh: TokenInput }) => {
    const createdAt = new Date(clock());
    accessTokens.push({ id: id('at'), grantId, createdAt, ...pair.access });
    refreshTokens.push({ id: id('rt'), grantId, createdAt, usedAt: null, ...pair.refresh });
  };
  const deleteTokens = (grantId: string) => {
    for (const list of [accessTokens, refreshTokens]) {
      for (let i = list.length - 1; i >= 0; i--) if (list[i]!.grantId === grantId) list.splice(i, 1);
    }
  };
  /** An unused refresh token of the grant that expires after `at`. */
  const hasValidRefresh = (grantId: string, at: Date) =>
    refreshTokens.some((t) => t.grantId === grantId && t.usedAt === null && t.expiresAt > at);
  const revoke = (grant: OAuthGrant | undefined, now: Date): boolean => {
    if (!grant || grant.revokedAt) return false;
    grant.revokedAt = now;
    deleteTokens(grant.id);
    return true;
  };

  const repo: OAuthRepository = {
    async createAuthCode(data) {
      if (authCodes.some((c) => c.codeHash === data.codeHash)) throw new Error('Unique constraint failed: codeHash');
      authCodes.push({ id: id('code'), usedAt: null, grantId: null, createdAt: new Date(clock()), ...data });
    },
    async redeemAuthCode(codeHash, now) {
      const code = authCodes.find((c) => c.codeHash === codeHash);
      if (code && code.usedAt === null && code.expiresAt > now) {
        code.usedAt = now;
        return { kind: 'ok', code: { ...code } };
      }
      if (code?.usedAt) return { kind: 'reused', grantId: code.grantId };
      return { kind: 'invalid' };
    },
    async createGrant({ userId, clientId, clientName, authCodeId, access, refresh }) {
      const code = authCodes.find((c) => c.id === authCodeId);
      if (!code) throw new NotFoundError(`OAuthAuthCode ${authCodeId}`);
      assertFreshHashes({ access, refresh });
      const grant: OAuthGrant = {
        id: id('grant'), userId, clientId, clientName, createdAt: new Date(clock()), lastUsedAt: null, revokedAt: null,
      };
      grants.push(grant);
      code.grantId = grant.id;
      addTokens(grant.id, { access, refresh });
      return { ...grant };
    },
    async findActiveAccessToken(tokenHash, now) {
      const token = accessTokens.find((t) => t.tokenHash === tokenHash && t.expiresAt > now);
      const grant = token && grants.find((g) => g.id === token.grantId && g.revokedAt === null);
      if (!token || !grant) return null;
      return { grantId: grant.id, userId: grant.userId, clientId: grant.clientId, resource: token.resource, lastUsedAt: grant.lastUsedAt };
    },
    async rotateRefreshToken(tokenHash, clientId, now, next) {
      const token = refreshTokens.find((t) => t.tokenHash === tokenHash);
      const grant = token && grants.find((g) => g.id === token.grantId);
      if (token && grant && token.usedAt === null && token.expiresAt > now && grant.revokedAt === null && grant.clientId === clientId) {
        assertFreshHashes(next); // checked before the mark, so a failed rotation consumes nothing
        token.usedAt = now;
        addTokens(grant.id, next);
        return { kind: 'ok', grant: { ...grant } };
      }
      if (token?.usedAt) return { kind: 'reused', grantId: token.grantId };
      return { kind: 'invalid' };
    },
    async revokeGrant(grantId, now) {
      revoke(grants.find((g) => g.id === grantId), now);
      deleteTokens(grantId); // also when it was already revoked
    },
    async touchGrant(grantId, now) {
      const grant = grants.find((g) => g.id === grantId);
      if (grant) grant.lastUsedAt = now;
    },
    async listActiveGrants(userId, now) {
      return grants
        .map((g, index) => ({ g, index }))
        .filter(({ g }) => g.userId === userId && g.revokedAt === null)
        .sort((a, b) => b.g.createdAt.getTime() - a.g.createdAt.getTime() || b.index - a.index)
        .map(({ g }) => ({ ...g, expired: !hasValidRefresh(g.id, now) }));
    },
    async purgeExpired(now, retentionMs = EXPIRED_GRANT_RETENTION_MS) {
      const cutoff = new Date(now.getTime() - retentionMs);
      const purged = grants.filter((g) => g.revokedAt !== null || (g.createdAt <= cutoff && !hasValidRefresh(g.id, cutoff)));
      for (const g of purged) {
        grants.splice(grants.indexOf(g), 1);
        deleteTokens(g.id); // cascade
        for (const c of authCodes) if (c.grantId === g.id) c.grantId = null; // SetNull
      }
      const remove = <T>(list: T[], gone: (row: T) => boolean) => {
        let count = 0;
        for (let i = list.length - 1; i >= 0; i--) if (gone(list[i]!)) { list.splice(i, 1); count++; }
        return count;
      };
      return {
        grants: purged.length,
        authCodes: remove(authCodes, (c) => c.expiresAt <= now),
        accessTokens: remove(accessTokens, (t) => t.expiresAt <= now),
        refreshTokens: remove(refreshTokens, (t) => t.usedAt !== null && t.expiresAt <= now),
      };
    },
    async revokeGrantForUser(userId, grantId, now) {
      return revoke(grants.find((g) => g.id === grantId && g.userId === userId), now);
    },
  };
  return { ...repo, grants, authCodes, accessTokens, refreshTokens };
}

/** The public origin every MCP test app uses unless a test overrides it. */
/**
 * An in-memory PendingGoogleDeleteRepository with the Postgres one's semantics (unique per user +
 * calendar + event, the first time kept, oldest first, eviction beyond `maxPerUser`). `onEnqueue`
 * runs before each enqueue writes (a test can observe the world then, or throw to fail it).
 */
/** In-memory "not here" markers (NotHereSlotRepository), scoped by user like the real one. */
export function fakeNotHereRepo(seed: NotHereSlot[] = []) {
  let rows: NotHereSlot[] = [...seed];
  let n = 0;
  const createCalls: Array<{ userId: string; data: CreateNotHereSlotInput; opts: { now?: Date; maxPerUser?: number } }> = [];
  return {
    all: () => rows.map((r) => ({ ...r })),
    createCalls,
    async create(userId: string, data: CreateNotHereSlotInput, opts: { now?: Date; maxPerUser?: number } = {}) {
      createCalls.push({ userId, data, opts });
      const row: NotHereSlot = {
        id: data.id ?? `nh-${++n}`, userId, taskId: data.taskId ?? null, habitId: data.habitId ?? null, engineKey: data.engineKey ?? null,
        startsAt: data.startsAt, endsAt: data.endsAt, createdAt: opts.now ?? new Date(),
      };
      rows.push(row);
      return { ...row };
    },
    async listLive(userId: string, now: Date) {
      return rows.filter((r) => r.userId === userId && r.endsAt.getTime() >= now.getTime() - 24 * 3_600_000).map((r) => ({ ...r }));
    },
    async remove(userId: string, id: string) {
      const row = rows.find((r) => r.id === id && r.userId === userId);
      if (!row) throw new NotFoundError(`NotHereSlot ${id} not found`);
      rows = rows.filter((r) => r !== row);
      return { ...row };
    },
  };
}

export function fakePendingDeleteRepo(opts: { onEnqueue?: (userId: string, refs: readonly PendingDeleteRef[]) => void | Promise<void> } = {}) {
  let rows: PendingGoogleDelete[] = [];
  let n = 0;
  const oldestFirst = () => [...rows].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));
  return {
    all: () => oldestFirst(),
    /** `calendarId/eventId` of every entry, oldest first. */
    ids: () => oldestFirst().map((r) => `${r.googleCalendarId}/${r.googleEventId}${r.speculative ? '?' : ''}`),
    onEnqueue: opts.onEnqueue,
    async enqueue(userId: string, refs: readonly PendingDeleteRef[], o: { now?: Date; maxPerUser?: number } = {}) {
      await this.onEnqueue?.(userId, refs);
      const createdAt = o.now ?? new Date();
      for (const r of refs) {
        if (rows.some((x) => x.userId === userId && x.googleCalendarId === r.calendarId && x.googleEventId === r.eventId)) continue;
        rows.push({
          id: `pd-${String(++n).padStart(6, '0')}`, userId, googleCalendarId: r.calendarId, googleEventId: r.eventId,
          speculative: r.speculative ?? false, attempts: 0, lastAttemptAt: null, createdAt,
        });
      }
      if (o.maxPerUser === undefined) return { evicted: [] as PendingGoogleDelete[] };
      const mine = oldestFirst().filter((x) => x.userId === userId);
      const evicted = mine.slice(0, Math.max(0, mine.length - o.maxPerUser));
      rows = rows.filter((x) => !evicted.includes(x));
      return { evicted };
    },
    async listOldest(userId: string, limit: number) {
      return oldestFirst().filter((x) => x.userId === userId).slice(0, limit).map((x) => ({ ...x }));
    },
    async listToTry(userId: string, limit: number, backoff?: RetryBackoff) {
      return oldestFirst().filter((x) => x.userId === userId && (!backoff || isDueForRetry(x, backoff)))
        .sort((a, b) => a.attempts - b.attempts).slice(0, limit).map((x) => ({ ...x }));
    },
    async remove(userId: string, ids: readonly string[]) {
      rows = rows.filter((x) => !(x.userId === userId && ids.includes(x.id)));
    },
    async removeEvents(userId: string, calendarId: string, eventIds: readonly string[]) {
      rows = rows.filter((x) => !(x.userId === userId && x.googleCalendarId === calendarId && eventIds.includes(x.googleEventId)));
    },
    async recordAttempt(userId: string, ids: readonly string[], at: Date = new Date()) {
      for (const x of rows) if (x.userId === userId && ids.includes(x.id)) { x.attempts += 1; x.lastAttemptAt = at; }
    },
    async takeOlderThan(userId: string, cutoff: Date) {
      const old = oldestFirst().filter((x) => x.userId === userId && x.createdAt < cutoff);
      rows = rows.filter((x) => !old.includes(x));
      return old;
    },
    async pendingEventIds(userId: string, calendarId: string, eventIds: readonly string[]) {
      return new Set(rows.filter((x) => x.userId === userId && x.googleCalendarId === calendarId && eventIds.includes(x.googleEventId)).map((x) => x.googleEventId));
    },
  };
}

export const TEST_MCP_PUBLIC_URL = 'https://nr-mcp.t.ts.net';

export interface TestAppOptions {
  tasks?: Task[];
  habits?: Habit[];
  settings?: Settings | null;
  blocks?: ScheduledBlock[];
  calendarEvents?: CalendarEvent[];
  categories?: Category[];
  subtasks?: Subtask[];
  reconcileResult?: AppDeps['replan'] extends (...a: never[]) => Promise<infer R> ? R : never;
  /** When set, every reconcile call records itself and then throws this. */
  reconcileError?: unknown;
  /** Full override of the injected replan (e.g. a real makeReplan over fakes); bypasses reconcileCalls. */
  replan?: AppDeps['replan'];
  webClientUrl?: string;
  /** GOOGLE_REDIRECT_URI; defaults to http://localhost:3000/auth/google/callback. */
  googleRedirectUri?: string;
  accessToken?: string;
  /** Full override of the token lookup — lets a test assert it was never even attempted. */
  getAccessToken?: AppDeps['google']['tokens']['getAccessToken'];
  insertEvent?: AppDeps['google']['client']['insertEvent'];
  deleteEvent?: AppDeps['google']['client']['deleteEvent'];
  patchEvent?: AppDeps['google']['client']['patchEvent'];
  users?: User[];
  registrationMode?: 'closed' | 'invite' | 'open';
  /** Invite codes; a plain string is an unbound single-use one. */
  validInvites?: Array<string | FakeInvite>;
  googleEmailVerified?: boolean;
  /**
   * Who the identity-only Google sign-in (MCP) says signed in; an Error makes the exchange throw
   * it. Only the initial value: change it per call with the returned `setIdentity`.
   */
  identity?: GoogleIdentity | Error;
  /** Awaited on every OAuth code exchange — lets a test hold two link callbacks in flight. */
  exchangeGate?: () => Promise<void>;
  /** Awaited inside the default fake replan, after it records the call — lets a test hold a replan in flight. */
  replanGate?: () => Promise<void>;
  /** The injected clock; defaults to FIXED_NOW. */
  now?: () => number;
  /** The per-user lock the routes take; defaults to a fresh real lock (returned as `withUserLock`). */
  withUserLock?: AppDeps['withUserLock'];
  /**
   * Turns the MCP public surface on. `true` uses the config `loadMcpConfig` derives from
   * TEST_MCP_PUBLIC_URL; an object overrides fields of it. Unset → feature off.
   */
  mcp?: Partial<McpConfig> | true;
  /** The fetch the MCP surface uses (CIMD); the default throws, so a test never reaches the network. */
  mcpFetch?: typeof fetch;
  /** How long an MCP write tool waits for its replan; defaults to 50 ms (production: 8 000). */
  mcpReplanWaitMs?: number;
  /** Captures the app's log output (turns logging on). */
  logStream?: NodeJS.WritableStream;
  onTimezoneFallback?: AppDeps['onTimezoneFallback'];
  googleReachability?: AppDeps['googleReachability'];
  /** The pending-delete list; defaults to a fresh fakePendingDeleteRepo (returned as `pendingDeletes`). */
  pendingDeletes?: ReturnType<typeof fakePendingDeleteRepo>;
  /** "Not here" markers; defaults to a fresh fakeNotHereRepo (returned as `notHere`). */
  notHere?: ReturnType<typeof fakeNotHereRepo>;
}

export function buildTestApp(opts: TestAppOptions = {}) {
  const scheduledBlocks = fakeScheduledBlockRepo(opts.blocks ?? []);
  // Like the schema's onDelete: Cascade, deleting a task or habit removes its blocks.
  const tasks = fakeTaskRepo(opts.tasks ?? [], (userId, ids) =>
    scheduledBlocks.removeWhere((b) => b.userId === userId && b.taskId != null && ids.includes(b.taskId)));
  const subtasks = fakeSubtaskRepo(opts.subtasks ?? [], tasks);
  const habits = fakeHabitRepo(opts.habits ?? [], (userId, ids) =>
    scheduledBlocks.removeWhere((b) => b.userId === userId && b.habitId != null && ids.includes(b.habitId)));
  const settings = fakeSettingsRepo(opts.settings ?? null);
  const calendarEvents = fakeCalendarEventRepo(opts.calendarEvents ?? []);
  const categories = fakeCategoryRepo(opts.categories ?? []);
  const users = fakeUserRepo(opts.users ?? [{
    id: 'u1', email: 'a@example.com', passwordHash: null, isAdmin: false, googleId: 'g-1',
    googleRefreshToken: 'enc', googleAuthBrokenAt: null, autoScheduledCalendarId: null,
    createdAt: new Date(0), updatedAt: new Date(0),
  } as User]);
  const invites = fakeInviteRepo((opts.validInvites ?? []).map((i) => (typeof i === 'string' ? { code: i } : i)));
  const pendingDeletes = opts.pendingDeletes ?? fakePendingDeleteRepo();
  const notHere = opts.notHere ?? fakeNotHereRepo();
  const reconcileCalls: Array<{ userId: string; now: number }> = [];
  const withUserLock = opts.withUserLock ?? createUserLock();
  // Read at exchange time, not captured at build: a helper holding only the built app can sign in as another user.
  let identity: GoogleIdentity | Error = opts.identity ?? { googleUserId: 'g-1', email: 'a@example.com', emailVerified: true };
  const setIdentity = (next: GoogleIdentity | Error): void => { identity = next; };
  const identityCalls: Array<{ code: string; redirectUri: string }> = [];
  const now = opts.now ?? (() => FIXED_NOW);
  const oauth = fakeOAuthRepo({ now });
  const mcp: AppDeps['mcp'] = opts.mcp
    ? {
      config: { ...loadMcpConfig({ MCP_PUBLIC_URL: TEST_MCP_PUBLIC_URL })!, ...(opts.mcp === true ? {} : opts.mcp) },
      fetch: opts.mcpFetch ?? (async () => { throw new Error('no network in tests'); }),
      replanWaitMs: opts.mcpReplanWaitMs ?? 50,
    }
    : undefined;

  const events = createEventBus();
  const emitted: ServerEvent[] = [];
  events.subscribe((e) => emitted.push(e));

  const deps: AppDeps = {
    repos: { settings, tasks, habits, scheduledBlocks, calendarEvents, categories, subtasks, users, invites, oauth, pendingGoogleDeletes: pendingDeletes, notHere },
    google: {
      client: {
        getConsentUrl: (redirectUri, state) =>
          `https://consent.example/auth?redirect_uri=${encodeURIComponent(redirectUri)}&state=${encodeURIComponent(state ?? '')}`,
        insertEvent: opts.insertEvent ?? (async () => { throw new Error('not connected'); }),
        deleteEvent: opts.deleteEvent ?? (async () => { throw new Error('not connected'); }),
        patchEvent: opts.patchEvent ?? (async () => { throw new Error('not connected'); }),
        getIdentityConsentUrl: (redirectUri, state) =>
          `https://consent.example/identity?redirect_uri=${encodeURIComponent(redirectUri)}&state=${encodeURIComponent(state)}`,
        exchangeIdentityCode: async (code, redirectUri) => {
          identityCalls.push({ code, redirectUri });
          if (identity instanceof Error) throw identity;
          return { ...identity };
        },
      },
      tokens: {
        exchangeCodeForLink: async () => {
          if (opts.exchangeGate) await opts.exchangeGate();
          return { email: 'a@example.com', emailVerified: opts.googleEmailVerified ?? true, googleUserId: 'g-1', encryptedRefreshToken: 'enc' };
        },
        getAccessToken: opts.getAccessToken ?? (async () => {
          if (!opts.accessToken) throw new Error('not connected');
          return opts.accessToken;
        }),
      },
    },
    replan: opts.replan ?? (async (userId, now) => {
      reconcileCalls.push({ userId, now });
      if (opts.replanGate) await opts.replanGate();
      if (opts.reconcileError !== undefined) throw opts.reconcileError;
      return opts.reconcileResult ?? { created: 0, updated: 0, deleted: 0, pinned: 0, removed: 0, pinnedSynced: 0, pinnedFailed: 0 };
    }),
    withUserLock,
    events,
    onTimezoneFallback: opts.onTimezoneFallback,
    googleReachability: opts.googleReachability,
    config: { jwtSecret: 'test-secret', googleRedirectUri: opts.googleRedirectUri ?? 'http://localhost:3000/auth/google/callback', webClientUrl: opts.webClientUrl, registrationMode: opts.registrationMode ?? 'open' },
    now,
    mcp,
  };
  const app = buildApp({ ...deps, logStream: opts.logStream });

  return {
    app, deps, settings, tasks, habits, scheduledBlocks, calendarEvents, categories, users, invites, reconcileCalls, emitted, events, withUserLock,
    identityCalls, setIdentity, FIXED_NOW, oauth, pendingDeletes, notHere,
  };
}

/** The context the services run with, over the test app's own deps (lock, replan, event bus). */
export function serviceContext(built: ReturnType<typeof buildTestApp>): ServiceContext {
  return { app: built.app, deps: built.deps, afterMutation: makeAfterMutation(built.app, built.deps) };
}

/** The context an MCP tool runs with, for calling tool functions directly (no transport). */
export function toolContext(built: ReturnType<typeof buildTestApp>, userId = 'u1', replanWaitMs = 50): ToolContext {
  return { ...serviceContext(built), userId, replanWaitMs };
}

export async function tokenFor(app: Awaited<ReturnType<typeof buildTestApp>>['app'], userId = 'u1'): Promise<string> {
  await app.ready();
  return app.jwt.sign({ sub: userId });
}

/** The web Google sign-in's nonce cookie over http (the test app's redirect URI is http). */
export const GOOGLE_STATE_COOKIE = 'nr_google_oauth';

export interface GoogleFlow {
  /** The `state` Google would send back. */
  state: string;
  /** The nonce cookie's value, as the browser holds it. */
  nonce: string;
  /** A `cookie` header carrying the nonce. */
  cookie: { cookie: string };
}

/**
 * Start the web Google sign-in as the browser does (`GET /auth/google`, or `/auth/google/link`
 * with a session `token`) and keep what it hands back: the state inside the consent URL and the
 * nonce cookie.
 */
export async function startGoogleFlow(
  app: Awaited<ReturnType<typeof buildTestApp>>['app'],
  opts: { token?: string; invite?: string } = {},
): Promise<GoogleFlow> {
  const url = opts.token ? '/auth/google/link' : `/auth/google${opts.invite ? `?invite=${encodeURIComponent(opts.invite)}` : ''}`;
  const res = await app.inject({ method: 'GET', url, headers: opts.token ? { authorization: `Bearer ${opts.token}` } : {} });
  if (res.statusCode !== 200) throw new Error(`startGoogleFlow: ${url} answered ${res.statusCode}`);
  const state = new URL(res.json().url as string).searchParams.get('state');
  const nonce = res.cookies.find((c) => c.name === GOOGLE_STATE_COOKIE)?.value;
  if (!state || !nonce) throw new Error('startGoogleFlow: no state or no nonce cookie');
  return { state, nonce, cookie: { cookie: `${GOOGLE_STATE_COOKIE}=${nonce}` } };
}

/** Google's redirect back to `/auth/google/callback` for `flow` (its state and its cookie). */
export function googleCallback(
  app: Awaited<ReturnType<typeof buildTestApp>>['app'],
  flow: GoogleFlow,
  code = 'abc',
) {
  return app.inject({
    method: 'GET',
    url: `/auth/google/callback?${new URLSearchParams({ code, state: flow.state }).toString()}`,
    headers: flow.cookie,
  });
}
