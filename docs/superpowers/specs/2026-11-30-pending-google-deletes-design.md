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
- `lastAttemptAt` — when a drain last failed on it (migration `20261205000000_pending_google_delete_backoff`, additive, nullable; see the back-off below);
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
2. at most **25** (`PENDING_DELETE_DRAIN_PER_CYCLE`) of the entries **due** for a try, fewest failed attempts first, then oldest (`listToTry`, head-of-line review 2026-11-30). An entry that failed `n` times is due again `min(2^n × 5 min, 1 h)` after its `lastAttemptAt` (`PENDING_DELETE_BACKOFF_MS`: 10, 20, 40 minutes, then every hour; built 2026-12-05, cap set to 1 h by the owner on 2026-12-06). Entries never failed, or failed before the column existed (`lastAttemptAt` null), are always due. The filter runs before the limit, so waiting entries never take the places of due ones:
   - success, 404 or 410 → done;
   - Google unusable (`isGoogleUnusable`: no answer, 401, 429, a usage limit, 5xx) or a non-Google error → `attempts` + 1 and `lastAttemptAt` = now on that entry, kept (so backed off; this includes the two entries a Google-wide stop lands on, whose wait grows with each such stop). Is it the entry or Google? The next entry is tried: if it gets an answer, the failure was about that entry and the drain goes on; a second such failure IN A ROW stops the drain (Google), and the rest wait. A failed entry sinks behind the untried ones on later cycles, so one entry Google keeps failing on (a 5xx about that event, say) no longer holds everything behind it for 30 days;
   - any other 4xx → a definite refusal about that one event: dropped, reported.

A failing store (a database error in the drain or in reconcile's recording) never fails the replan: that step is skipped for the cycle and reported once (`onPendingStoreError` → warn `google: pending event deletes skipped this cycle (store failed)`). Deferred replans (back-off, broken grant, Google unusable) never drain. Mutation-triggered replans drain too. At most **1,000** entries per user (`PENDING_DELETE_MAX_PER_USER`): beyond it the oldest are dropped, reported.

Every drop (age, bound, refusal) is ONE warn line `google: pending event deletes dropped unconfirmed` with `{ userId, reason, dropped, events: ['calendarId/eventId', …] }` (ids only; a speculative one is marked). Nothing is logged per cycle.

This **replaces** the in-memory `unadoptedEvents` map (`rememberUnadoptedEvents`, `UNADOPTED_*`) and the "left behind" warn lines of `google-delete-loop.ts` / `owner-delete.ts` / `unadopted-events.ts`. The single-row route warn lines (`google write-back failed: … not removed remotely`) stay: they report the failed attempt itself.

### Routes while Google is marked unreachable (review 2026-11-30)

While step 1's reachability state marks Google unreachable for the user (`google-reachability.ts` `unreachableSince` ≠ null: set by a replan that could not use Google, cleared by one that could), the routes do not try the delete at all: no token lookup and no Google call (`prefetchAccessToken` answers `GoogleSkippedWhileUnreachable`, `removeMirroredEvent` returns early), no warn line — the event is recorded at once. This saves a token refresh and a 15 s timeout per delete during an outage. The mark is the reachability state, not only the 2-minute back-off window: it stays until a replan uses Google again, so a route right after Google came back records instead of deleting, and the replan that follows (or the next poll) drains it.

### The inbound sync guard

`syncPrimaryCalendar` (optional `SyncDeps.pendingDeletes`) skips any listed primary-calendar event with a pending delete, in incremental and full listings alike. So an app event deleted while Google was away and moved in Google meanwhile never comes back as a read-only copy (scenario S3); the drain deletes it. Once the entry is gone the id is no longer filtered.

### Drift, apply and the planner

They never read the table. Drift walks rows only and never imports an event that has no row; apply derives every insert id from its own row, and a pending id belonged to a deleted row (row ids are never reused), so a pending event is never imported, pinned or adopted (tested over several cycles while its delete keeps failing).

### Re-link to another account / lost calendar

The drain uses the current token: an old account's events answer 404 → done (they stay in the old account, as step 1 already says). A lost NotReclaim calendar's entries answer 404 → done.

### Status endpoint

No pending count was added (optional, no UI uses it).

## Interactions with other batches (merged before this one, checked 2026-11-30)

- **Started tiles.** `DELETE /schedule/:id` refuses a running/ahead Started block and unpin refuses a Started block before any delete: nothing is recorded. A past task block that the route removes from the record goes through `removeBlockAndEvent`: recorded after its delete, then the task is re-planned. Start's hand-overs (manual tracking, the press moment) and completion (targets by `isPinnedRow`, a legacy un-pinned Started piece included) remove short pieces through `endRunningPieces` → `removeBlockAndEvent`: recorded after their delete. The pinned pass creating an event for a legacy un-pinned Started row neither reads nor writes the list. (`server/test/pending-deletes-started.test.ts`; google `pending-deletes.test.ts` (e).)
- **Churn clean-up (habits).** The first replan after deploy may sweep surplus habit occurrences. A MIRRORED one is swept Google first: when Google refuses for now, or cannot be used, the row is kept (and held while deferred) and retried by the next cycle — it is never a pending delete, because its row still exists. An UNSENT one swept while Google cannot be used is recorded as a speculative pending delete (`unadoptedLeft`). A definite refusal (4xx) of an unsent row's derived-id delete is reported as an orphan by apply and not recorded (step 1's rule). (google `pending-deletes.test.ts` (f).)
- A past UNMIRRORED row removed from the record leaves any event a lost insert may have left (the derived-id clean-up only looks at rows ending after now) — unchanged from before.

