import type {
  User,
  ScheduledBlock,
  CreateScheduledBlockInput,
  UpdateScheduledBlockInput,
  Settings,
  Task,
  CalendarSyncState,
  UpsertSyncStateInput,
  UpsertCalendarEventInput,
  PendingGoogleDelete,
  PendingDeleteRef,
  RetryBackoff,
} from '@notreclaim/db';
import { isDueForRetry } from '@notreclaim/db';
import type { SchedulingRepositories } from '@notreclaim/core';
import type {
  GoogleClient,
  GoogleEventWrite,
  GoogleIdentity,
  GoogleTokens,
  ListEventsArgs,
  ListEventsResult,
} from '../src/client.js';
import { GoogleApiError, SyncTokenExpiredError } from '../src/errors.js';

/** One event in FakeGoogleClient's opt-in store. */
export interface FakeStoredEvent extends Omit<GoogleEventWrite, 'status'> {
  /** Last-modification stamp (ms), set on every write when the client's `clock` is set. */
  updated?: number;
  id: string;
  calendarId: string;
  status: 'confirmed' | 'cancelled';
  /** Fields the app never sends (description, location…): a PUT drops them, a PATCH keeps them. */
  extra: Record<string, unknown>;
}

export function makeUser(over: Partial<User> = {}): User {
  return {
    id: 'u1',
    email: 'a@example.com',
    passwordHash: null,
    isAdmin: false,
    googleId: null,
    googleRefreshToken: null,
    googleAuthBrokenAt: null,
    autoScheduledCalendarId: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...over,
  };
}

/** Scriptable fake Google client. */
export class FakeGoogleClient implements GoogleClient {
  refreshResponses: Array<{ accessToken: string; expiresAt: number }> = [];
  /** When set, every refreshAccessToken call throws it (e.g. a revoked grant). */
  refreshError: Error | null = null;
  /** When set, refreshes park here until it resolves — lets a test overlap two refreshes. */
  refreshGate: Promise<void> | null = null;
  listQueue: Array<ListEventsResult | 'GONE'> = [];
  refreshCalls = 0;
  listCalls: ListEventsArgs[] = [];

  getConsentUrl(): string {
    return 'https://consent.example/auth';
  }

  async exchangeCode(): Promise<GoogleTokens> {
    return {
      refreshToken: 'refresh-1',
      accessToken: 'access-initial',
      expiresAt: 0,
      googleUserId: 'g-123',
      email: 'a@example.com',
      emailVerified: true,
    };
  }

  getIdentityConsentUrl(): string {
    return 'https://consent.example/identity';
  }

  async exchangeIdentityCode(): Promise<GoogleIdentity> {
    return { googleUserId: 'g-123', email: 'a@example.com', emailVerified: true };
  }

  async refreshAccessToken(): Promise<{ accessToken: string; expiresAt: number }> {
    this.refreshCalls += 1;
    if (this.refreshGate) await this.refreshGate;
    if (this.refreshError) throw this.refreshError;
    return this.refreshResponses.shift() ?? { accessToken: 'access-refreshed', expiresAt: 0 };
  }

  /**
   * Opt-in outage switch: while set, EVERY Calendar call (listing, calendar get/create, insert,
   * update, patch, delete) throws it before doing anything — e.g. a GoogleTimeoutError or a
   * GoogleNetworkError: Google cannot be reached. Token refreshes are the token provider's business.
   */
  unreachable: Error | null = null;
  /** Opt-in: stamp stored events' `updated` with this clock on every write, and list it (drift's arbitration). */
  eventClock: (() => number) | null = null;
  /** Opt-in: an unscripted store-mode listing keeps only events overlapping [timeMin, timeMax), as Google does. */
  filterListingWindow = false;

  private guard(): void {
    if (this.unreachable) throw this.unreachable;
  }

  /** The user, in Google Calendar: moves a stored event (stamps `updated`). */
  userMove(calendarId: string, id: string, start: number, end: number): void {
    const existing = this.stored.get(`${calendarId}/${id}`);
    if (!existing) throw new Error(`no stored event ${calendarId}/${id}`);
    Object.assign(existing, { startDateTime: new Date(start).toISOString(), endDateTime: new Date(end).toISOString() });
    this.stamp(existing);
  }

