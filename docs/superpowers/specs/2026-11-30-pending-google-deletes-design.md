# Pending Google deletes — step 2, first cut (as built)

Step 2 of "planning while Google is unreachable" (`2026-11-29-google-unreachable-design.md`): what is deleted in the app while Google cannot be told also reaches Google later. This first cut covers **deletes only**. App-event edits and the first-send retry are the second cut, outlined at the end; they wait for a probe of the real Google API.

## Owner decisions (2026-11-30)

| # | Question | Decision |
|---|---|---|
| Q1 | Retry an app event whose first send never reached Google? | Yes, for **24 h**, checking first (second cut — not built). |
| Q2 | An edit on both sides while apart: which wins? | **The newest change wins; a deletion on either side beats an edit** (second cut for edits; the first cut already makes the app's deletion win over a Google-side move). |
| Q3 | How long to keep retrying deletes? | **30 days.** |
| Q4 | Say "N changes waiting" in the quiet note? | **No.** No UI change. |

## What is built

### The table

`PendingGoogleDelete` (migration `20261130000000_pending_google_deletes`, additive):

- `id`, `userId` → `User` (cascade), `googleCalendarId`, `googleEventId`;
- `speculative` — the id was derived for a row never known to have been sent (`eventIdFor('block', rowId)`), so the event may not exist;
- `attempts` — counted on the entry a drain stopped at;
- `createdAt`;
- unique `(userId, googleCalendarId, googleEventId)` — recording is idempotent, the first time is kept; index `(userId, createdAt)`.

Repository: `createPendingGoogleDeleteRepository` — `enqueue` (with `maxPerUser` eviction, returns the evicted), `listOldest`, `remove`, `removeEvents`, `recordAttempt`, `takeOlderThan`, `pendingEventIds`.

### The order rule

An entry is recorded only **after** the row's own delete has committed. A crash between the two steps leaves at worst an orphan event (as before this existed). Recording first would be wrong: a crash after recording but before the delete would leave a pending delete for a LIVE row's event; the drain would remove it, the next drift would then see the event gone and delete the row.

### Who records

The server's `pending-deletes.ts` (`recordPendingDeletes`) and google's `recordPendingDeletes` (bound + report). Nothing is recorded for a user who is not Google-connected (nothing could drain it). A broken grant still records: drained after the reconnect. Recording never throws; a failure is one warn line `google: pending event deletes not recorded` listing the ids.

| Site | Where | Recorded |
|---|---|---|
| `DELETE /schedule/:id`, unpin-removal | `block-removal.ts` `removeBlockAndEvent` (unchanged route files) | the stored id, when Google did not confirm (404/410 = confirmed) |
| Start next / completing or backlogging a task (short running piece) | `running-pieces.ts` → `removeBlockAndEvent` | same |
| Manual-mode sweep (`GET /schedule`) | `manual-sweep.ts` | same, after each row delete |
| Task / habit delete, the 30-day purge (`GET /tasks`) | `owner-delete.ts` | all events of the removed upcoming rows, right after the lock; then one detached attempt forgets each one Google confirms |
| App-event delete | `calendar-routes.ts` | `('primary', id)`, when Google did not confirm |
| A removed row that held no id (lost insert) | `unadopted-events.ts` | the derived id, speculative; then one attempt |
| A replan that removed such rows without Google | reconcile's deferred / online paths (`recordUnadopted`), core `planDeferred` → server `recordRemovedUnsentRows` | the derived ids, speculative, after the lock |

`removeMirroredEvent` / `removeMirroredEventWithToken` now resolve `true` when nothing is left in Google (no ids, removed, 404/410) and treat 404/410 as success (as the real client does). A row that someone else removed meanwhile (NotFound) records nothing: its remover owns it.

### The drain

`drainPendingDeletes` (google `pending-deletes.ts`), in reconcile's **healthy** path, after drift and before the lock, where the in-memory memory was flushed:

1. entries older than **30 days** (`PENDING_DELETE_MAX_AGE_MS`) are dropped, with one report;
2. at most **25** (`PENDING_DELETE_DRAIN_PER_CYCLE`), oldest first:
   - success, 404 or 410 → done;
   - Google unusable (`isGoogleUnusable`: no answer, 401, 429, a usage limit, 5xx) or a non-Google error → stop; `attempts` + 1 on that entry; the rest wait;
   - any other 4xx → a definite refusal about that one event: dropped, reported.

A failing store (a database error in the drain or in reconcile's recording) never fails the replan: that step is skipped for the cycle and reported once (`onPendingStoreError` → warn `google: pending event deletes skipped this cycle (store failed)`). Deferred replans (back-off, broken grant, Google unusable) never drain. Mutation-triggered replans drain too. At most **1,000** entries per user (`PENDING_DELETE_MAX_PER_USER`): beyond it the oldest are dropped, reported.

Every drop (age, bound, refusal) is ONE warn line `google: pending event deletes dropped unconfirmed` with `{ userId, reason, dropped, events: ['calendarId/eventId', …] }` (ids only; a speculative one is marked). Nothing is logged per cycle.

This **replaces** the in-memory `unadoptedEvents` map (`rememberUnadoptedEvents`, `UNADOPTED_*`) and the "left behind" warn lines of `google-delete-loop.ts` / `owner-delete.ts` / `unadopted-events.ts`. The single-row route warn lines (`google write-back failed: … not removed remotely`) stay: they report the failed attempt itself.

### The inbound sync guard

`syncPrimaryCalendar` (optional `SyncDeps.pendingDeletes`) skips any listed primary-calendar event with a pending delete, in incremental and full listings alike. So an app event deleted while Google was away and moved in Google meanwhile never comes back as a read-only copy (scenario S3); the drain deletes it. Once the entry is gone the id is no longer filtered.

### Drift, apply and the planner

They never read the table. Drift walks rows only and never imports an event that has no row; apply derives every insert id from its own row, and a pending id belonged to a deleted row (row ids are never reused), so a pending event is never imported, pinned or adopted (tested over several cycles while its delete keeps failing).

### Re-link to another account / lost calendar

The drain uses the current token: an old account's events answer 404 → done (they stay in the old account, as step 1 already says). A lost NotReclaim calendar's entries answer 404 → done.

### Status endpoint

No pending count was added (optional, no UI uses it).

## Tests

- db: `pending-google-delete-repository.test.ts` (Postgres).
- core: `planDeferred` tells its callback after the lock, awaits it, and tells nothing when the delete fails.
- google: `pending-deletes.test.ts` — restart (fresh process deps over the same stores) after an outage with a mirrored block, a never-sent block whose insert landed and an app event moved in Google → everything gone, no read-only copy, steady state; an outage mid-drain; a broken grant then a reconnect; 30-day retention; the bound; 25 per cycle; re-link; never imported/pinned/adopted. `reconcile-unreachable.test.ts` keeps the earlier unadopted cases on the table; `sync.test.ts` the guard (incremental and full resync).
- server: `pending-deletes-order.test.ts` — per site, both failure orders: the row delete fails → nothing recorded; at recording time the row is already gone, and a failed recording keeps the delete and the answer. `pending-deletes.test.ts` for the helpers.

Existing assertions changed on purpose: the owner-delete and unadopted-event "one warn line with the count left" cases now assert no warn line and the entries left recorded.

## Second cut (not built) — app-event writes

- `CalendarEvent.googlePending` (`insert | patch`, nullable) and `googlePendingSince`; migration additive.
- The routes become the single writer while a write is pending: `PATCH` only updates the row and `googlePendingSince`; `DELETE` deletes the row and records the delete.
- The inbound sync never overwrites a row with a pending write.
- The drain GETs the event (a new client method):
  - edits: Google's `updated` newer than `googlePendingSince` → take Google's values; otherwise PATCH the app's and compare-and-clear the flag;
  - a cancelled / gone event → delete the local row (a deletion beats an edit);
  - first insert (Q1): only after a successful inbound sync in the same poll; live → adopt; cancelled/410 → delete the local row; 404 → insert only within **24 h** of the failed send; a 409 on that insert → treat as deleted by the user. Never adopt with `status: confirmed` there (it would un-cancel a user-deleted event).
- Known residual: inserted, deleted in Google, a full resync, and the deleted entry already purged within the 24-h window → the event comes back.

### Probe list (real Google API, throwaway account) — before building the second cut

1. `Events: get` on a deleted event: `cancelled`, 404 or 410? After how long is it purged?
2. Insert with the id of a deleted event: 409 (reserved) or 200?
3. PATCH without `status` on a deleted event: 404/410, or 200 leaving it cancelled?
4. Does an incremental listing always carry the `cancelled` entry for an event deleted after the token was issued, even when it was purged meanwhile?

Nothing in the first cut blocks this: the table is deletes only, keyed by calendar + event; the second cut adds columns to `CalendarEvent` and a drain step next to `drainPendingDeletes`.
