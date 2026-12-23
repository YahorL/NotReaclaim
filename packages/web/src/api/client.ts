import type {
  Task, Habit, Settings, ScheduledBlock, StopBlockResult, RemovedBlock, SchedulePreview, SkippedSlot, ReconcileResult, CalendarEvent,
  TaskStatus, CreateTaskInput, UpdateTaskInput, CreateHabitInput, UpdateHabitInput, SettingsInput,
  UpdateScheduledBlockInput, Category, CreateCategoryInput, UpdateCategoryInput,
  Subtask, CreateSubtaskInput, UpdateSubtaskInput,
  CreateCalendarEventInput, UpdateCalendarEventInput, CreateScheduledBlockInput, GoogleStatus, ConnectedApp,
} from './types';

/** An ApiError's `code` when the response body was not the server's JSON error shape (e.g. a proxy's HTML page). */
export const NO_SERVER_CODE = 'error';

export class ApiError extends Error {
  constructor(public readonly status: number, public readonly code: string, message: string) {
    super(message);
    this.name = 'ApiError';
  }
}

export interface ApiClientConfig {
  baseUrl: string;
  getToken: () => string | null;
}

export interface ApiClient {
  /** Where to sign in, or up, with Google; `inviteCode` is for a sign-up that needs one. */
  getConsentUrl(inviteCode?: string): Promise<{ url: string }>;
  listTasks(status?: TaskStatus): Promise<Task[]>;
  createTask(body: CreateTaskInput): Promise<Task>;
  updateTask(id: string, patch: UpdateTaskInput): Promise<Task>;
  deleteTask(id: string): Promise<void>;
  listHabits(): Promise<Habit[]>;
  createHabit(body: CreateHabitInput): Promise<Habit>;
  updateHabit(id: string, patch: UpdateHabitInput): Promise<Habit>;
  deleteHabit(id: string): Promise<void>;
  getSettings(): Promise<Settings>;
  putSettings(body: SettingsInput): Promise<Settings>;
  /** Partial update: only the given fields are written. 404 when no settings exist yet. */
  patchSettings(patch: Partial<SettingsInput>): Promise<Settings>;
  getSchedule(from?: string, to?: string): Promise<ScheduledBlock[]>;
  updateScheduledBlock(id: string, patch: UpdateScheduledBlockInput): Promise<ScheduledBlock | RemovedBlock>;
  deleteScheduledBlock(id: string): Promise<void>;
  /** Undo of "not here" (DELETE /schedule/not-here/:id): `id` is the removed block's id. */
  undoNotHere(id: string): Promise<void>;
  /** The user's skipped ("not here") slots still ahead, soonest first. */
  getNotHere(): Promise<SkippedSlot[]>;
  getCalendarEvents(from?: string, to?: string): Promise<CalendarEvent[]>;
  updateCalendarEvent(id: string, patch: UpdateCalendarEventInput): Promise<CalendarEvent>;
  deleteCalendarEvent(id: string): Promise<void>;
  getSchedulePreview(): Promise<SchedulePreview>;
  replan(): Promise<ReconcileResult>;
  listCategories(): Promise<Category[]>;
  createCategory(body: CreateCategoryInput): Promise<Category>;
  updateCategory(id: string, patch: UpdateCategoryInput): Promise<Category>;
  deleteCategory(id: string): Promise<void>;
  createSubtask(body: CreateSubtaskInput): Promise<Subtask>;
  updateSubtask(id: string, patch: UpdateSubtaskInput): Promise<Subtask>;
  deleteSubtask(id: string): Promise<void>;
  createCalendarEvent(body: CreateCalendarEventInput): Promise<CalendarEvent>;
  createScheduledBlock(body: CreateScheduledBlockInput): Promise<ScheduledBlock>;
  startBlock(id: string): Promise<ScheduledBlock>;
  stopBlock(id: string): Promise<StopBlockResult>;
  register(body: { email: string; password: string; inviteCode?: string }): Promise<{ token: string; userId: string }>;
  login(body: { email: string; password: string }): Promise<{ token: string; userId: string }>;
  setPassword(password: string): Promise<void>;
  getLinkGoogleUrl(): Promise<{ url: string }>;
  getGoogleStatus(): Promise<GoogleStatus>;
  listConnectedApps(): Promise<ConnectedApp[]>;
  revokeConnectedApp(id: string): Promise<void>;
}