  /** The user, in Google Calendar: deletes a stored event (stamps `updated`). */
  userDelete(calendarId: string, id: string): void {
    const existing = this.stored.get(`${calendarId}/${id}`);
    if (!existing) throw new Error(`no stored event ${calendarId}/${id}`);
    existing.status = 'cancelled';
    this.stamp(existing);
  }

  private stamp(event: FakeStoredEvent): void {
    if (this.eventClock) event.updated = this.eventClock();
  }

  /** Calendars deleted in Google: listing one fails like Google does, and calendarExists says no. */
  goneCalendars = new Set<string>();
  /** How a listing of a gone calendar fails: 404, or 410 (which the real client reports as SyncTokenExpiredError). */
  goneCalendarListing: 'notFound' | 'gone' = 'notFound';
  /** When set, every listing throws it. */
  listFailure: Error | null = null;
  /** calendarExists' answer: a boolean, an error to throw, or null = "not in goneCalendars". */
  calendarExistsAnswer: boolean | Error | null = null;
  calendarExistsCalls: string[] = [];
  createCalendarFailure: Error | null = null;

  async calendarExists(_accessToken: string, calendarId: string): Promise<boolean> {
    this.calendarExistsCalls.push(calendarId);
    this.guard();
    const answer = this.calendarExistsAnswer;
    if (answer instanceof Error) throw answer;
    return answer ?? !this.goneCalendars.has(calendarId);
  }

  async listEvents(args: ListEventsArgs): Promise<ListEventsResult> {
    this.listCalls.push(args);
    this.guard();
    if (this.listFailure) throw this.listFailure;
    if (this.goneCalendars.has(args.calendarId)) {
      if (this.goneCalendarListing === 'gone') throw new SyncTokenExpiredError();
      throw new GoogleApiError(404, 'Not Found', 'notFound', 'global');
    }
    const next = this.listQueue.shift();
    // Store mode with nothing scripted: list the calendar's live events, as Google would.
    if (next === undefined && this.eventStore) {
      const lo = args.timeMin ? Date.parse(args.timeMin) : -Infinity;
      const hi = args.timeMax ? Date.parse(args.timeMax) : Infinity;
      const inWindow = (e: FakeStoredEvent) => !this.filterListingWindow
        || (Date.parse(e.endDateTime) > lo && Date.parse(e.startDateTime) < hi);
      return {
        events: this.liveEvents(args.calendarId).filter(inWindow).map((e) => ({
          id: e.id, status: 'confirmed', summary: e.summary,
          start: { dateTime: e.startDateTime }, end: { dateTime: e.endDateTime },
          ...(e.updated != null ? { updated: new Date(e.updated).toISOString() } : {}),
        })),
      };
    }
    if (next === undefined) return { events: [] };
    if (next === 'GONE') throw new SyncTokenExpiredError();
    return next;
  }

  createdCalendars: string[] = [];
  insertedEvents: Array<{ calendarId: string; event: GoogleEventWrite; id?: string }> = [];
  updatedEvents: Array<{ calendarId: string; googleEventId: string; event: GoogleEventWrite }> = [];
  patchedEvents: Array<{ calendarId: string; googleEventId: string; event: GoogleEventWrite }> = [];
  deletedEvents: Array<{ calendarId: string; googleEventId: string }> = [];
  private insertCount = 0;

  /**
   * Opt-in Google-like event store (null = the legacy scripted fake, which ignores client-chosen
   * ids and hands out `g-evt-N`). In store mode an insert honours its id and answers 409 on an
   * id the calendar already holds; a write to an unknown id answers 404; a delete cancels the
   * event; and an unscripted listing lists the live events. The two Google behaviours the docs
   * leave open are switches: whether a DELETED event's id stays reserved (409 on re-insert), and
   * what a PUT/PATCH to a deleted event does — 404, 410, un-cancel it (with status confirmed in
   * the body), or answer 200 and leave it cancelled.
   */
  eventStore: { reserveDeletedIds: boolean; writeToDeleted: 'notFound' | 'gone' | 'revives' | 'staysCancelled' } | null = null;
  private stored = new Map<string, FakeStoredEvent>();
  private generated = 0;

  liveEvents(calendarId: string): FakeStoredEvent[] {
    return [...this.stored.values()].filter((e) => e.calendarId === calendarId && e.status === 'confirmed');
  }

