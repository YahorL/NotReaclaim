import type { GoogleClient, GoogleEventWrite } from './client.js';
import { GoogleApiError } from './errors.js';

/**
 * Insert an event under a client-chosen id (eventIdFor), idempotently. Returns the event's id.
 *
 * 1. Insert with `id`. Success: done.
 * 2. 409: the calendar already holds that id — our own earlier insert whose reply or id write was
 *    lost (or, if Google keeps deleted ids reserved, an event the user deleted). Take it over:
 *    write the desired body plus `status: "confirmed"` to it (PUT for blocks, which NotReclaim
 *    wholly owns; PATCH for app events, which the user may have enriched in Google). The status
 *    un-cancels a reserved deleted event, should Google allow that; on a live one it changes
 *    nothing.
 * 3. That write answers 404/410 (the id is held but cannot be written): insert WITHOUT an id and
 *    let Google pick one. Only after a 409 followed by a 404/410, so no row can fail forever.
 *
 * Any other error, at any step, is rethrown unchanged (the caller isolates or aborts as before).
 */
export async function insertOrAdopt(
  // Only the write `mode` needs must be present (the server's app-event path holds no PUT).
  client: Pick<GoogleClient, 'insertEvent'> & Partial<Pick<GoogleClient, 'updateEvent' | 'patchEvent'>>,
  accessToken: string,
  calendarId: string,
  id: string,
  event: GoogleEventWrite,
  mode: 'put' | 'patch',
): Promise<string> {
  try {
    return (await client.insertEvent(accessToken, calendarId, event, { id })).googleEventId;
  } catch (err) {
    if (!(err instanceof GoogleApiError) || err.status !== 409) throw err;
  }
  const adopt = { ...event, status: 'confirmed' as const };
  try {
    if (mode === 'put') await client.updateEvent!(accessToken, calendarId, id, adopt);
    else await client.patchEvent!(accessToken, calendarId, id, adopt);
    return id;
  } catch (err) {
    if (!(err instanceof GoogleApiError) || (err.status !== 404 && err.status !== 410)) throw err;
  }
  return (await client.insertEvent(accessToken, calendarId, event)).googleEventId;
}
