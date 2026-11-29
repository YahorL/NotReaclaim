import type {
  CalendarEventRepository,
  CalendarSyncStateRepository,
  PendingGoogleDeleteRepository,
  UpsertCalendarEventInput,
} from '@notreclaim/db';
import type { GoogleClient, GoogleEvent, ListEventsArgs } from './client.js';
import { SyncTokenExpiredError } from './errors.js';
import { collectPages } from './pagination.js';

/**
 * Google's alias for the user's primary calendar. App events are written back under this id and
 * mirrored rows are keyed by it, so every site must use the same value or events duplicate.
 */
export const PRIMARY_CALENDAR_ID = 'primary';

/** The token surface the sync engine needs. */
export interface AccessTokenProvider {
  getAccessToken(userId: string, now: number): Promise<string>;
}

export interface SyncDeps {
  client: GoogleClient;
  tokens: AccessTokenProvider;
  syncState: Pick<CalendarSyncStateRepository, 'getByCalendar' | 'upsert'>;
  events: Pick<CalendarEventRepository, 'upsertMany' | 'deleteByGoogleEventIds' | 'deleteMirroredByCalendar'>;
  /**
   * The pending Google deletes (pending-deletes.ts): an event the app deleted but Google still
   * shows is never imported back as a read-only copy while its delete waits. Absent → no guard.
   */
  pendingDeletes?: Pick<PendingGoogleDeleteRepository, 'pendingEventIds'>;
}

export interface SyncResult {
  upserted: number;
  deleted: number;
  fullResync: boolean;
}

function startOfTodayUtcIso(now: number): string {
  const d = new Date(now);
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate())).toISOString();
}

/** Sync the user's primary calendar into CalendarEvent rows. */
export async function syncPrimaryCalendar(deps: SyncDeps, userId: string, now: number): Promise<SyncResult> {
  const accessToken = await deps.tokens.getAccessToken(userId, now);
  const state = await deps.syncState.getByCalendar(userId, PRIMARY_CALENDAR_ID);

  const fullArgs: ListEventsArgs = { accessToken, calendarId: PRIMARY_CALENDAR_ID, timeMin: startOfTodayUtcIso(now) };
  let fullResync = false;
  let collected: { events: GoogleEvent[]; nextSyncToken?: string };

  try {
    if (state?.syncToken) {
      collected = await collectPages(deps.client, { accessToken, calendarId: PRIMARY_CALENDAR_ID, syncToken: state.syncToken });
    } else {
      fullResync = true;
      collected = await collectPages(deps.client, fullArgs);
    }
  } catch (error) {
    if (error instanceof SyncTokenExpiredError) {
      fullResync = true;
      collected = await collectPages(deps.client, fullArgs);
    } else {
      throw error;
    }
  }

  const toUpsert: UpsertCalendarEventInput[] = [];
  const toDelete: string[] = [];
  for (const ev of collected.events) {
    if (ev.status === 'cancelled') {
      toDelete.push(ev.id);
      continue;
    }
    if (!ev.start?.dateTime || !ev.end?.dateTime) continue; // skip all-day / malformed
    toUpsert.push({
      googleCalendarId: PRIMARY_CALENDAR_ID,
      googleEventId: ev.id,
      title: ev.summary ?? '(no title)',
      startsAt: new Date(ev.start.dateTime),
      endsAt: new Date(ev.end.dateTime),
    });
  }

  // An event whose app row was deleted while Google could not be told: its delete is pending, so
  // it is not imported (incremental or full listing alike) — the drain removes it in Google.
  if (deps.pendingDeletes && toUpsert.length > 0) {
    const pending = await deps.pendingDeletes.pendingEventIds(userId, PRIMARY_CALENDAR_ID, toUpsert.map((e) => e.googleEventId));
    if (pending.size > 0) toUpsert.splice(0, toUpsert.length, ...toUpsert.filter((e) => !pending.has(e.googleEventId)));
  }

  if (fullResync) {
    // Only the mirrored rows: app-created events written back to this calendar are
    // owned locally. The upsert below matches them on (calendar, event) ids and takes
    // the UPDATE branch, which never touches `source` — so they stay editable 'app' rows.
    await deps.events.deleteMirroredByCalendar(userId, PRIMARY_CALENDAR_ID);
  }
  // `now` was read before the token refresh and the listing, so it is never later than the moment
  // Google answered: an app row written after it (an edit whose PATCH the listing may predate)
  // keeps the app's values ("the app's edit wins"); the next listing carries Google's copy.
  if (toUpsert.length > 0) await deps.events.upsertMany(userId, toUpsert, { listedAt: new Date(now) });
  if (toDelete.length > 0) await deps.events.deleteByGoogleEventIds(userId, PRIMARY_CALENDAR_ID, toDelete);

  await deps.syncState.upsert(userId, PRIMARY_CALENDAR_ID, {
    syncToken: collected.nextSyncToken ?? null,
    lastSyncedAt: new Date(now),
  });

  return { upserted: toUpsert.length, deleted: toDelete.length, fullResync };
}