  /** A user's edit in Google: adds fields the app never sends to a stored event. */
  editInGoogle(calendarId: string, id: string, fields: Record<string, unknown>): void {
    const existing = this.stored.get(`${calendarId}/${id}`);
    if (!existing) throw new Error(`no stored event ${calendarId}/${id}`);
    existing.extra = { ...existing.extra, ...fields };
  }

  liveEvent(calendarId: string, id: string): FakeStoredEvent | undefined {
    return this.liveEvents(calendarId).find((e) => e.id === id);
  }

  /**
   * Store mode: what Google does with a PUT/PATCH to `id` (throws, or applies the write). A PUT
   * replaces the whole event (fields absent from the body, `extra`, are dropped); a PATCH merges.
   */
  private writeStored(calendarId: string, id: string, event: GoogleEventWrite, method: 'PUT' | 'PATCH'): void {
    const existing = this.stored.get(`${calendarId}/${id}`);
    if (!existing) throw new GoogleApiError(404, 'Not Found', 'notFound', 'global');
    if (existing.status === 'cancelled') {
      const mode = this.eventStore!.writeToDeleted;
      if (mode === 'notFound') throw new GoogleApiError(404, 'Not Found', 'notFound', 'global');
      if (mode === 'gone') throw new GoogleApiError(410, 'Resource has been deleted', 'deleted', 'global');
      const { status, ...fields } = event;
      Object.assign(existing, fields, mode === 'revives' && status === 'confirmed' ? { status: 'confirmed' } : {});
      if (method === 'PUT') existing.extra = {};
      this.stamp(existing);
      return;
    }
    const { status: _status, ...fields } = event;
    Object.assign(existing, fields);
    if (method === 'PUT') existing.extra = {};
    this.stamp(existing);
  }

  async createCalendar(_accessToken: string, summary: string): Promise<{ calendarId: string }> {
    this.guard();
    if (this.createCalendarFailure) throw this.createCalendarFailure;
    this.createdCalendars.push(summary);
    const n = this.createdCalendars.length;
    return { calendarId: n === 1 ? 'cal-auto' : `cal-auto-${n}` };
  }

  /**
   * Opt-in failure hook: return an error to make that insert throw it (e.g. a 429). A failed
   * insert is not recorded and consumes no `g-evt-N` id, as Google would issue none.
   */
  insertFailure: ((event: GoogleEventWrite) => Error | undefined) | null = null;

  async insertEvent(
    _accessToken: string, calendarId: string, event: GoogleEventWrite, opts?: { id?: string },
  ): Promise<{ googleEventId: string }> {
    this.guard();
    const failure = this.insertFailure?.(event);
    if (failure) throw failure;
    if (this.eventStore) {
      const id = opts?.id ?? `gen${++this.generated}`;
      const existing = this.stored.get(`${calendarId}/${id}`);
      if (existing && (existing.status === 'confirmed' || this.eventStore.reserveDeletedIds)) {
        throw new GoogleApiError(409, 'The requested identifier already exists.', 'duplicate', 'global');
      }
      this.insertedEvents.push({ calendarId, event, ...(opts?.id ? { id: opts.id } : {}) });
      const { status: _status, ...fields } = event;
      const stored: FakeStoredEvent = { ...fields, id, calendarId, status: 'confirmed', extra: {} };
      this.stamp(stored);
      this.stored.set(`${calendarId}/${id}`, stored);
      return { googleEventId: id };
    }
    this.insertCount += 1;
    this.insertedEvents.push({ calendarId, event, ...(opts?.id ? { id: opts.id } : {}) });
    return { googleEventId: `g-evt-${this.insertCount}` };
  }

  /**
   * Opt-in hook, awaited at the top of every updateEvent before it is recorded: lets a test act
   * while a PUT is "in flight" (e.g. commit a route write in the middle of an apply).
   */
  onUpdateEvent: ((googleEventId: string) => void | Promise<void>) | null = null;

  async updateEvent(_accessToken: string, calendarId: string, googleEventId: string, event: GoogleEventWrite): Promise<void> {
    this.guard();
    await this.onUpdateEvent?.(googleEventId);
    if (this.eventStore) this.writeStored(calendarId, googleEventId, event, 'PUT');
    this.updatedEvents.push({ calendarId, googleEventId, event });
  }