## Known limits

- **Given up means it can come back as a copy.** An entry dropped without being confirmed (30 days old, over the 1,000 bound, or refused by Google) no longer guards the inbound sync. If that event still exists in your primary calendar, the next full sync brings it back as a READ-ONLY COPY in the app (reviewer run: an app event 40 days ahead, Google away for 30 days and 1 minute). Each drop is one warn line with the event ids, so it can be removed by hand.
- **A delete made just after Google returns waits for the next poll.** The routes skip Google while it is marked unreachable; the mark is cleared only by a replan that used Google. A delete in between is recorded and goes out with the next healthy replan (the one the route triggers, or the next poll).
- **A brief copy in a narrow race.** An inbound sync that lands between a route's row delete and its recording (milliseconds) can import the event as a read-only copy; the drain then deletes the event and the next sync removes the copy.
- **Eviction is not transactional.** `enqueue` counts, then evicts; two recordings at the same moment for one user over the bound may evict slightly more than needed. Every eviction is reported.
- **Re-linking another Google account (theoretical edge).** The drain deletes by the current token. An old account's events answer 404 (done) — unless the new account can see the old calendar (e.g. the old account shared or invited it), in which case the drain could delete that event there too. That is the intended event, but in a calendar the new account only has access to.
- **No disconnect route.** Entries of a user who stops using Google are kept until they expire after 30 days (account deletion cascades).
- **The cost of an entry Google keeps failing on.** Such an entry (a 5xx about that one event, say) used to be retried on every healthy cycle until it was dropped after 30 days — about 8,600 calls at the default 5-minute poll. Since 2026-12-05 it is backed off (`lastAttemptAt`, see the drain): from its fourth failure on it is tried once an hour, about 720 calls over the 30 days. The bound per cycle is unchanged (at most two failing calls in a row). The entries a Google-wide failure stopped the drain on are backed off too: 10 minutes after the first such stop, but each further stop raises their count, so after hours of failing deletes they can wait up to an hour after Google is fine again (kept as built: owner decision 2026-12-06).

## Tests

- db: `pending-google-delete-repository.test.ts` (Postgres).
- core: `planDeferred` tells its callback after the lock, awaits it, and tells nothing when the delete fails.
- google: `pending-deletes.test.ts` — restart (fresh process deps over the same stores) after an outage with a mirrored block, a never-sent block whose insert landed and an app event moved in Google → everything gone, no read-only copy, steady state; an outage mid-drain; a broken grant then a reconnect; 30-day retention; the bound; 25 per cycle; re-link; never imported/pinned/adopted. `reconcile-unreachable.test.ts` keeps the earlier unadopted cases on the table; `sync.test.ts` the guard (incremental and full resync).
- server: `pending-deletes-order.test.ts` — per site: recorded when Google refuses for now; both failure orders; while marked unreachable no token lookup, no call, recorded at once; answering normally nothing recorded. Both failure orders: the row delete fails → nothing recorded; at recording time the row is already gone, and a failed recording keeps the delete and the answer. `pending-deletes.test.ts` for the helpers; `pending-deletes-started.test.ts` for Started tiles.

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