/** `?from=…&to=…` for the set bounds, or '' when neither is set. */
function rangeQuery(from?: string, to?: string): string {
  const q = new URLSearchParams();
  if (from) q.set('from', from);
  if (to) q.set('to', to);
  const qs = q.toString();
  return qs ? `?${qs}` : '';
}

export function createApiClient(config: ApiClientConfig): ApiClient {
  async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const headers: Record<string, string> = {};
    const token = config.getToken();
    if (token) headers.Authorization = `Bearer ${token}`;
    if (body !== undefined) headers['Content-Type'] = 'application/json';

    const res = await fetch(`${config.baseUrl}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });

    if (!res.ok) {
      let code = NO_SERVER_CODE;
      let message = `Request failed with status ${res.status}`;
      try {
        const parsed = (await res.json()) as { code?: string; message?: string };
        if (parsed.code) code = parsed.code;
        if (parsed.message) message = parsed.message;
      } catch {
        // non-JSON error body; keep the defaults
      }
      throw new ApiError(res.status, code, message);
    }

    if (res.status === 204) return undefined as T;
    return (await res.json()) as T;
  }

  return {
    getConsentUrl: (inviteCode) => request('GET', `/auth/google${inviteCode ? `?${new URLSearchParams({ invite: inviteCode }).toString()}` : ''}`),
    listTasks: (status) => request('GET', `/tasks${status ? `?${new URLSearchParams({ status }).toString()}` : ''}`),
    createTask: (body) => request('POST', '/tasks', body),
    updateTask: (id, patch) => request('PATCH', `/tasks/${id}`, patch),
    deleteTask: (id) => request('DELETE', `/tasks/${id}`),
    listHabits: () => request('GET', '/habits'),
    createHabit: (body) => request('POST', '/habits', body),
    updateHabit: (id, patch) => request('PATCH', `/habits/${id}`, patch),
    deleteHabit: (id) => request('DELETE', `/habits/${id}`),
    getSettings: () => request('GET', '/settings'),
    putSettings: (body) => request('PUT', '/settings', body),
    patchSettings: (patch) => request('PATCH', '/settings', patch),
    getSchedule: (from, to) => request('GET', `/schedule${rangeQuery(from, to)}`),
    updateScheduledBlock: (id, patch) => request('PATCH', `/schedule/${id}`, patch),
    deleteScheduledBlock: (id) => request('DELETE', `/schedule/${id}`),
    undoNotHere: (id) => request('DELETE', `/schedule/not-here/${id}`),
    getNotHere: () => request('GET', '/schedule/not-here'),
    getCalendarEvents: (from, to) => request('GET', `/calendar/events${rangeQuery(from, to)}`),
    getSchedulePreview: () => request('GET', '/schedule/preview'),
    replan: () => request('POST', '/schedule/replan'),
    listCategories: () => request('GET', '/categories'),
    createCategory: (body) => request('POST', '/categories', body),
    updateCategory: (id, patch) => request('PATCH', `/categories/${id}`, patch),
    deleteCategory: (id) => request('DELETE', `/categories/${id}`),
    createSubtask: (body) => request('POST', '/subtasks', body),
    updateSubtask: (id, patch) => request('PATCH', `/subtasks/${id}`, patch),
    deleteSubtask: (id) => request('DELETE', `/subtasks/${id}`),
    updateCalendarEvent: (id, patch) => request('PATCH', `/calendar/events/${id}`, patch),
    deleteCalendarEvent: (id) => request('DELETE', `/calendar/events/${id}`),
    createCalendarEvent: (body) => request('POST', '/calendar/events', body),
    createScheduledBlock: (body) => request('POST', '/schedule', body),
    startBlock: (id) => request('POST', `/schedule/${id}/start`),
    stopBlock: (id) => request('POST', `/schedule/${id}/stop`),
    register: (body) => request('POST', '/auth/register', body),
    login: (body) => request('POST', '/auth/login', body),
    setPassword: (password) => request('POST', '/auth/set-password', { password }),
    getLinkGoogleUrl: () => request('GET', '/auth/google/link'),
    getGoogleStatus: () => request('GET', '/auth/google/status'),
    listConnectedApps: () => request('GET', '/auth/connected-apps'),
    revokeConnectedApp: (id) => request('DELETE', `/auth/connected-apps/${id}`),
  };
}