  async patchEvent(_accessToken: string, calendarId: string, googleEventId: string, event: GoogleEventWrite): Promise<void> {
    this.guard();
    if (this.eventStore) this.writeStored(calendarId, googleEventId, event, 'PATCH');
    this.patchedEvents.push({ calendarId, googleEventId, event });
  }

  /** Store mode: cancels the event; an unknown id is no error (the real client treats 404/410 as done). */
  async deleteEvent(_accessToken: string, calendarId: string, googleEventId: string): Promise<void> {
    this.guard();
    const existing = this.stored.get(`${calendarId}/${googleEventId}`);
    if (existing && existing.status === 'confirmed') {
      existing.status = 'cancelled';
      this.stamp(existing);
    }
    this.deletedEvents.push({ calendarId, googleEventId });
  }
}

/** In-memory UserRepository fake (the subset the token service uses). */
export function fakeUserRepo(seed: User[] = []) {
  const usersById = new Map<string, User>(seed.map((u) => [u.id, u]));
  return {
    updateCalls: 0,
    async findById(id: string): Promise<User | null> {
      return usersById.get(id) ?? null;
    },
    async findByGoogleId(googleId: string): Promise<User | null> {
      return [...usersById.values()].find((u) => u.googleId === googleId) ?? null;
    },
    async update(id: string, data: Partial<User>): Promise<User> {
      this.updateCalls += 1;
      const existing = usersById.get(id);
      if (!existing) throw new Error(`user ${id} not found`);
      const updated = { ...existing, ...data };
      usersById.set(id, updated);
      return updated;
    },
    /** Mirrors the repository's conditional updateMany: false when the flag doesn't flip. */
    async setGoogleAuthBroken(id: string, at: Date | null): Promise<boolean> {
      const existing = usersById.get(id);
      if (!existing) return false;
      const isBroken = existing.googleAuthBrokenAt != null;
      if (at === null ? !isBroken : isBroken) return false;
      usersById.set(id, { ...existing, googleAuthBrokenAt: at });
      return true;
    },
  };
}

export function makeSyncState(over: Partial<CalendarSyncState> = {}): CalendarSyncState {
  return {
    id: 'ss1',
    userId: 'u1',
    googleCalendarId: 'primary',
    syncToken: null,
    lastSyncedAt: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...over,
  };
}

export function fakeSyncStateRepo(initial: CalendarSyncState | null = null) {
  let state = initial;
  const upserts: UpsertSyncStateInput[] = [];
  return {
    async getByCalendar(): Promise<CalendarSyncState | null> {
      return state;
    },
    async upsert(userId: string, googleCalendarId: string, data: UpsertSyncStateInput): Promise<CalendarSyncState> {
      upserts.push(data);
      state = makeSyncState({ userId, googleCalendarId, syncToken: data.syncToken ?? null, lastSyncedAt: data.lastSyncedAt ?? null });
      return state;
    },
    upserts,
  };
}

/** A stored calendar row, reduced to what the sync engine can observe. */
interface FakeCalendarRow extends UpsertCalendarEventInput {
  source: 'app' | 'google';
  /** Last write; only the listedAt guard reads it. */
  updatedAt?: Date;
}

/**
 * In-memory CalendarEventRepository fake. Rows carry `source` and follow the real
 * repository's contract: an upsert onto an existing row keeps that row's source
 * (an app event written back to Google stays 'app'), and the mirrored purge only
 * removes 'google' rows.
 */
export function fakeEventsRepo(seed: FakeCalendarRow[] = []) {
  let rows: FakeCalendarRow[] = [...seed];
  const upserted: UpsertCalendarEventInput[][] = [];
  const deleted: string[][] = [];
  const clearedCalendars: string[] = [];
  const listedAt: Array<Date | undefined> = [];
  return {
    /** Like the repository: an app row last written at or after `listedAt` is not overwritten. */
    async upsertMany(_userId: string, events: UpsertCalendarEventInput[], opts: { listedAt?: Date } = {}): Promise<void> {
      upserted.push(events);
      listedAt.push(opts.listedAt);
      for (const e of events) {
        const existing = rows.find(
          (r) => r.googleCalendarId === e.googleCalendarId && r.googleEventId === e.googleEventId,
        );
        const guarded = existing?.source === 'app' && opts.listedAt != null && existing.updatedAt != null
          && existing.updatedAt.getTime() >= opts.listedAt.getTime();
        if (existing && !guarded) Object.assign(existing, e); // never touches `source`
        else if (!existing) rows.push({ ...e, source: 'google' });
      }
    },
    async deleteByGoogleEventIds(_userId: string, googleCalendarId: string, ids: string[]): Promise<void> {
      deleted.push(ids);
      rows = rows.filter((r) => !(r.googleCalendarId === googleCalendarId && ids.includes(r.googleEventId)));
    },
    async deleteMirroredByCalendar(_userId: string, googleCalendarId: string): Promise<void> {
      clearedCalendars.push(googleCalendarId);
      rows = rows.filter((r) => !(r.googleCalendarId === googleCalendarId && r.source === 'google'));
    },
    all(): FakeCalendarRow[] {
      return [...rows];
    },
    upserted,
    deleted,
    clearedCalendars,
    listedAt,
  };
}

/** Minimal access-token provider for sync tests. */
export function fakeTokenProvider(token = 'access-token') {
  return { async getAccessToken(): Promise<string> { return token; } };
}

export function makeScheduledBlock(over: Partial<ScheduledBlock> = {}): ScheduledBlock {
  return {
    id: 'blk1',
    userId: 'u1',
    taskId: 't1',
    habitId: null,
    title: 'Focus',
    startsAt: new Date('2026-01-05T09:00:00.000Z'),
    endsAt: new Date('2026-01-05T09:30:00.000Z'),
    pinned: false,
    googleEventId: null,
    googleCalendarId: null,
    engineKey: null,
    startedAt: null, stoppedAt: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...over,
  };
}

/** Opt-in realism for concurrency tests; the defaults keep the historical live-reference behaviour. */
export interface FakeBlockStoreOptions {
  /** Reads hand out COPIES (a snapshot, like rows off the wire), so a later write cannot change what a reader holds. */
  snapshotReads?: boolean;
  /** Every update stamps `updatedAt = new Date(clock())` when it RUNS, like Prisma's @updatedAt. */
  clock?: () => number;
  /**
   * Like the real repository: listByUserInRange filters by overlap with [start, end); a create
   * whose engine key another row holds is refused (ConflictError, the unique (userId, engineKey)
   * index); update/delete of a missing row throw NotFoundError; a create stamps createdAt/updatedAt
   * with `clock` too.
   */
  realistic?: boolean;
}

const named = (name: string, message: string) => Object.assign(new Error(message), { name });

/** Stateful in-memory ScheduledBlock repository (reflects mutations). */
export function fakeScheduledBlockStore(seed: ScheduledBlock[] = [], opts: FakeBlockStoreOptions = {}) {
  let blocks = [...seed];
  let counter = seed.length;
  const read = (): ScheduledBlock[] => (opts.snapshotReads ? blocks.map((b) => ({ ...b })) : [...blocks]);
  return {
    async listByUserInRange(_userId?: string, start?: Date, end?: Date): Promise<ScheduledBlock[]> {
      if (!opts.realistic || !start || !end) return read();
      return read().filter((b) => b.startsAt < end && b.endsAt > start);
    },
    async create(userId: string, data: CreateScheduledBlockInput): Promise<ScheduledBlock> {
      if (opts.realistic && data.engineKey && blocks.some((b) => b.engineKey === data.engineKey)) {
        throw named('ConflictError', `engine key ${data.engineKey} is taken`);
      }
      counter += 1;
      const block = makeScheduledBlock({
        id: `blk-${counter}`,
        userId,
        taskId: data.taskId ?? null,
        habitId: data.habitId ?? null,
        title: data.title,
        startsAt: data.startsAt,
        endsAt: data.endsAt,
        pinned: data.pinned ?? false,
        googleEventId: data.googleEventId ?? null,
        googleCalendarId: data.googleCalendarId ?? null,
        engineKey: data.engineKey ?? null,
        ...(opts.realistic && opts.clock ? { createdAt: new Date(opts.clock()), updatedAt: new Date(opts.clock()) } : {}),
      });
      blocks.push(block);
      return block;
    },
    async update(_userId: string, id: string, data: UpdateScheduledBlockInput): Promise<ScheduledBlock> {
      const block = blocks.find((b) => b.id === id);
      if (!block) throw opts.realistic ? named('NotFoundError', `block ${id} not found`) : new Error(`block ${id} not found`);
      Object.assign(block, data, opts.clock ? { updatedAt: new Date(opts.clock()) } : {});
      return opts.snapshotReads ? { ...block } : block;
    },
    async delete(_userId: string, id: string): Promise<void> {
      if (opts.realistic && !blocks.some((b) => b.id === id)) throw named('NotFoundError', `block ${id} not found`);
      blocks = blocks.filter((b) => b.id !== id);
    },
    async clearGoogleIdsForCalendar(_userId: string, googleCalendarId: string): Promise<number> {
      const on = blocks.filter((b) => b.googleCalendarId === googleCalendarId);
      for (const b of on) Object.assign(b, { googleEventId: null, googleCalendarId: null });
      return on.length;
    },
    all(): ScheduledBlock[] {
      return read();
    },
  };
}

export function makeSettings(over: Partial<Settings> = {}): Settings {
  return {
    id: 's1',
    userId: 'u1',
    timezone: 'utc',
    workingHours: [{ weekday: 1, startMinute: 540, endMinute: 1020 }] as unknown as Settings['workingHours'],
    horizonDays: 1,
    defaultMinChunkMs: 1800000,
    defaultMaxChunkMs: 1800000,
    meetingBufferMs: 0,
    taskBufferMs: 0,
    requireStartToTrack: false,
    requireStartSince: null, dayStartMinute: 0, fillShortGaps: false,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...over,
  };
}

export function makeTask(over: Partial<Task> = {}): Task {
  return {
    id: 't1',
    userId: 'u1',
    title: 'Focus',
    priority: 1,
    sortOrder: 0,
    durationMs: 1800000,
    dueBy: new Date('2026-01-05T17:00:00.000Z'),
    notBefore: null,
    pausedUntil: null,
    minChunkMs: 1800000,
    maxChunkMs: 1800000,
    categoryId: null,
    status: 'pending',
    completedAt: null,
    createdAt: new Date(0),
    updatedAt: new Date(0),
    ...over,
  };
}

/** Build SchedulingRepositories for reconcile tests, sharing one block store. */
export function fakeSchedulingRepos(opts: {
  settings: Settings | null;
  tasks?: Task[];
  blockStore: ReturnType<typeof fakeScheduledBlockStore>;
}): SchedulingRepositories {
  return {
    settings: { getByUserId: async () => opts.settings },
    calendarEvents: { listByUserInRange: async () => [] },
    tasks: { listByUser: async () => opts.tasks ?? [] },
    habits: { listByUser: async () => [] },
    scheduledBlocks: { listByUserInRange: async () => opts.blockStore.all() },
    categories: { listByUser: async () => [] },
  };
}

/**
 * An in-memory PendingGoogleDeleteRepository with the Postgres one's semantics (unique per user +
 * calendar + event, the first time kept, oldest first with insertion order breaking ties,
 * eviction beyond `maxPerUser`). Survives a "restart": hand the same instance to new deps.
 */
export function fakePendingDeleteRepo() {
  let rows: PendingGoogleDelete[] = [];
  let n = 0;
  const oldestFirst = () => [...rows].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));
  return {
    all: () => oldestFirst(),
    async enqueue(userId: string, refs: readonly PendingDeleteRef[], opts: { now?: Date; maxPerUser?: number } = {}) {
      const createdAt = opts.now ?? new Date();
      for (const r of refs) {
        if (rows.some((x) => x.userId === userId && x.googleCalendarId === r.calendarId && x.googleEventId === r.eventId)) continue;
        rows.push({
          id: `pd-${String(++n).padStart(6, '0')}`, userId, googleCalendarId: r.calendarId, googleEventId: r.eventId,
          speculative: r.speculative ?? false, attempts: 0, lastAttemptAt: null, createdAt,
        });
      }
      if (opts.maxPerUser === undefined) return { evicted: [] as PendingGoogleDelete[] };
      const mine = oldestFirst().filter((x) => x.userId === userId);
      const evicted = mine.slice(0, Math.max(0, mine.length - opts.maxPerUser));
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
